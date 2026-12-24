// No-show 误判成立显示场景 e2e 与两机型中英截图（#2736，票面验收）：
// Worker 的申诉（Core 命令造数，同 no-show-appeal）由 Operator 从
// /operator/disputes 队列点进详情、在 UI 上选「误判成立」提交——裁定
// 必须走 Operator UI：support/db.ts 的 disputes() 没注入 notifier，直接
// 调 store 的 resolveNoShowAppeal 不发通知，通知断言会落空。裁定后依次
// 断言三方页面（Worker 任务详情 / 我的工单、Requester Job 详情、
// Operator Job 详情）的「No-show 已撤销（申诉成立）」状态签与「申诉
// 成立」时间线节点（中英各一）、Worker / Requester 通知页的裁定专用
// 通知（裁定真实发出的）、聊天页的只读提示；最后截 iPhone 15
//（393×852）与 Pixel 8（412×915）× en / zh-CN 的 Worker 任务详情、
// Requester Job 详情、聊天页共 12 张，存进 test-results/ 并挂成附件。
//
// 没有 No-show 种子数据；Worker / Requester / Operator 都现建账号
// （号段 +6421000276xx 的 07–09，避开既有场景的号段；判 No-show 扣
// Reliability，不弄脏共享账号。发码 60 秒限频按账号算，每个账号整场只
// 登录一次，换视口用 storageState 新建 context）。不先取消 Job：取消后
// Requester 状态签会显示 Cancelled，看不到误判撤销的口径（本票各页面
// 断言的独立覆盖见 no-show-appeal / no-show-chat-readonly / 路由测试）。
import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";
import type { Job, OperatorPermission, User, UserRole } from "../app/core/ports";

import { disputes, pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const WORKER_ID = "worker-2736";
const WORKER_PHONE = "+642100027607";
const REQUESTER_ID = "requester-2736";
const REQUESTER_PHONE = "+642100027608";
const OPERATOR_PHONE = "+642100027609";
const JOB_TITLE = "E2E no-show overturned display job";

/** 误判成立后各详情页的撤销状态签（StatusBadge / h1 旁标记）。 */
const OVERTURNED_BADGE = {
  en: "No-show overturned (appeal upheld)",
  "zh-CN": "No-show 已撤销（申诉成立）",
} as const;

/** 裁定后各页面时间线（第一个 list / 卡片与区块内的 list）的节点标签。 */
const TIMELINE = {
  worker: {
    en: ["Grabbed", "No-show", "Appeal upheld"],
    "zh-CN": ["已抢单", "已判定 No-show", "申诉成立"],
  },
  requester: {
    en: ["No-show", "Appeal upheld"],
    "zh-CN": ["No-show", "申诉成立"],
  },
  operator: {
    en: ["No-show", "Appeal upheld"],
    "zh-CN": ["已判定 No-show", "申诉成立"],
  },
} as const;

/** 聊天页误判成立后的只读提示（chat.readOnly.noShowOverturned）。 */
const CHAT_HINT = {
  en: "The worker is no longer on this assignment. The chat is read-only.",
  "zh-CN": "工人已不在这张单上，聊天只读。",
} as const;

/** Requester Job 详情撤销卡：标题（Job 仍 grabbed 时换成「已撤销」口气，
 *  #2770）与「裁定时间」行。 */
const REQUESTER_CARD_HEADING = {
  en: "No-show overturned",
  "zh-CN": "No-show 判定已撤销",
} as const;
const OVERTURNED_AT = {
  en: "Overturned at",
  "zh-CN": "撤销时间",
} as const;

/** 裁定真实发出的两条专用通知（notifications.event.*，按当前语言渲染）。 */
const workerNotice = (title: string) => ({
  en: `Your No-show appeal for job "${title}" was accepted; the deducted Reliability has been restored.`,
  "zh-CN": `你的 No-show 申诉成立，扣掉的 Reliability 已恢复（工单「${title}」）。`,
});
const requesterNotice = (title: string) => ({
  en: `The Worker's No-show for job "${title}" has been overturned; the refund is not affected.`,
  "zh-CN": `该工人的 No-show 已撤销，退款不受影响（工单「${title}」）。`,
});

type Viewport = { width: number; height: number };

/** 票面指定的两台手机。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
const DEVICES = [
  { key: "iphone15", viewport: IPHONE_15 },
  { key: "pixel8", viewport: PIXEL_8 },
] as const;

const LANGS = ["en", "zh-CN"] as const;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * 建号先按手机号查重（写法同 no-show-chat-readonly 的 beforeAll 查重：
 * worker 重启会让 beforeAll 对同一个共享库重跑，直接插会撞 users 的
 * 手机号唯一约束）。
 */
async function ensureUser(input: {
  id?: string;
  phone: string;
  role: UserRole;
  operatorPermission?: OperatorPermission;
}): Promise<User> {
  const existing = await repo.getUserByPhone(input.phone);
  if (existing !== undefined) {
    return existing;
  }
  return repo.createUser(input);
}

/**
 * 手机视口截图：按机型、语言、页面命名存进 test-results 并挂成附件
 * （outputPath + attach 写法照 no-show-chat-readonly 的 takeShot）。先
 * 滚动 focus、断言 focus 在视口里再截，断言尺寸就是机型视口。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  options: { focus: Locator },
): Promise<void> {
  const file = testInfo.outputPath(name);
  await options.focus.scrollIntoViewIfNeeded();
  await expect(options.focus).toBeInViewport();
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(viewport.width);
  expect(size.height, name).toBe(viewport.height);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/**
 * login 的一层兜底（写法同 no-show-chat-readonly）：发码有 60 秒限频
 *（RESEND_INTERVAL_MS），worker 重启后的重跑会对同一号码再次发码、撞上
 * 一轮的 lastSentAt 返回 too_soon。等出窗口重试一次即可；其余错误原样抛。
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

/** 每个账号整场只登录一次：登录后存 storageState 给换视口的 context 用。 */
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

/** 详情页 h1 里的状态徽章（StatusBadge，写法同 no-show-appeal）。 */
function statusBadge(page: Page) {
  return page.getByRole("heading", { level: 1 }).locator("span.rounded-full");
}

/** 详情页时间线（页面上第一个 list）各节点的标签文案（每个 li 的第一个 p）。 */
function timelineLabels(page: Page) {
  return page
    .getByRole("list")
    .first()
    .getByRole("listitem")
    .locator("p:first-of-type");
}

/** Operator Job 详情里标题为「No-show」的区块（Card：h2 的父元素）。 */
function operatorNoShowSection(page: Page) {
  return page
    .getByRole("heading", { level: 2, name: "No-show", exact: true })
    .locator("..");
}

/** 用 storageState 开一个指定机型的 context，用完关掉。 */
async function withContext<T>(
  browser: Browser,
  options: { viewport: Viewport; storageState: StorageState },
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({
    viewport: options.viewport,
    storageState: options.storageState,
  });
  try {
    const page = await context.newPage();
    return await run(page);
  } finally {
    await context.close();
  }
}

let workerState: StorageState;
let requesterState: StorageState;
let operatorState: StorageState;
let job: Job | undefined;
let assignmentId = "";

test.describe.serial("No-show 误判成立显示场景", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const worker = await ensureUser({
      id: WORKER_ID,
      phone: WORKER_PHONE,
      role: "worker",
    });
    const requester = await ensureUser({
      id: REQUESTER_ID,
      phone: REQUESTER_PHONE,
      role: "requester",
    });
    await ensureUser({
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });

    job = await publishE2eJob(requester.id, JOB_TITLE);
    const assignment = await grab(worker.id, job.id);
    assignmentId = assignment.id;

    // 挪过 No-show 截止（窗口开始 2 小时前）再跑一轮规则判定（生产里在
    // 调度进程的 advanceToNow 里跑；造数同 no-show-appeal）。
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
    const judged = await repo.getAssignment(assignmentId);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);

    // Worker 在期限内提交申诉（Core 命令；UI 提交已由 no-show-appeal 覆盖）。
    await disputes().openNoShowAppeal(worker.id, assignmentId, {
      text: "I was there on time, but check-in kept failing.",
      lang: "en",
    });

    workerState = await loginAndSaveState(
      browser,
      WORKER_PHONE,
      `/worker/assignments/${assignmentId}`,
    );
    requesterState = await loginAndSaveState(
      browser,
      REQUESTER_PHONE,
      `/requester/jobs/${job.id}`,
    );
    operatorState = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/disputes",
    );
  });

  test("Operator 从队列在 UI 裁定误判成立：提交后详情显示裁定结果（#2736）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: IPHONE_15, storageState: operatorState },
      async (page) => {
        await page.goto("/operator/disputes");
        // 队列里这一行：按本单详情链接定位（链接 href 带本单 Assignment
        // id，标题相同的多行也点不错），来源是「No-show appeal」。
        const link = page.locator(
          `a[href="/operator/disputes/${assignmentId}"]`,
        );
        await expect(link).toHaveCount(1);
        await expect(link).toHaveText(JOB_TITLE);
        const row = page.getByRole("row").filter({ has: link });
        await expect(row).toHaveCount(1);
        await expect(row.getByText("No-show appeal", { exact: true })).toBeVisible();
        await link.click();
        await expect(page).toHaveURL(`/operator/disputes/${assignmentId}`);

        // 只有「误判成立」「误判不成立」两个裁定选项；选「误判成立」
        // 提交后显示结果、选项消失（#2694 的写法）。
        const overturn = page.getByRole("radio", {
          name: "Overturn the No-show (the appeal is upheld)",
          exact: true,
        });
        await expect(
          page.getByRole("radio", {
            name: "Keep the No-show (the appeal is rejected)",
            exact: true,
          }),
        ).toBeVisible();
        await expect(page.locator('[name="intent"]')).toHaveCount(2);
        await overturn.check();
        await page.getByRole("button", { name: "Submit No-show ruling" }).click();
        await expect(
          page.getByText(OVERTURNED_BADGE.en, { exact: true }),
        ).toBeVisible();
        await expect(page).toHaveURL(`/operator/disputes/${assignmentId}`);
        await expect(page.getByRole("radio")).toHaveCount(0);
      },
    );
  });

  test("Worker 任务详情与我的工单：撤销状态签与「申诉成立」节点（中英）（#2736）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: IPHONE_15, storageState: workerState },
      async (page) => {
        const detailPath = `/worker/assignments/${assignmentId}`;
        await page.goto(detailPath);
        // 语言存进 users.lang、跨用例生效：每个语言段先显式切过去，不靠
        // 上一段留下的状态。
        await switchLang(page, "en", detailPath);

        // en：状态签换成撤销文案；时间线在 No-show 节点之后紧跟「申诉
        // 成立」节点。
        await expect(statusBadge(page)).toHaveCount(1);
        await expect(statusBadge(page)).toHaveText(OVERTURNED_BADGE.en);
        await expect(timelineLabels(page)).toHaveText(TIMELINE.worker.en);
        // 「申诉成立」节点带裁定时刻（Dispute 记录的 resolvedAt）。
        await expect(
          page
            .getByRole("list")
            .first()
            .getByRole("listitem")
            .nth(2)
            .locator("p")
            .nth(1),
        ).not.toBeEmpty();

        // zh：状态签与节点换中文（切完重新 goto，保证按新语言渲染）。
        await switchLang(page, "zh-CN", detailPath);
        await page.goto(detailPath);
        await expect(statusBadge(page)).toHaveText(OVERTURNED_BADGE["zh-CN"]);
        await expect(timelineLabels(page)).toHaveText(TIMELINE.worker["zh-CN"]);

        // 「我的工单」列表里这一单的卡片状态签同样换成撤销文案（中英各
        // 一次；列表卡片的状态签不在 h1 里，按卡片链接定位并先断言唯一，
        // 写法同 no-show-appeal 的 #2730 用例）。
        const listBadge = page
          .locator(`a[href="/worker/assignments/${assignmentId}"]`)
          .locator("span.rounded-full");
        await page.goto("/worker/assignments");
        await expect(listBadge).toHaveCount(1);
        await expect(listBadge).toHaveText(OVERTURNED_BADGE["zh-CN"]);
        await switchLang(page, "en", "/worker/assignments");
        await expect(listBadge).toHaveCount(1);
        await expect(listBadge).toHaveText(OVERTURNED_BADGE.en);
      },
    );
  });

  test("Worker 与 Requester 通知页各有裁定专用通知（中英）（#2736）", async ({
    browser,
  }) => {
    const workerText = workerNotice(JOB_TITLE);
    const requesterText = requesterNotice(JOB_TITLE);
    await withContext(
      browser,
      { viewport: IPHONE_15, storageState: workerState },
      async (page) => {
        await page.goto("/worker/notifications");
        await switchLang(page, "en", "/worker/notifications");
        // 整条通知是提交按钮，按钮的可及名含整段文案（含标题）：按
        // getByRole("button", { name }) 断言恰好一条（#2732 的写法）。
        await expect(
          page.getByRole("button", { name: workerText.en }),
        ).toHaveCount(1);
        await switchLang(page, "zh-CN", "/worker/notifications");
        await expect(
          page.getByRole("button", { name: workerText["zh-CN"] }),
        ).toHaveCount(1);
      },
    );
    await withContext(
      browser,
      { viewport: IPHONE_15, storageState: requesterState },
      async (page) => {
        await page.goto("/requester/notifications");
        await switchLang(page, "en", "/requester/notifications");
        await expect(
          page.getByRole("button", { name: requesterText.en }),
        ).toHaveCount(1);
        await switchLang(page, "zh-CN", "/requester/notifications");
        await expect(
          page.getByRole("button", { name: requesterText["zh-CN"] }),
        ).toHaveCount(1);
      },
    );
  });

  test("Requester Job 详情：撤销状态签、撤销卡的「裁定时间」行与「申诉成立」节点（中英）（#2736）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: IPHONE_15, storageState: requesterState },
      async (page) => {
        const jobPath = `/requester/jobs/${job!.id}`;
        await page.goto(jobPath);
        // 语言存进 users.lang、跨用例生效：先显式切回 en 再断言 en。
        await switchLang(page, "en", jobPath);

        // en：状态签是撤销文案；撤销卡里有「Overturned at」行与
        // No-show → Appeal upheld 时间线（#2734 的写法）。
        const enCard = page
          .getByRole("heading", {
            name: REQUESTER_CARD_HEADING.en,
            exact: true,
          })
          .locator("..");
        await expect(enCard).toHaveCount(1);
        await expect(statusBadge(page)).toHaveText(OVERTURNED_BADGE.en);
        await expect(
          enCard.getByText(OVERTURNED_AT.en, { exact: true }),
        ).toBeVisible();
        await expect(
          enCard.getByRole("listitem").locator("p:first-of-type"),
        ).toHaveText(TIMELINE.requester.en);

        // zh：状态签、卡片标记与时间线节点换中文。
        await switchLang(page, "zh-CN", jobPath);
        const zhCard = page
          .getByRole("heading", {
            name: REQUESTER_CARD_HEADING["zh-CN"],
            exact: true,
          })
          .locator("..");
        await expect(zhCard).toHaveCount(1);
        await expect(statusBadge(page)).toHaveText(OVERTURNED_BADGE["zh-CN"]);
        await expect(
          zhCard.getByText(OVERTURNED_AT["zh-CN"], { exact: true }),
        ).toBeVisible();
        await expect(
          zhCard.getByRole("listitem").locator("p:first-of-type"),
        ).toHaveText(TIMELINE.requester["zh-CN"]);
      },
    );
  });

  test("聊天页只读提示换成「工人已不在这张单上」（中英）（#2736）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: IPHONE_15, storageState: workerState },
      async (page) => {
        const chatPath = `/assignments/${assignmentId}/chat`;
        await page.goto(chatPath);
        // 语言存进 users.lang、跨用例生效：先显式切回 en 再断言 en。
        await switchLang(page, "en", chatPath);
        // 误判成立那单的提示是新文案（恰好一处），没有输入框和发送按钮
        //（#2731 的写法；提示末尾带句号，按 i18n 原文断言）。
        await expect(
          page.getByText(CHAT_HINT.en, { exact: true }),
        ).toHaveCount(1);
        await expect(page.getByPlaceholder("Type a message")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0);

        await switchLang(page, "zh-CN", chatPath);
        await expect(
          page.getByText(CHAT_HINT["zh-CN"], { exact: true }),
        ).toHaveCount(1);
        await expect(page.getByPlaceholder("输入消息")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "发送" })).toHaveCount(0);
      },
    );
  });

  test("Operator Job 详情 No-show 区块：撤销标记与「申诉成立」节点（中英）（#2736）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: IPHONE_15, storageState: operatorState },
      async (page) => {
        const jobPath = `/operator/jobs/${job!.id}`;
        await page.goto(jobPath);
        // 语言存进 users.lang、跨用例生效：先显式切回 en 再断言 en。
        await switchLang(page, "en", jobPath);

        // en：区块唯一，标记是撤销文案，时间线 No-show → Appeal upheld，
        // 「申诉成立」节点带裁定时间（第二个 p 非空）。
        const section = operatorNoShowSection(page);
        await expect(section).toHaveCount(1);
        await expect(section.locator("span.rounded-full")).toHaveText(
          OVERTURNED_BADGE.en,
        );
        const nodes = section.getByRole("listitem");
        await expect(nodes.locator("p:first-of-type")).toHaveText(
          TIMELINE.operator.en,
        );
        await expect(nodes.nth(1).locator("p").nth(1)).not.toBeEmpty();

        // zh：标记与节点换中文。
        await switchLang(page, "zh-CN", jobPath);
        await expect(section.locator("span.rounded-full")).toHaveText(
          OVERTURNED_BADGE["zh-CN"],
        );
        await expect(nodes.locator("p:first-of-type")).toHaveText(
          TIMELINE.operator["zh-CN"],
        );
      },
    );
  });

  test("两机型中英截图：Worker 任务详情、Requester Job 详情、聊天页共 12 张（#2736）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    for (const device of DEVICES) {
      for (const lang of LANGS) {
        // Worker 任务详情：撤销状态签在标题旁。
        await withContext(
          browser,
          { viewport: device.viewport, storageState: workerState },
          async (page) => {
            const detailPath = `/worker/assignments/${assignmentId}`;
            await page.goto(detailPath);
            await switchLang(page, lang, detailPath);
            await expect(page.locator("html")).toHaveAttribute("lang", lang);
            const badge = statusBadge(page);
            await expect(badge).toHaveText(OVERTURNED_BADGE[lang]);
            await takeShot(
              testInfo,
              `nsod-2736-${device.key}-${lang}-worker-detail.png`,
              page,
              device.viewport,
              { focus: badge },
            );
          },
        );

        // Requester Job 详情：撤销卡在状态签下方的卡片里。
        await withContext(
          browser,
          { viewport: device.viewport, storageState: requesterState },
          async (page) => {
            const jobPath = `/requester/jobs/${job!.id}`;
            await page.goto(jobPath);
            await switchLang(page, lang, jobPath);
            await expect(page.locator("html")).toHaveAttribute("lang", lang);
            const card = page
              .getByRole("heading", {
                name: REQUESTER_CARD_HEADING[lang],
                exact: true,
              })
              .locator("..");
            await expect(card).toHaveCount(1);
            await expect(statusBadge(page)).toHaveText(OVERTURNED_BADGE[lang]);
            await expect(
              card.getByText(OVERTURNED_AT[lang], { exact: true }),
            ).toBeVisible();
            await takeShot(
              testInfo,
              `nsod-2736-${device.key}-${lang}-requester-job.png`,
              page,
              device.viewport,
              { focus: card },
            );
          },
        );

        // 聊天页：只读提示在消息列表上方。
        await withContext(
          browser,
          { viewport: device.viewport, storageState: workerState },
          async (page) => {
            const chatPath = `/assignments/${assignmentId}/chat`;
            await page.goto(chatPath);
            await switchLang(page, lang, chatPath);
            await expect(page.locator("html")).toHaveAttribute("lang", lang);
            const hint = page.getByText(CHAT_HINT[lang], { exact: true });
            await expect(hint).toBeVisible();
            await takeShot(
              testInfo,
              `nsod-2736-${device.key}-${lang}-chat.png`,
              page,
              device.viewport,
              { focus: hint },
            );
          },
        );
      }
    }
  });
});
