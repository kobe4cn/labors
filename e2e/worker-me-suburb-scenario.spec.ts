// 资料页城区选择场景 e2e（#2466，父票 #2457 的 Scenario）：按 Scenario
// 从导航进资料页 → 选城市 → 城区过滤选中 Manukau City Centre → 保存 →
// 抢单列表按常驻区域估算距离；en 与 zh-CN 各走一遍（390×844 手机视口），
// 按元素断言 label、占位项、提示文字是当前语言的译文（缺翻译时 t() 会把
// 键名渲染出来，一并被 exact 断言挡住）；另补半径 outOfRange 的「保存
// 失败滚动到错误处」视口截图（细节断言 #2465 已覆盖）；没开 JS 时退回
// 两个原生输入框仍能保存、伪造组合仍返回 notFound（#2459 的无 JS 退路）。
//
// 账号本文件专用（worker-2466 / requester-2466），不碰种子 worker-1
//（常驻 Ōtāhuhu / Auckland，别的 spec 依赖它）。发码 60 秒限频，整场
// 只登录一次（登录落在角色首页，资料页从导航进入）；zh-CN 用 switchLang
// 走真实的 /lang action 写 users.lang，收尾恢复成 en。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER = {
  id: "worker-2466",
  phone: "+64212466001",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-2466",
  phone: "+64212466002",
  role: "requester" as const,
};
const VIEWPORT = { width: 390, height: 844 };
const JOB_TITLE = "E2E suburb scenario job";

/** en 文案（缺翻译时 t() 原样输出键名，键名都含 worker.me. 前缀）。 */
const EN = {
  nav: /Worker main navigation/,
  jobsItem: /^Jobs$/,
  formName: "Service area",
  cityLabel: "City",
  suburbLabel: "Home suburb",
  cityPlaceholder: "Choose a city",
  suburbHelp: "Choose a city first, then type to filter suburbs",
  listLabel: "Suburb options",
  save: "Save",
  saved: "Saved.",
  radiusError: "The radius must be a whole number from 1 to 200.",
  notFound: "We couldn't find this suburb and city combination.",
  distanceNote:
    "Distances are estimated from your home area: Manukau City Centre, Auckland",
  distance: /^~\d+ km$/,
};

/** 走 Scenario 用到的那部分文案；zh-CN 只声明这些键。 */
type WalkTexts = Pick<
  typeof EN,
  | "nav"
  | "jobsItem"
  | "formName"
  | "cityLabel"
  | "suburbLabel"
  | "cityPlaceholder"
  | "suburbHelp"
  | "listLabel"
  | "save"
  | "saved"
  | "distanceNote"
  | "distance"
>;

const ZH: WalkTexts = {
  nav: /工人主导航/,
  jobsItem: /^抢单$/,
  formName: "接单范围",
  cityLabel: "城市",
  suburbLabel: "常驻城区",
  cityPlaceholder: "选择城市",
  suburbHelp: "先选城市，再输入城区名筛选",
  listLabel: "城区选项",
  save: "保存",
  saved: "已保存。",
  distanceNote: "距离按你的常驻地址估算：Manukau City Centre, Auckland",
  distance: /^约 \d+ km$/,
};

/** 字段就近的报错段落：aria-describedby 里 help 在前、错误在后，取最后一段。 */
async function fieldError(field: Locator): Promise<Locator> {
  const describedBy = await field.getAttribute("aria-describedby");
  const errorId = describedBy?.split(" ").at(-1) ?? "";
  return field.page().locator(`[id="${errorId}"]`);
}

/** 字段的说明段落：aria-describedby 里 help 在前（只在水合后渲染）。 */
async function fieldHelp(field: Locator): Promise<Locator> {
  const describedBy = await field.getAttribute("aria-describedby");
  const helpId = describedBy?.split(" ")[0] ?? "";
  return field.page().locator(`[id="${helpId}"]`);
}

/** 输入框对应的 <label>（按 for=id 定位）：文案断言落在文本元素上。 */
async function labelFor(field: Locator): Promise<Locator> {
  const id = await field.getAttribute("id");
  return field.page().locator(`label[for="${id}"]`);
}

/** 按元素断言文案为当前语言：先唯一，再整段等于译文（toHaveText 对
 *  字符串本来就要求整段一致），且不含键名。 */
async function assertText(locator: Locator, text: string): Promise<void> {
  await expect(locator).toHaveCount(1);
  await expect(locator).toHaveText(text);
  await expect(locator).not.toHaveText(/worker\.me\./);
}

/** 三张全页截图的名字 → 附件名（票面截图清单）。 */
const SHOT_NAMES = {
  "choose-city": "选城市",
  "filter-suburb": "过滤城区",
  "save-success": "保存成功",
} as const;
type ShotName = keyof typeof SHOT_NAMES;

let page: Page;
let context: BrowserContext;
let jobId: string | undefined;

/** 夹具常驻地 Riccarton / Christchurch：选 Auckland 才是一次真正的换城市、
 *  才会清空城区。saveWorkerProfile 是 upsert，重跑安全。 */
function resetProfileToRiccarton(): Promise<unknown> {
  return repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Riccarton",
    homeCity: "Christchurch",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
}

/**
 * Scenario 主体（页面已落在全新加载的资料页、常驻地是夹具的
 * Riccarton / Christchurch）：断言城市 / 城区的 label、占位项与城区提示
 * 的当前语言文案 → 选 Auckland（城区清空）→ 改选 Wellington（城区仍空）
 * → 改回 Auckland 输入 manu 过滤出 Manukau City Centre → 选中保存 →
 * 从导航进抢单列表断言距离说明与卡片距离。attachShots 给了就在三个节点
 * 截全页图（en 一轮；zh 不截图）。
 */
async function walkSuburbScenario(
  texts: WalkTexts,
  jobIdOfCard: string,
  attachShots:
    | ((name: ShotName, page: Page) => Promise<void>)
    | undefined,
): Promise<void> {
  const profileForm = page.getByRole("form", { name: texts.formName, exact: true });
  const city = page.getByLabel(texts.cityLabel, { exact: true });
  const suburb = page.getByLabel(texts.suburbLabel, { exact: true });

  // 水合完成的标志：城市换成原生 select（占位项只在 select 里）、城区
  // 换成 combobox（水合前是两个原生 Input）。先等水合再断言文案与输入，
  // 否则输入会被水合重置。
  await expect(city).toHaveCount(1);
  await expect(suburb).toHaveCount(1);
  const placeholderOption = city.locator('option[value=""]');
  await expect(placeholderOption).toHaveCount(1);
  await expect(suburb).toHaveAttribute("role", "combobox");

  // 文案按元素断言：两个 label、占位项、城区过滤提示。
  await assertText(await labelFor(city), texts.cityLabel);
  await assertText(await labelFor(suburb), texts.suburbLabel);
  await assertText(placeholderOption, texts.cityPlaceholder);
  await assertText(await fieldHelp(suburb), texts.suburbHelp);

  // 起点是夹具的常驻地：后面选 Auckland 才是一次真正的换城市。
  await expect(city).toHaveValue("Christchurch");
  await expect(suburb).toHaveValue("Riccarton");

  // 换城市每次都会拉一次 /worker/suburbs（POST）：等它返回再操作城区。
  const suburbsResponse = page.waitForResponse(
    (r) => new URL(r.url()).pathname.startsWith("/worker/suburbs"),
  );
  await city.selectOption("Auckland");
  await expect(suburb).toHaveValue("");
  await suburbsResponse;

  // 改选 Wellington：城区仍为空。
  const wellingtonResponse = page.waitForResponse(
    (r) => new URL(r.url()).pathname.startsWith("/worker/suburbs"),
  );
  await city.selectOption("Wellington");
  await expect(suburb).toHaveValue("");
  await wellingtonResponse;
  if (attachShots !== undefined) {
    await attachShots("choose-city", page);
  }

  // 改回 Auckland，输入 manu：listbox 里出现 Manukau City Centre，且
  // 不含 Wellington 的城区（否定断言前先确认 listbox 打开、选项非空）。
  const aucklandResponse = page.waitForResponse(
    (r) => new URL(r.url()).pathname.startsWith("/worker/suburbs"),
  );
  await city.selectOption("Auckland");
  await expect(suburb).toHaveValue("");
  await aucklandResponse;
  await suburb.fill("manu");
  const listbox = page.getByRole("listbox", { name: texts.listLabel, exact: true });
  const options = listbox.getByRole("option");
  await expect(listbox).toHaveCount(1);
  await expect(options.first()).toBeVisible();
  const manukau = options.filter({ hasText: /^Manukau City Centre$/ });
  await expect(manukau).toBeVisible();
  await expect(options.filter({ hasText: /^Te Aro$/ })).toHaveCount(0);
  if (attachShots !== undefined) {
    await attachShots("filter-suburb", page);
  }

  // 选中并保存：出现保存成功提示。
  await manukau.click();
  await expect(suburb).toHaveValue("Manukau City Centre");
  await profileForm.getByRole("button", { name: texts.save, exact: true }).click();
  await expect(page.getByText(texts.saved, { exact: true })).toHaveCount(1);
  if (attachShots !== undefined) {
    await attachShots("save-success", page);
  }

  // Scenario 最后一步：从导航进抢单列表，说明行按常驻区域估算，本单
  // 卡片里的距离是「约 N km」的写法。卡片按 href 定位（列表里也有别的
  // 文件留下的单，不断言总数）。
  await clickNav(page, texts.nav, texts.jobsItem);
  await expect(page.getByTestId("distance-note")).toHaveText(
    texts.distanceNote,
  );
  // 抢单页分页后（#3089）共用库里的单可能超过一页：逐页点下一页找到卡片。
  const jobCard = await gotoOpenJobCard(page, jobIdOfCard, {
    navigate: false,
  });
  await expect(jobCard).toHaveCount(1);
  await expect(jobCard.getByTestId("job-distance")).toHaveText(texts.distance);
}

test.describe.serial("资料页城区选择场景（#2466）", () => {
  test.beforeAll(async ({ browser }) => {
    // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同
    // worker-me-focus-first-error）。
    if ((await repo.getUser(WORKER.id)) === undefined) {
      await repo.createUser(WORKER);
    }
    if ((await repo.getUser(REQUESTER.id)) === undefined) {
      await repo.createUser(REQUESTER);
    }
    await resetProfileToRiccarton();
    // 说明行只在列表非空时出现：发一张 Job（默认地址 Mount Wellington，
    // 距 Manukau City Centre 约 9 km，在半径 50 内），结束后取消。
    const job = await publishE2eJob(REQUESTER.id, JOB_TITLE);
    jobId = job.id;
    context = await browser.newContext({ viewport: VIEWPORT });
    page = await context.newPage();
    // 登录不带目标，落在 Worker 角色首页 /worker/jobs：资料页照 Scenario
    // 从导航进入。装上 forbidDirectNavigation 后不许再手输网址。
    await login(page, WORKER.phone, "/");
    forbidDirectNavigation(page);
  });

  test.afterAll(async () => {
    await context.close();
    if (jobId !== undefined) {
      await cancelE2eJob(REQUESTER.id, jobId);
    }
  });

  test("en、390×844：从导航进资料页，选 Auckland 过滤出 Manukau City Centre，保存成功，抢单列表按常驻区域估算距离；三张全页截图（#2466）", async ({}, testInfo) => {
    await clickNav(page, EN.nav, /^Me$/);
    await expect(page).toHaveURL("/worker/me");

    const takeShot = async (name: ShotName): Promise<void> => {
      const file = testInfo.outputPath(`2466-${name}.png`);
      await fullPageScreenshot(page, file);
      await testInfo.attach(SHOT_NAMES[name], {
        path: file,
        contentType: "image/png",
      });
    };
    await walkSuburbScenario(EN, jobId!, takeShot);
  });

  test("en、390×844：半径填 0 保存失败，页面滚到半径框并聚焦，截图「保存失败滚动到错误处」（#2466）", async ({}, testInfo) => {
    // 上一轮保存成功后回到资料页：全新加载，半径是已保存的 50。
    await clickNav(page, EN.nav, /^Me$/);
    const profileForm = page.getByRole("form", { name: EN.formName, exact: true });
    const radius = profileForm.locator('input[name="radiusKm"]');
    await expect(radius).toHaveCount(1);
    await expect(radius).toHaveValue("50");
    await radius.fill("0");

    await profileForm.getByRole("button", { name: EN.save, exact: true }).click();

    await expect(radius).toBeFocused();
    const radiusError = await fieldError(radius);
    await expect(radiusError).toBeInViewport();
    await expect(radiusError).toContainText(EN.radiusError);

    // fullPageScreenshot 会临时拉高视口，看不出滚动位置：只截当前视口。
    const file = testInfo.outputPath("2466-save-failure.png");
    await page.screenshot({ path: file });
    await testInfo.attach("保存失败滚动到错误处", {
      path: file,
      contentType: "image/png",
    });
  });

  test("zh-CN、390×844：同一场景走通，城市 / 城区的 label、占位项、提示与保存提示都是中文（#2466）", async () => {
    // 上一轮已把资料存成 Manukau City Centre / Auckland：先重置常驻地，
    // 「选 Auckland」才是一次真正的换城市。先改库再切语言——switchLang
    // 的跳转是整页加载，SSR 才会读到新资料。
    await resetProfileToRiccarton();
    try {
      await switchLang(page, "zh-CN", "/worker/me");
      await walkSuburbScenario(ZH, jobId!, undefined);
    } finally {
      // switchLang 写的是 users.lang：恢复成 en，不把本文件切的语言留给
      // 同账号的下一次运行。
      await repo.updateUserLang(WORKER.id, "en");
    }
  });

  test("无 JS：退回两个原生输入框仍能保存；伪造 Manukau + Auckland 返回 notFound（#2466）", async ({ browser }) => {
    // 无 JS 下 login 用不了（辅助函数靠 page.evaluate 建表单）：复用已
    // 登录 context 的 storageState，这个 context 不装 forbidDirectNavigation。
    const noJsContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      javaScriptEnabled: false,
      storageState: await page.context().storageState(),
    });
    try {
      const noJs = await noJsContext.newPage();
      await noJs.goto("/worker/me");
      const profileForm = noJs.getByRole("form", {
        name: EN.formName,
        exact: true,
      });
      const cityInput = profileForm.locator('input[name="homeCity"]');
      const suburbInput = profileForm.locator('input[name="homeSuburb"]');
      // 两个原生文本输入框：不是下拉、没有 combobox role。
      await expect(cityInput).toHaveCount(1);
      await expect(suburbInput).toHaveCount(1);
      expect(await cityInput.evaluate((el) => el.tagName)).toBe("INPUT");
      expect(await suburbInput.evaluate((el) => el.tagName)).toBe("INPUT");
      await expect(suburbInput).not.toHaveAttribute("role", "combobox");

      // 整页 POST 合法组合：保存成功。
      await cityInput.fill("Auckland");
      await suburbInput.fill("Manukau City Centre");
      await profileForm
        .getByRole("button", { name: EN.save, exact: true })
        .click();
      await expect(noJs.getByText(EN.saved, { exact: true })).toBeVisible();

      // 伪造不存在的组合：返回的页面在城区字段下报 notFound。
      await suburbInput.fill("Manukau");
      await profileForm
        .getByRole("button", { name: EN.save, exact: true })
        .click();
      // 先等整页 POST 返回的新文档把城区标成 invalid，再读 aria-describedby：
      // 否则可能读到提交前旧文档上的属性（没有报错 id）。
      await expect(suburbInput).toHaveAttribute("aria-invalid", "true");
      const suburbError = await fieldError(suburbInput);
      await expect(suburbError).toContainText(EN.notFound);
    } finally {
      await noJsContext.close();
    }
  });
});
