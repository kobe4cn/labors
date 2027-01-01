// 表单提交网络中断（#3082，R6 IDV-012）：Worker 身份核验页与 Credential
// 页在提交请求发不出去（手机断网）时不再整页跳「Something went wrong」
// 500 错误页——留在原页，已填字段与已选文件保留，表单上方出现可重试的
// 网络错误提示，恢复网络后直接再点提交即成功。服务端只收到第二次提交，
// 不产生重复记录。用 page.route 只 abort 本路由 .data 的 POST（loader 的
// GET 照常放行：中断结果下 shouldRevalidate 返回 false，页面本就不会重跑
// loader），恢复用 unroute 后再点一次提交断言。填表前统一 networkidle 等
// 水合，语言切换等重定向落地（两处防赛跑的理由见用例内注释）。
// 账号：两个专用号段（+64210003120x），流程用例走 en；两机型截图里
// iPhone 15 出 zh-CN（中英文案各见一次），Pixel 8 出 en。截图断言物理
// 像素宽 = 视口宽 × DPR（takeShot 同时断言高）。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { pool, rawRepo } from "./support/db";
import { PLACEHOLDER_JPEG_PHOTO, PLACEHOLDER_PHOTO } from "./support/flow";
import { takeShot } from "./support/job-map";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";
import { isoDateYearsAhead } from "./support/dates";

/** 流程用例的专用账号（新号段，避开其他文件）。 */
const WORKER_ID = "worker-3082";
const WORKER_PHONE = "+642100031201";
/** 截图用例的专用账号：流程用例提交成功后核验变 pending、表单消失，
    截图要表单在场，两个账号互不牵连。 */
const SHOT_WORKER_ID = "worker-3082-shot";
const SHOT_WORKER_PHONE = "+642100031202";

const IDENTITY = "/worker/identity";
const CREDENTIALS = "/worker/credentials";

/** Worker 提交的证件有效期。 */
const ID_EXPIRES_ON = isoDateYearsAhead(3, "06-30");
/** Credential 执照号：中断前填的值，恢复后提交成功要在列表里出现。 */
const LICENCE = "EW 308201";

const EN_ALERT =
  "Network connection lost. Please check your connection and try again.";
const ZH_ALERT = "网络连接中断，请检查网络后重试";
/** root ErrorBoundary 的 500 标题：中断后不得出现。 */
const ERROR_TITLE = "Something went wrong";

/** 票面指定的两台手机（AC3）：DPR 只能在建 context 时设。 */
const DEVICES = [
  {
    key: "iphone15-zh",
    lang: "zh-CN",
    viewport: { width: 393, height: 852 },
    dpr: 3,
  },
  {
    key: "pixel8-en",
    lang: "en",
    viewport: { width: 412, height: 915 },
    dpr: 2.625,
  },
] as const;

/** 两页表单的可见文案按语言分开（zh 机型用中文标签填表、点按钮）。 */
const LABELS = {
  en: {
    documentType: "Document type",
    expiresOn: "ID expiry date",
    openWorkVisa: "Open work visa that allows self-employment",
    submitIdentity: "Submit for review",
    credentialType: "Credential type",
    licenceNumber: "Licence number",
    photo: "ID photo",
    submitCredential: "Submit application",
    alert: EN_ALERT,
  },
  "zh-CN": {
    documentType: "证件类型",
    expiresOn: "证件有效期",
    openWorkVisa: "允许自雇的开放工作签证",
    submitIdentity: "提交审核",
    credentialType: "Credential 类型",
    licenceNumber: "执照号",
    photo: "证件照片",
    submitCredential: "提交申请",
    alert: ZH_ALERT,
  },
} as const;

type Lang = keyof typeof LABELS;

/** 只拦本路由 .data 的 POST（提交请求发不出去），GET 照常放行。 */
async function abortPost(page: Page, path: string) {
  await page.route(`**${path}.data*`, (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
}

/**
 * 断言中断后的页面：网络提示恰好一条（先断存在，否定断言不空过，
 * #1101）、没有跳 500 错误页。调用方再单独断言各自表单的留存值。
 */
async function expectNetworkAlert(page: Page, lang: Lang) {
  // 注意不能写 getByRole("alert", { name })：alert 这个 live-region 角色
  // 不从内容命名（name-from-author only），accessible name 恒为空，带
  // name 的过滤永远 0（Playwright 的 role 引擎如此，ariaSnapshot 能显示
  // 文字但 name 匹配不上）。所以用 role=alert 定位再按文字过滤。
  const alert = page.getByRole("alert").filter({ hasText: LABELS[lang].alert });
  await expect(alert).toHaveCount(1);
  await expect(alert).toBeVisible();
  await expect(page.getByRole("heading", { name: ERROR_TITLE })).toHaveCount(0);
}

/** 已选文件仍在 file input 里（页面不重载才会保留，丢了立即红）。 */
async function expectFilesKept(page: Page, names: readonly string[]) {
  for (const name of names) {
    const count = await page
      .locator(`input[name="${name}"]`)
      .evaluate((el) => (el as HTMLInputElement).files?.length ?? 0);
    expect(count, name).toBe(1);
  }
}

/** 填身份核验表单：驾照 + 开放工作签证（要交证明，三个文件控件都在场）。 */
async function fillIdentityForm(page: Page, lang: Lang) {
  const label = LABELS[lang];
  await page.getByLabel(label.documentType).selectOption("nz_driver_licence");
  await page.getByLabel(label.openWorkVisa).check();
  await page.getByLabel(label.expiresOn).fill(ID_EXPIRES_ON);
  for (const name of ["idPhoto", "selfie", "workRightsProof"]) {
    await page.locator(`input[name="${name}"]`).setInputFiles(PLACEHOLDER_PHOTO);
  }
}

/** 中断后身份核验表单的留存断言：字段值不变、三个文件都还在。 */
async function expectIdentityFormKept(page: Page, lang: Lang) {
  const label = LABELS[lang];
  await expect(page.getByLabel(label.documentType)).toHaveValue(
    "nz_driver_licence",
  );
  await expect(page.getByLabel(label.openWorkVisa)).toBeChecked();
  await expect(page.getByLabel(label.expiresOn)).toHaveValue(ID_EXPIRES_ON);
  await expectFilesKept(page, ["idPhoto", "selfie", "workRightsProof"]);
}

/** 填 Credential 表单：持牌电工 + 执照号 + 证件照（jpg，写法同 main-flow）。 */
async function fillCredentialForm(page: Page, lang: Lang) {
  const label = LABELS[lang];
  await page.getByLabel(label.credentialType).selectOption("electrician");
  await page.getByLabel(label.licenceNumber, { exact: true }).fill(LICENCE);
  await page.getByLabel(label.photo).setInputFiles(PLACEHOLDER_JPEG_PHOTO);
}

/** 中断后 Credential 表单的留存断言：类型、执照号与文件都还在。 */
async function expectCredentialFormKept(page: Page, lang: Lang) {
  const label = LABELS[lang];
  await expect(page.getByLabel(label.credentialType)).toHaveValue(
    "electrician",
  );
  await expect(page.getByLabel(label.licenceNumber, { exact: true })).toHaveValue(
    LICENCE,
  );
  await expectFilesKept(page, ["photo"]);
}

test.describe.serial("Worker 表单网络中断", () => {
  /** 流程用例复用的已登录状态（beforeAll 登录一次）。 */
  let workerState: Awaited<ReturnType<BrowserContext["storageState"]>>;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插（写法同 identity-verification-scenario）：测试超时会让
    // Playwright 重启 worker、beforeAll 对同一个共享库重跑，直接插会撞
    // users 主键。场景前提是「未提交」：删掉本 Worker 上一轮的核验与
    // Credential 记录（专用账号，删的是本文件自己造的数据）。
    if ((await rawRepo.getUser(WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
      });
    }
    await pool.query(
      "delete from worker_identity_verifications where worker_id = $1",
      [WORKER_ID],
    );
    await pool.query("delete from worker_credentials where worker_id = $1", [
      WORKER_ID,
    ]);
    // 每个账号整场只登录一次（发码 60 秒限频），流程用例复用 storageState。
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginSoon(page, WORKER_PHONE, IDENTITY);
    workerState = await context.storageState();
    await context.close();
  });

  test("身份核验页：中断留原页不跳 500，字段与文件保留，恢复后提交成功", async ({
    browser,
  }) => {
    const context = await browser.newContext({ storageState: workerState });
    try {
      const page = await context.newPage();
      await page.goto(IDENTITY);
      // networkidle 等 JS 加载完、hydration 结束（写法同 main-flow）：
      // 没水合就填值/点提交，水合渲染会抹掉刚填的受控值、点击走的也是
      // 原生提交而不是 clientAction。
      await page.waitForLoadState("networkidle");
      await abortPost(page, IDENTITY);
      await fillIdentityForm(page, "en");
      await page
        .getByRole("button", { name: LABELS.en.submitIdentity })
        .click();
      await expectNetworkAlert(page, "en");
      await expectIdentityFormKept(page, "en");

      // 恢复网络（取消拦截）后直接再点提交：服务端只收到这一次，成功。
      await page.unroute(`**${IDENTITY}.data*`);
      await page
        .getByRole("button", { name: LABELS.en.submitIdentity })
        .click();
      await expect(page).toHaveURL(new RegExp(`${IDENTITY}\\?submitted=1$`));
      await expect(page.getByTestId("identity-submitted")).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test("Credential 页：中断留原页不跳 500，字段与文件保留，恢复后提交成功", async ({
    browser,
  }) => {
    const context = await browser.newContext({ storageState: workerState });
    try {
      const page = await context.newPage();
      await page.goto(CREDENTIALS);
      // networkidle 等水合（理由见上一用例注释）。
      await page.waitForLoadState("networkidle");
      await abortPost(page, CREDENTIALS);
      await fillCredentialForm(page, "en");
      await page
        .getByRole("button", { name: LABELS.en.submitCredential })
        .click();
      await expectNetworkAlert(page, "en");
      await expectCredentialFormKept(page, "en");

      await page.unroute(`**${CREDENTIALS}.data*`);
      await page
        .getByRole("button", { name: LABELS.en.submitCredential })
        .click();
      // 恢复后提交成功：列表出现该类型的待审记录，执照号正是中断前填的
      // （留存的值随表单提交上去，没有重复记录——中断那次服务端没收到）。
      const card = page.getByRole("region", { name: "Licensed Electrician" });
      await expect(card).toContainText("Under review");
      await expect(card).toContainText(LICENCE);
    } finally {
      await context.close();
    }
  });

  test("两机型截图：中断提示在场（4 张）", async ({ browser }, testInfo) => {
    // hook 里的 setTimeout 只作用于 hook 本身，用例体里要再设一次：
    // 本用例 = 单独登录 + 两台机型 × 两页流程 + 截图，超默认 30 秒。
    test.setTimeout(180_000);
    // 截图账号单独建（理由见 SHOT_WORKER_ID 注释）。中断的提交到不了
    // 服务端，本账号不会产生 pending 记录，直接登录取 storageState。
    if ((await rawRepo.getUser(SHOT_WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: SHOT_WORKER_ID,
        phone: SHOT_WORKER_PHONE,
        role: "worker",
      });
    }
    const loginContext = await browser.newContext();
    const loginPage = await loginContext.newPage();
    await loginSoon(loginPage, SHOT_WORKER_PHONE, IDENTITY);
    const shotState = await loginContext.storageState();

    for (const device of DEVICES) {
      // 语言是账号级状态（POST /lang 写 users.lang，跨 context 共享）：
      // 前一台机型改过会影响这一台，所以每台都先切到目标语言（iPhone 出
      // zh-CN、Pixel 出 en，中英文文案各见一次）。切换放在登录 context 的
      // 这一页做，不占用截屏页。switchLang 的 framenavigated 会提前返回
      //（run4 实测：evaluate 返回时 POST /lang 还没发出），而 redirect
      // 目标与当前地址相同没法 waitForURL——所以等目标语言的提交按钮
      // 渲染出来才算切完。不等的话设备页会和迟到的 redirect 赛跑：
      // redirect 提交时刚填的 select 值被丢掉，点击被原生 required 校验
      // 挡下，请求根本发不出去。
      await switchLang(loginPage, device.lang, IDENTITY);
      await loginPage
        .getByRole("button", { name: LABELS[device.lang].submitIdentity })
        .waitFor();

      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: shotState,
      });
      try {
        const page = await context.newPage();
        // 设备页只管按账号语言（上一步已写进 users.lang）直接 goto，
        // 服务端渲染出目标语言，流程与上面两个用例同形。
        await page.goto(IDENTITY);
        // networkidle 等 JS 加载完、hydration 结束（写法同 main-flow，
        // 理由见上一用例注释）。
        await page.waitForLoadState("networkidle");
        const label = LABELS[device.lang];
        await abortPost(page, IDENTITY);
        await fillIdentityForm(page, device.lang);
        await page
          .getByRole("button", { name: label.submitIdentity })
          .click();
        const alert = page
          .getByRole("alert")
          .filter({ hasText: label.alert });
        await expect(alert).toHaveCount(1);
        await takeShot(
          testInfo,
          `idv-network-identity-${device.key}.png`,
          page,
          alert,
          [],
          { viewport: device.viewport, dpr: device.dpr },
        );
        await page.unroute(`**${IDENTITY}.data*`);

        await page.goto(CREDENTIALS);
        // networkidle 等水合（理由见上一用例注释）。
        await page.waitForLoadState("networkidle");
        await abortPost(page, CREDENTIALS);
        await fillCredentialForm(page, device.lang);
        await page
          .getByRole("button", { name: label.submitCredential })
          .click();
        const credentialAlert = page
          .getByRole("alert")
          .filter({ hasText: label.alert });
        await expect(credentialAlert).toHaveCount(1);
        await takeShot(
          testInfo,
          `idv-network-credentials-${device.key}.png`,
          page,
          credentialAlert,
          [],
          { viewport: device.viewport, dpr: device.dpr },
        );
        await page.unroute(`**${CREDENTIALS}.data*`);
      } finally {
        await context.close();
      }
    }
    await loginContext.close();
  });
});
