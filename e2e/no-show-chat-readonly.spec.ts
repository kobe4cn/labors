// No-show 后聊天只读走通（#2685，票面 e2e 验收标准 3）：Worker 抢单、
// Requester 先发一条消息（正向对照：grabbed 时能发），把 Time Window 回拨
// 过截止、跑一轮 noShowRule 判定（造数同 no-show-appeal）。判定后：
// - Worker 任务详情页与 Requester 工单详情页的聊天入口从「Chat / 聊天」
//   变成「View chat history / 查看聊天记录」，链接仍指向聊天页；
// - 聊天页对双方只读：显示 No-show 专属提示、没有发送表单，历史消息还在。
//
// 截图：一张 No-show 工单的入口与只读聊天页，iPhone 15（393×852）与
// Pixel 8（412×915）× en / zh-CN 各一组，Worker 与 Requester 都截；文件名
// 带机型、语言、角色、页面，挂成测试附件供 PR 的 Browser check 引用。
//
// 没有 No-show 种子数据；Worker 与 Requester 都现建账号（判 No-show 扣
// Reliability，不弄脏共享的 worker-1；发码 60 秒限频按账号算，每个账号
// 整场只登录一次，换视口用 storageState 新建 context）。账号（号段
// +6421000276xx）与 Job 都归本文件专用。
import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";
import type { Job } from "../app/core/ports";
import { PostgresDisputeStore } from "../app/db/postgres-dispute-store";

import { disputes, pool, rawRepo, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const WORKER_ID = "worker-2685";
const WORKER_PHONE = "+642100027601";
const REQUESTER_ID = "requester-2685";
const REQUESTER_PHONE = "+642100027602";

const JOB_TITLE = "E2E no-show chat readonly job";
/** 判定前 Requester 发的消息：只读后双方都还能看到这条（历史可查）。 */
const MESSAGE = "See you at 9 am tomorrow.";

/** 聊天页的 No-show 专属只读提示（chat.readOnly.noShow）。 */
const NO_SHOW_HINT = {
  en: "This assignment was marked as No-show. The chat is read-only.",
  "zh-CN": "这张工单已被判定 No-show，聊天只读。",
} as const;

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
 * 手机视口截图：按机型、语言、角色、页面命名存进 test-results 并挂成附件
 * （outputPath + attach 写法照 identity-verification-scenario 的 takeShot；
 * 不用 support/job-map.ts 里固定 390 宽的那个）。先滚动 focus、断言 focus
 * 与 alsoVisible 都在视口里再截，断言尺寸就是机型视口。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  options: { focus?: Locator; alsoVisible?: Locator[] } = {},
): Promise<void> {
  const file = testInfo.outputPath(name);
  if (options.focus !== undefined) {
    await options.focus.scrollIntoViewIfNeeded();
  }
  for (const locator of [options.focus, ...(options.alsoVisible ?? [])]) {
    if (locator !== undefined) {
      await expect(locator).toBeInViewport();
    }
  }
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
 * login 的一层兜底（写法同 identity-verification-scenario）：发码有 60 秒
 * 限频（RESEND_INTERVAL_MS），用例重试会对同一号码再次发码、撞上一轮的
 * lastSentAt 返回 too_soon。等出窗口重试一次即可；其余错误原样抛。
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

let workerState: StorageState;
let requesterState: StorageState;
let job: Job | undefined;
let assignmentId = "";

test.describe.serial("No-show 后聊天只读", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插（写法同 identity-verification-scenario）：测试超时会让
    // Playwright 重启 worker、beforeAll 对同一个共享库重跑，直接插会撞
    // users 主键。
    if ((await rawRepo.getUser(WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
      });
    }
    if ((await rawRepo.getUser(REQUESTER_ID)) === undefined) {
      await rawRepo.createUser({
        id: REQUESTER_ID,
        phone: REQUESTER_PHONE,
        role: "requester",
      });
    }
    job = await publishE2eJob(REQUESTER_ID, JOB_TITLE);
    const assignment = await grab(WORKER_ID, job.id);
    assignmentId = assignment.id;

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
  });

  test("No-show 后双方入口变「查看聊天记录」、聊天页只读且历史可见：两种机型两种语言截图（#2685）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    const detailPaths = {
      worker: `/worker/assignments/${assignmentId}`,
      requester: `/requester/jobs/${job!.id}`,
    } as const;

    // 正向对照（判定前，Browser check 第 4 步）：Worker 在 grabbed 单的
    // 详情页看到的入口仍是「Chat」，聊天页有输入框和发送按钮。
    const workerSetup = await browser.newContext({
      viewport: IPHONE_15,
      storageState: workerState,
    });
    try {
      const workerPage = await workerSetup.newPage();
      await workerPage.goto(detailPaths.worker);
      const workerChatLink = workerPage.getByRole("link", {
        name: "Chat",
        exact: true,
      });
      await expect(workerChatLink).toHaveAttribute(
        "href",
        `/assignments/${assignmentId}/chat`,
      );
      await expect(
        workerPage.getByRole("link", { name: "View chat history", exact: true }),
      ).toHaveCount(0);
      await workerChatLink.click();
      await expect(workerPage).toHaveURL(`/assignments/${assignmentId}/chat`);
      await expect(workerPage.getByPlaceholder("Type a message")).toBeVisible();
      await expect(workerPage.getByRole("button", { name: "Send" })).toBeVisible();
    } finally {
      await workerSetup.close();
    }

    // 正向对照（判定前）：Requester 从详情页的「Chat」进入聊天页发一条
    // 消息——grabbed 时能发；判定后这条就是双方都能看到的历史。
    const setup = await browser.newContext({
      viewport: IPHONE_15,
      storageState: requesterState,
    });
    try {
      const setupPage = await setup.newPage();
      await setupPage.goto(detailPaths.requester);
      const chatLink = setupPage.getByRole("link", {
        name: "Chat",
        exact: true,
      });
      await expect(chatLink).toHaveAttribute(
        "href",
        `/assignments/${assignmentId}/chat`,
      );
      await chatLink.click();
      await expect(setupPage).toHaveURL(`/assignments/${assignmentId}/chat`);
      await setupPage.getByPlaceholder("Type a message").fill(MESSAGE);
      await setupPage.getByRole("button", { name: "Send" }).click();
      await expect(
        setupPage.locator("li").filter({ hasText: MESSAGE }),
      ).toHaveCount(1);
    } finally {
      await setup.close();
    }

    // 挪过 No-show 截止（窗口开始 2 小时前）再跑一轮规则判定（生产里在
    // 调度进程的 advanceToNow 里跑；造数同 no-show-appeal）。
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job!.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
    const judged = await repo.getAssignment(assignmentId);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);

    // 双方 × 两种机型 × 两种语言：详情页入口与只读聊天页各截一张。
    for (const device of DEVICES) {
      for (const lang of LANGS) {
        const entryLabel = lang === "en" ? "View chat history" : "查看聊天记录";
        const chatLabel = lang === "en" ? "Chat" : "聊天";
        for (const role of ["worker", "requester"] as const) {
          const context = await browser.newContext({
            viewport: device.viewport,
            storageState: role === "worker" ? workerState : requesterState,
          });
          try {
            const page = await context.newPage();
            await page.goto(detailPaths[role]);
            await switchLang(page, lang, detailPaths[role]);
            await expect(page.locator("html")).toHaveAttribute("lang", lang);

            // 入口：文案换成「查看聊天记录」，链接仍指向聊天页；原文案
            // 不再出现（入口只有一个按钮）。
            const entry = page.getByRole("link", {
              name: entryLabel,
              exact: true,
            });
            await expect(entry).toHaveCount(1);
            await expect(entry).toHaveAttribute(
              "href",
              `/assignments/${assignmentId}/chat`,
            );
            await expect(
              page.getByRole("link", { name: chatLabel, exact: true }),
            ).toHaveCount(0);
            await takeShot(
              testInfo,
              `nosc-2685-${device.key}-${lang}-${role}-entry.png`,
              page,
              device.viewport,
              { focus: entry },
            );

            // 点进聊天页：No-show 专属只读提示，没有发送表单（输入框与
            // 发送按钮都不在），历史消息仍可查看。
            await entry.click();
            await expect(page).toHaveURL(`/assignments/${assignmentId}/chat`);
            const hint = page.getByText(NO_SHOW_HINT[lang]);
            await expect(hint).toBeVisible();
            await expect(
              page.getByPlaceholder(
                lang === "en" ? "Type a message" : "输入消息",
              ),
            ).toHaveCount(0);
            await expect(
              page.getByRole("button", {
                name: lang === "en" ? "Send" : "发送",
              }),
            ).toHaveCount(0);
            await expect(page.getByText(MESSAGE)).toBeVisible();
            await takeShot(
              testInfo,
              `nosc-2685-${device.key}-${lang}-${role}-chat.png`,
              page,
              device.viewport,
              { focus: page.getByText(MESSAGE), alsoVisible: [hint] },
            );
          } finally {
            await context.close();
          }
        }
      }
    }
  });
});

// No-show 误判成立后的只读提示（#2731，票面 Browser check）：聊天仍只读
//（#2685 口径不变），裁定 noShowOverturned 的单提示换成「工人已不在这张单
// 上，聊天只读。」（en 同义），发送仍 409；裁定维持（noShowUpheld）的单
// 仍是原 No-show 文案。Requester、两个 Worker、Operator 都现建（号段
// +6421000276xx 的 03–06），申诉与裁定走 Dispute 门面 / store 造数
//（写法同 no-show-appeal 的 #2671 用例），Requester 整场只登录一次。
const OVERTURNED_HINT = {
  en: "The worker is no longer on this assignment. The chat is read-only.",
  "zh-CN": "工人已不在这张单上，聊天只读。",
} as const;

test("No-show 误判成立后聊天提示「工人已不在这张单上」（中英）、发送仍 409；裁定维持仍是 No-show 提示（#2731）", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const requesterId = "requester-2731";
  const requesterPhone = "+642100027603";
  if ((await rawRepo.getUser(requesterId)) === undefined) {
    await rawRepo.createUser({
      id: requesterId,
      phone: requesterPhone,
      role: "requester",
    });
  }
  const operator = await repo.createUser({
    phone: "+642100027606",
    role: "operator",
    operatorPermission: "general",
  });

  /** 现建 Worker 抢单 → 回拨窗口判 No-show → 申诉 → 按 verdict 裁定。 */
  async function judgedWithVerdict(
    workerPhone: string,
    title: string,
    verdict: "noShowOverturned" | "noShowUpheld",
  ): Promise<string> {
    const worker = await repo.createUser({ phone: workerPhone, role: "worker" });
    const judgedJob = await publishE2eJob(requesterId, title);
    const assignment = await grab(worker.id, judgedJob.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [judgedJob.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
    const judged = await repo.getAssignment(assignment.id);
    expect(judged?.noShowAt).toBeInstanceOf(Date);
    await disputes().openNoShowAppeal(worker.id, assignment.id, {
      text: "I was there on time.",
      lang: "en",
    });
    const resolved = await new PostgresDisputeStore(pool).resolveNoShowAppeal(
      assignment.id,
      { verdict, operatorId: operator.id, at: new Date() },
    );
    expect(resolved?.noShowVerdict).toBe(verdict);
    return assignment.id;
  }

  const overturnedId = await judgedWithVerdict(
    "+642100027604",
    "E2E no-show overturned chat job",
    "noShowOverturned",
  );
  const upheldId = await judgedWithVerdict(
    "+642100027605",
    "E2E no-show upheld chat job",
    "noShowUpheld",
  );
  const overturnedChat = `/assignments/${overturnedId}/chat`;
  const upheldChat = `/assignments/${upheldId}/chat`;

  await loginSoon(page, requesterPhone, overturnedChat);

  // 1. zh：误判成立那单的提示是新文案（恰好一处），没有输入框和发送
  //    按钮，原 No-show 文案不出现；页面内发送仍被拒（409）。
  await switchLang(page, "zh-CN", overturnedChat);
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(
    page.getByText(OVERTURNED_HINT["zh-CN"], { exact: true }),
  ).toHaveCount(1);
  await expect(page.getByText(NO_SHOW_HINT["zh-CN"], { exact: true })).toHaveCount(0);
  await expect(page.getByPlaceholder("输入消息")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "发送" })).toHaveCount(0);
  const status = await page.evaluate(async () => {
    const response = await fetch(location.pathname, {
      method: "POST",
      body: new URLSearchParams({ body: "还在吗" }),
      redirect: "manual",
    });
    return response.status;
  });
  expect(status).toBe(409);

  // 2. en：同一单是新的英文提示。
  await switchLang(page, "en", overturnedChat);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByText(OVERTURNED_HINT.en, { exact: true })).toHaveCount(1);
  await expect(page.getByText(NO_SHOW_HINT.en, { exact: true })).toHaveCount(0);
  await expect(page.getByPlaceholder("Type a message")).toHaveCount(0);

  // 3. 裁定维持那单（zh）：仍是原来的 No-show 只读提示。
  await switchLang(page, "zh-CN", upheldChat);
  await expect(page.getByText(NO_SHOW_HINT["zh-CN"], { exact: true })).toHaveCount(1);
  await expect(
    page.getByText(OVERTURNED_HINT["zh-CN"], { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByPlaceholder("输入消息")).toHaveCount(0);
});
