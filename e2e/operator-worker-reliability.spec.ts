// Operator Worker 详情页的 Reliability 区块场景 e2e 与两机型截图（#2820，
// UAT R4 G2-a）：造一个「2 次放弃 + 1 次 No-show」的 Worker（分数
// 100 − 5 − 5 − 40 = 50，低于抢单门槛 60；3 次 suspendable 事件在 7 天内
// → 停接单），Operator 从 /operator/workers 点进详情，断言分数、门槛、
// 状态两条 warning 与按时间倒序的三行明细（中英），再由 Operator 在
// /operator/disputes 的 UI 上裁定误判成立（#2692：裁定必须走 Operator
// UI，support/db.ts 的 disputes() 直接调 resolveNoShowAppeal 不发通知），
// 回到详情断言分数回升到 90、两条 warning 换成「正常」、撤销的那行分值
// 列变成「已撤销，已还 40 分」。
//
// 截图（#2820 验收标准 3）：撤销前 iPhone 15（393×852）截 en、Pixel 8
//（412×915）截 zh-CN，整页（fullPageScreenshot，写法照 #2650），断言宽
// 等于机型视口宽——整页图不比视口宽就是没有横向溢出。
//
// 单点行为（权限 403、loader 契约、隐私裁剪、文案按元素）由
// operator.workers.$id.test.ts 与 render 测试覆盖，这里只串场景。
//
// 账号（号段 +6421000282xx，不与别的文件共用）整场各登录一次：发码有
// 60 秒限频，too_soon 等出窗口重试（loginSoon，写法照
// operator-worker-identity-hold）；换 context 用 storageState。
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";

import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";

import { disputes, pool, repo } from "./support/db";
import { abandon, grab, publishE2eJobInWindow } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const WORKER_ID = "worker-2820";
const WORKER_PHONE = "+642100028201";
const WORKER_NAME = "Reliability Target 2820";
const REQUESTER_ID = "requester-2820";
const REQUESTER_PHONE = "+642100028202";
const OPERATOR_PHONE = "+642100028203";
const JOB_TITLE = "E2E operator worker reliability job";

/** 票面指定的两台手机。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };

/** 状态行的文案（Alert；停接单的日期按 NZ 本地日格式化，断言用正则）。 */
const STATUS = {
  ok: { en: "Normal", "zh-CN": "正常" },
  low: {
    en: "Score too low to grab new jobs",
    "zh-CN": "分数过低，不能抢单",
  },
  suspended: {
    en: /Can't grab new jobs until \d{1,2} [A-Z][a-z]{2} \d{4}/,
    "zh-CN": /停接单至 \d{4}年\d{1,2}月\d{1,2}日/,
  },
} as const;

/** 明细行类型列（倒序：No-show 最新，两次放弃在前一天/再前一天）。 */
const FACTOR_KINDS = {
  en: ["No-show", "Light abandonment", "Light abandonment"],
  "zh-CN": ["No-show", "轻度放弃", "轻度放弃"],
} as const;

/** 撤销行的分值列（loader 已按语言拼好）。 */
const OVERTURNED_POINTS = {
  en: "Overturned, 40 points refunded",
  "zh-CN": "已撤销，已还 40 分",
} as const;

const DETAIL_PATH = `/operator/workers/${WORKER_ID}`;

/** 手机视口（写法同 no-show-overturned-display）。 */
type Viewport = { width: number; height: number };

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/** 建号先按手机号查重（写法同 no-show-overturned-display 的 ensureUser）。 */
async function ensureUser(input: {
  id?: string;
  phone: string;
  role: "worker" | "requester" | "operator";
  displayName?: string;
  operatorPermission?: "general" | "finance";
}): Promise<void> {
  const existing = await repo.getUserByPhone(input.phone);
  if (existing !== undefined) {
    return;
  }
  await repo.createUser(input);
}

/**
 * login 的一层兜底（写法照 operator-worker-identity-hold）：发码有 60 秒
 * 限频，too_soon 没写挑战、没发短信，等出窗口重试一次即可，其余错误原样抛。
 */
async function loginSoon(
  page: Page,
  phone: string,
  redirectTo: string,
): Promise<void> {
  try {
    await login(page, phone, redirectTo);
  } catch (error) {
    if (!String(error).includes("too_soon")) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 61_000));
    await login(page, phone, redirectTo);
  }
}

/** 每个账号整场只登录一次：登录后存 storageState 给后面的 context 用。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<StorageState> {
  const context = await browser.newContext({ viewport: IPHONE_15 });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

/** 整页截图存 test-results，断言宽是机型视口宽（横向不溢出，验收标准 3），
    且明细表在自己的滚动容器里也不横向溢出——整页宽等于视口时，表格仍可能
    在 DataTable 的 overflow-auto 容器内被裁（浏览器验收：iPhone 15 en
    撤销后 scrollWidth 331 > clientWidth 325）。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
): Promise<void> {
  const overflow = await reliabilitySection(page)
    .locator("table")
    .evaluate((table) => {
      const container = table.parentElement!;
      return {
        scrollWidth: container.scrollWidth,
        clientWidth: container.clientWidth,
      };
    });
  expect(overflow.scrollWidth, `${name} 明细表横向溢出`).toBeLessThanOrEqual(
    overflow.clientWidth,
  );
  const file = testInfo.outputPath(name);
  await fullPageScreenshot(page, file);
  const size = await pngSize(file);
  expect(size.width, name).toBe(viewport.width);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** Reliability 区块（Card：h2 标题往上两级到卡片根）。 */
function reliabilitySection(page: Page) {
  return page
    .getByRole("heading", { level: 2, name: "Reliability", exact: true })
    .locator("../..");
}

/** 区块里的明细表（唯一的 table；行 0 是表头，后面按时间倒序）。 */
function factorRows(page: Page) {
  return reliabilitySection(page).getByRole("row");
}

let operatorState: StorageState;

test.describe.serial("Operator Worker 详情页 Reliability 区块", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    await ensureUser({
      id: WORKER_ID,
      phone: WORKER_PHONE,
      role: "worker",
      displayName: WORKER_NAME,
    });
    await ensureUser({
      id: REQUESTER_ID,
      phone: REQUESTER_PHONE,
      role: "requester",
    });
    await ensureUser({
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });

    // 造 Reliability 事件：两次放弃（窗口自定在 25/28 小时后，离 abandon
    // 有 1 小时余量——轻度要「距窗口开始至少 24 小时」，publishE2eJob 的
    // 首张单是 24 小时整，发布后几秒 abandon 会掉进重度 −15；放弃后单
    // 不再占并发，下一张能接着抢）+ 一次判定的 No-show（扣 40）。第三次
    // grab 时只有 2 次 suspendable 事件，不会被暂停拦（暂停要 3 次），同
    // app/routes/operator.workers.$id.test.ts。
    const abandonWindow = (hoursAhead: number) => ({
      start: new Date(Date.now() + hoursAhead * 60 * 60 * 1000),
      end: new Date(Date.now() + (hoursAhead + 2) * 60 * 60 * 1000),
    });
    const job1 = await publishE2eJobInWindow(
      REQUESTER_ID,
      `${JOB_TITLE} abandon 1`,
      "general-repair",
      abandonWindow(25),
    );
    const assignment1 = await grab(WORKER_ID, job1.id);
    await abandon(WORKER_ID, assignment1.id);
    const job2 = await publishE2eJobInWindow(
      REQUESTER_ID,
      `${JOB_TITLE} abandon 2`,
      "general-repair",
      abandonWindow(28),
    );
    const assignment2 = await grab(WORKER_ID, job2.id);
    await abandon(WORKER_ID, assignment2.id);
    const job3 = await publishE2eJobInWindow(
      REQUESTER_ID,
      JOB_TITLE,
      "general-repair",
      abandonWindow(31),
    );
    const assignment3 = await grab(WORKER_ID, job3.id);

    // 挪过 No-show 截止（窗口开始 2 小时前）再跑一轮规则判定（生产里在
    // 调度进程的 advanceToNow 里跑；造数同 no-show-overturned-display）。
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job3.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
    const judged = await repo.getAssignment(assignment3.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);

    // Worker 在期限内提交申诉（Core 命令；裁定在用例里走 Operator UI）。
    await disputes().openNoShowAppeal(WORKER_ID, assignment3.id, {
      text: "I was there on time, but check-in kept failing.",
      lang: "en",
    });

    operatorState = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/workers",
    );
  });

  // 场景上半场（验收标准 1、3）：详情页显示分数 50、门槛 60、两条 warning
  //（分数过低 + 停接单至，同时成立都显示）、三行明细按时间倒序（中英）。
  // iPhone 15 截 en、Pixel 8 截 zh-CN，整页不横向溢出。
  test("撤销前：分数 50、门槛 60、两条 warning、三行倒序（中英截图）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({
      viewport: IPHONE_15,
      storageState: operatorState,
    });
    try {
      const page = await context.newPage();
      await page.goto(DETAIL_PATH);
      // 语言存进 users.lang、跨用例生效：先显式钉回 en 再断言 en。
      await switchLang(page, "en", DETAIL_PATH);

      const section = reliabilitySection(page);
      await expect(section).toBeVisible();
      // 分数与门槛大字（数字直出，不进文案模板）。
      await expect(section.getByText("50", { exact: true })).toHaveCount(1);
      await expect(section.getByText("60", { exact: true })).toHaveCount(1);
      // 两条 warning（role="alert"；组件先渲染停接单、再渲染分数过低，
      // 票面：同时成立时两条都显示）。
      const alerts = section.getByRole("alert");
      await expect(alerts).toHaveCount(2);
      await expect(alerts.nth(0)).toContainText(STATUS.suspended.en);
      await expect(alerts.nth(1)).toContainText(STATUS.low.en);
      // 三行明细按时间倒序：No-show 最新，两次放弃在后。
      const rows = factorRows(page);
      await expect(rows).toHaveCount(4);
      await expect(rows.nth(1)).toContainText(FACTOR_KINDS.en[0]!);
      await expect(rows.nth(2)).toContainText(FACTOR_KINDS.en[1]!);
      await expect(rows.nth(3)).toContainText(FACTOR_KINDS.en[2]!);
      await expect(rows.nth(1)).toContainText("−40");
      await takeShot(testInfo, "2820-reliability-iphone15-en.png", page, IPHONE_15);

      // 切中文：分数、状态、明细类型都是中文，Pixel 8 整页截图（换机型
      // 视口，同一 context 直接 setSize；fullPageScreenshot 截完恢复的是
      // 切过的视口，用例结束随 context 关闭）。
      await switchLang(page, "zh-CN", DETAIL_PATH);
      await page.setViewportSize(PIXEL_8);
      await page.goto(DETAIL_PATH);
      await expect(reliabilitySection(page)).toBeVisible();
      const alertsZh = reliabilitySection(page).getByRole("alert");
      await expect(alertsZh).toHaveCount(2);
      await expect(alertsZh.nth(0)).toContainText(STATUS.suspended["zh-CN"]);
      await expect(alertsZh.nth(1)).toContainText(STATUS.low["zh-CN"]);
      const rowsZh = factorRows(page);
      await expect(rowsZh).toHaveCount(4);
      await expect(rowsZh.nth(1)).toContainText(FACTOR_KINDS["zh-CN"][0]!);
      await expect(rowsZh.nth(2)).toContainText(FACTOR_KINDS["zh-CN"][1]!);
      await expect(rowsZh.nth(3)).toContainText(FACTOR_KINDS["zh-CN"][2]!);
      await takeShot(testInfo, "2820-reliability-pixel8-zh-CN.png", page, PIXEL_8);
    } finally {
      await context.close();
    }
  });

  // 裁定走 Operator UI（通知真实发出；support/db.ts 的 disputes() 直接
  // 调 resolveNoShowAppeal 不发通知，写法同 no-show-overturned-display）。
  test("Operator 从队列在 UI 裁定误判成立", async ({ browser }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({
      viewport: IPHONE_15,
      storageState: operatorState,
    });
    try {
      const page = await context.newPage();
      await page.goto("/operator/disputes");
      await switchLang(page, "en", "/operator/disputes");
      // 队列里这一行：按本单详情链接定位（链接 href 带本单 Assignment id）。
      // 只找本 spec 的 Worker：CI 共享库里别的 spec 也有 No-show 行。
      const assignmentId = (await repo.listAssignments()).find(
        (row) => row.workerId === WORKER_ID && row.noShowAt !== undefined,
      )!.id;
      const link = page.locator(`a[href="/operator/disputes/${assignmentId}"]`);
      await expect(link).toHaveCount(1);
      await link.click();
      await expect(page).toHaveURL(`/operator/disputes/${assignmentId}`);

      // 选「误判成立」提交后显示结果、选项消失。
      await page
        .getByRole("radio", {
          name: "Overturn the No-show (the appeal is upheld)",
          exact: true,
        })
        .check();
      await page.getByRole("button", { name: "Submit No-show ruling" }).click();
      await expect(page.getByRole("radio")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // 场景下半场（验收标准 1：与 /worker/me 同口径，撤销的 No-show 显示
  // 「已撤销，已还分」且分数里不扣）：分数回升 40 到 90，撤销不进暂停
  // 计数（#2692 读取层跳过）→ 只剩 2 次 suspendable，停接单解除、分数
  // 过低消失，状态换成「正常」；行数不变，撤销那行的分值列换成已还分。
  test("撤销后：分数 90、状态正常、该行显示「已撤销，已还 40 分」（中英）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({
      viewport: IPHONE_15,
      storageState: operatorState,
    });
    try {
      const page = await context.newPage();
      await page.goto(DETAIL_PATH);
      await switchLang(page, "en", DETAIL_PATH);

      const section = reliabilitySection(page);
      await expect(section).toBeVisible();
      await expect(section.getByText("90", { exact: true })).toHaveCount(1);
      // warning 全消失，状态是 success「正常」（role="status"，不在
      // role="alert" 里）。
      await expect(section.getByRole("alert")).toHaveCount(0);
      await expect(section.getByText(STATUS.ok.en, { exact: true })).toHaveCount(1);
      // 行数不变：撤销那行（倒序第一）的分值列换成已还分文案，类型列
      // 仍是 No-show，两次放弃照旧。
      const rows = factorRows(page);
      await expect(rows).toHaveCount(4);
      await expect(rows.nth(1)).toContainText(FACTOR_KINDS.en[0]!);
      await expect(rows.nth(1)).toContainText(OVERTURNED_POINTS.en);
      await expect(rows.nth(2)).toContainText(FACTOR_KINDS.en[1]!);
      await expect(rows.nth(3)).toContainText(FACTOR_KINDS.en[2]!);
      await takeShot(testInfo, "2820-reliability-overturned-en.png", page, IPHONE_15);

      // 切中文：文案换中文。
      await switchLang(page, "zh-CN", DETAIL_PATH);
      await page.goto(DETAIL_PATH);
      const sectionZh = reliabilitySection(page);
      await expect(sectionZh).toBeVisible();
      await expect(sectionZh.getByRole("alert")).toHaveCount(0);
      await expect(
        sectionZh.getByText(STATUS.ok["zh-CN"], { exact: true }),
      ).toHaveCount(1);
      const rowsZh = factorRows(page);
      await expect(rowsZh).toHaveCount(4);
      await expect(rowsZh.nth(1)).toContainText(OVERTURNED_POINTS["zh-CN"]);
      await expect(rowsZh.nth(2)).toContainText(FACTOR_KINDS["zh-CN"][1]!);
      await expect(rowsZh.nth(3)).toContainText(FACTOR_KINDS["zh-CN"][2]!);
    } finally {
      await context.close();
    }
  });
});
