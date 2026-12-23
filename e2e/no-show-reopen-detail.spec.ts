// 重新放出后的 Requester 详情页（#2687，票面 e2e 验收标准）：已判
// No-show 的单被 Requester 重新放出（Job 回 open、还没人再 Grab）后：
// - No-show 卡片退化为精简说明卡：只有标题与判定时间，没有自动取消
//   时限、退款金额和任何按钮；
// - 「这位工人」卡片（收藏 / 拉黑、头像）整体不出现；
// - 聊天入口是「View chat history / 查看聊天记录」，指向 A1（已判
//   No-show 的那条 Assignment）的聊天页。
// 另一个 Worker 再次 Grab（A2）后：工人卡片恢复（收藏记在 A2 的 Worker
// 名下，A1 的 Worker 没有标记）、聊天入口恢复「Chat / 聊天」指向 A2、
// 精简说明卡消失。
//
// 截图：重新放出未 Grab 与再次 Grab 两种状态，iPhone 15（393×852）与
// Pixel 8（412×915）× en / zh-CN 各一组，文件名带机型、语言与状态，挂成
// 测试附件供 PR 的 Browser check 引用。
//
// 没有 No-show 种子数据；三个账号（Requester、被判 No-show 的 Worker、
// 再次 Grab 的 Worker）都现建（判 No-show 扣 Reliability，不弄脏共享的
// worker-1）。只有 Requester 走 UI 登录（发码 60 秒限频，整场只登录一次，
// 换视口用 storageState 新建 context）；两个 Worker 不进 UI——Grab 与
// 断言都走 repo 层（worker 端的 UI Grab 门禁另由 #2660 / #23926 的 e2e
// 覆盖）。账号（号段 +6421000287xx）与 Job 都归本文件专用。
import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";
import type { Job } from "../app/core/ports";

import { pool, rawRepo, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const REQUESTER_ID = "requester-2687";
const REQUESTER_PHONE = "+642100028701";
const NO_SHOW_WORKER_ID = "worker-2687a";
const NO_SHOW_WORKER_PHONE = "+642100028702";
const NEXT_WORKER_ID = "worker-2687b";
const NEXT_WORKER_PHONE = "+642100028703";

const JOB_TITLE = "E2E no-show reopen detail job";

/** 精简说明卡与工人卡片的双语文案（按元素断言用）。 */
const CARD_TITLE = {
  en: "Worker marked as No-show",
  "zh-CN": "工人已被判定 No-show（未到场）",
} as const;
const MARKED_AT = {
  en: "Marked at",
  "zh-CN": "判定时间",
} as const;
const AUTO_CANCEL_AT = {
  en: "Auto-cancel deadline",
  "zh-CN": "自动取消时限",
} as const;
const CANCEL_REFUND = {
  en: "Cancel and refund in full",
  "zh-CN": "取消并全额退款",
} as const;
const REOPEN = {
  en: "Re-release to other workers",
  "zh-CN": "重新放出",
} as const;
const WORKER_CARD = {
  en: "This worker",
  "zh-CN": "这位工人",
} as const;
const MARK_FAVORITE = {
  en: "Favorite this worker",
  "zh-CN": "收藏这位工人",
} as const;
const AVATAR_ALT = {
  en: "Worker profile photo",
  "zh-CN": "工人头像",
} as const;
/** 聊天入口：重新放出后指向 A1（历史），再次 Grab 后指向 A2。 */
const HISTORY_ENTRY = {
  en: "View chat history",
  "zh-CN": "查看聊天记录",
} as const;
const CHAT_ENTRY = {
  en: "Chat",
  "zh-CN": "聊天",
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
 * 手机视口截图：按机型、语言、状态命名存进 test-results 并挂成附件（写法
 * 同 no-show-chat-readonly 的 takeShot）。先滚动 focus、断言 focus 与
 * alsoVisible 都在视口里再截，断言尺寸就是机型视口。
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
 * login 的一层兜底（写法同 no-show-chat-readonly）：发码有 60 秒限频
 *（RESEND_INTERVAL_MS），用例重试会对同一号码再次发码、撞上一轮的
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

let requesterState: StorageState;
let job: Job | undefined;
let assignmentA1Id = "";
let assignmentA2Id = "";

test.describe.serial("重新放出后的详情页", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插（写法同 no-show-chat-readonly）：测试超时会让
    // Playwright 重启 worker、beforeAll 对同一个共享库重跑，直接插会撞
    // users 主键。
    if ((await rawRepo.getUser(REQUESTER_ID)) === undefined) {
      await rawRepo.createUser({
        id: REQUESTER_ID,
        phone: REQUESTER_PHONE,
        role: "requester",
      });
    }
    if ((await rawRepo.getUser(NO_SHOW_WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: NO_SHOW_WORKER_ID,
        phone: NO_SHOW_WORKER_PHONE,
        role: "worker",
      });
    }
    if ((await rawRepo.getUser(NEXT_WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: NEXT_WORKER_ID,
        phone: NEXT_WORKER_PHONE,
        role: "worker",
      });
    }
    job = await publishE2eJob(REQUESTER_ID, JOB_TITLE);
    const a1 = await grab(NO_SHOW_WORKER_ID, job.id);
    assignmentA1Id = a1.id;
    // 挪过 No-show 截止（窗口开始 2 小时前、结束 3 小时后：剩余 ≥ 宽限
    // 30 + 路程 60，重新放出的门槛满足）再跑一轮规则判定（生产里在调度
    // 进程的 advanceToNow 里跑；造数同 no-show-chat-readonly）。
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
    const judged = await repo.getAssignment(assignmentA1Id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);

    requesterState = await loginAndSaveState(
      browser,
      REQUESTER_PHONE,
      `/requester/jobs/${job.id}`,
    );
  });

  test("重新放出未 Grab → 再次 Grab：工人卡片与聊天入口按当前 Assignment 切换（中英文、两种机型截图）（#2687）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    const detailPath = `/requester/jobs/${job!.id}`;

    // Requester 在被判 No-show 的详情页点「重新放出」（入口本身是
    // #2660 已验的按钮）：状态签变 Waiting for a worker、单回 open。
    const reopenContext = await browser.newContext({
      viewport: IPHONE_15,
      storageState: requesterState,
    });
    try {
      const page = await reopenContext.newPage();
      await page.goto(detailPath);
      const reopenButton = page.getByRole("button", {
        name: REOPEN.en,
      });
      await expect(reopenButton).toHaveCount(1);
      await reopenButton.click();
      await expect(
        page
          .getByRole("heading", { level: 1 })
          .getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
    } finally {
      await reopenContext.close();
    }

    // 状态 1：重新放出、还没人再 Grab（Job open、当前 Assignment 是带
    // noShowAt 的 A1）——精简说明卡在，工人卡片与头像不在，聊天入口是
    // 「查看聊天记录」指向 A1。
    for (const device of DEVICES) {
      for (const lang of LANGS) {
        const context = await browser.newContext({
          viewport: device.viewport,
          storageState: requesterState,
        });
        try {
          const page = await context.newPage();
          await page.goto(detailPath);
          await switchLang(page, lang, detailPath);
          await expect(page.locator("html")).toHaveAttribute("lang", lang);

          // 精简说明卡：标题恰好一张，判定时间行在；时限、退款说明与
          // 全部按钮不出现。
          const cardTitle = page.getByRole("heading", {
            name: CARD_TITLE[lang],
            exact: true,
          });
          await expect(cardTitle).toHaveCount(1);
          await expect(
            page.getByText(MARKED_AT[lang], { exact: true }),
          ).toBeVisible();
          await expect(
            page.getByText(AUTO_CANCEL_AT[lang], { exact: true }),
          ).toHaveCount(0);
          await expect(
            page.getByText(
              lang === "en"
                ? "If you cancel, the full job price and Service Fee are refunded."
                : "取消后，工单价格与平台服务费将全额退还。",
            ),
          ).toHaveCount(0);
          await expect(
            page.getByRole("button", { name: CANCEL_REFUND[lang] }),
          ).toHaveCount(0);
          await expect(
            page.getByRole("button", { name: REOPEN[lang] }),
          ).toHaveCount(0);

          // 工人卡片整体不出现：标题、收藏按钮、头像都没有。
          await expect(
            page.getByRole("heading", {
              name: WORKER_CARD[lang],
              exact: true,
            }),
          ).toHaveCount(0);
          await expect(
            page.getByRole("button", { name: MARK_FAVORITE[lang] }),
          ).toHaveCount(0);
          await expect(
            page.getByRole("img", { name: AVATAR_ALT[lang] }),
          ).toHaveCount(0);

          // 聊天入口：「查看聊天记录」指向 A1，原「聊天」文案不出现。
          const historyEntry = page.getByRole("link", {
            name: HISTORY_ENTRY[lang],
            exact: true,
          });
          await expect(historyEntry).toHaveCount(1);
          await expect(historyEntry).toHaveAttribute(
            "href",
            `/assignments/${assignmentA1Id}/chat`,
          );
          await expect(
            page.getByRole("link", { name: CHAT_ENTRY[lang], exact: true }),
          ).toHaveCount(0);

          await takeShot(
            testInfo,
            `nosrd-2687-${device.key}-${lang}-reopened.png`,
            page,
            device.viewport,
            { focus: cardTitle, alsoVisible: [historyEntry] },
          );

          // 点「查看聊天记录」进到 A1 的聊天页：No-show 只读提示在，
          // 输入框与发送按钮都不出现（Browser check 第 2 步）。
          await historyEntry.click();
          await expect(page).toHaveURL(`/assignments/${assignmentA1Id}/chat`);
          await expect(
            page.getByText(
              lang === "en"
                ? "This assignment was marked as No-show. The chat is read-only."
                : "这张工单已被判定 No-show，聊天只读。",
            ),
          ).toBeVisible();
          await expect(
            page.getByPlaceholder(lang === "en" ? "Type a message" : "输入消息"),
          ).toHaveCount(0);
          await expect(
            page.getByRole("button", { name: lang === "en" ? "Send" : "发送" }),
          ).toHaveCount(0);
        } finally {
          await context.close();
        }
      }
    }

    // 另一个 Worker 再次 Grab（A1 已判 No-show 的 Worker 被 #2659 永久
    // 拒，必须换人）：走 repo 层 grab（同 beforeAll 的 A1）——UI 的 Grab
    // 按钮有身份核验门禁（worker-2687b 没有核验记录、按钮禁用），而本票
    // 验的是 Requester 详情页随当前 Assignment 切换，不是抢单门禁（UI 抢
    // 单路径由 #2660 的 e2e 覆盖）。
    const a2 = await grab(NEXT_WORKER_ID, job!.id);
    assignmentA2Id = a2.id;
    expect(assignmentA2Id).not.toBe(assignmentA1Id);
    expect(a2.status).toBe("grabbed");
    expect(a2.workerId).toBe(NEXT_WORKER_ID);

    // 状态 2：再次 Grab（A2）——工人卡片恢复、聊天入口恢复「聊天」指向
    // A2、精简说明卡消失。
    for (const device of DEVICES) {
      for (const lang of LANGS) {
        const context = await browser.newContext({
          viewport: device.viewport,
          storageState: requesterState,
        });
        try {
          const page = await context.newPage();
          await page.goto(detailPath);
          await switchLang(page, lang, detailPath);
          await expect(page.locator("html")).toHaveAttribute("lang", lang);

          // 精简说明卡消失；工人卡片恢复：标题与收藏 / 拉黑按钮都在。
          await expect(
            page.getByRole("heading", {
              name: CARD_TITLE[lang],
              exact: true,
            }),
          ).toHaveCount(0);
          const workerCard = page.getByRole("heading", {
            name: WORKER_CARD[lang],
            exact: true,
          });
          await expect(workerCard).toHaveCount(1);
          await expect(
            page.getByRole("button", { name: MARK_FAVORITE[lang] }),
          ).toHaveCount(1);
          await expect(
            page.getByRole("button", {
              name: lang === "en" ? "Block this worker" : "拉黑这位工人",
            }),
          ).toHaveCount(1);

          // 聊天入口恢复「聊天」，指向新 Assignment；历史文案不出现。
          const chatEntry = page.getByRole("link", {
            name: CHAT_ENTRY[lang],
            exact: true,
          });
          await expect(chatEntry).toHaveCount(1);
          await expect(chatEntry).toHaveAttribute(
            "href",
            `/assignments/${assignmentA2Id}/chat`,
          );
          await expect(
            page.getByRole("link", {
              name: HISTORY_ENTRY[lang],
              exact: true,
            }),
          ).toHaveCount(0);

          // 截图聚焦工人卡片；聊天入口不要求入镜——它在 PageHeader 的
          // actions 里（页顶），工人卡片在页面下方，聚焦卡片后入口必然在
          // 视口外（iPhone 15 上实测 ratio 0）。入口的存在与指向由上面的
          // count + href 断言覆盖（上面的入镜断言只留给状态 1：精简说明
          // 卡就在页顶附近，与「查看聊天记录」同屏）。
          await takeShot(
            testInfo,
            `nosrd-2687-${device.key}-${lang}-regrabbed.png`,
            page,
            device.viewport,
            { focus: workerCard },
          );
        } finally {
          await context.close();
        }
      }
    }

    // 点「收藏」：标记记在 A2 的 Worker 名下，A1 的 Worker 没有标记
    //（旧口径按第一条未 Abandon 的 Assignment 找时会标错人）。
    const markContext = await browser.newContext({
      viewport: IPHONE_15,
      storageState: requesterState,
    });
    try {
      const page = await markContext.newPage();
      await page.goto(detailPath);
      // 前面的截图循环把 Requester 的语言留在了 zh-CN（/lang 写进
      // users.lang，按用户持久化，新 context 也生效）；这里切回英文，
      // 按英文文案断言收藏按钮与 Favorited 状态。
      await switchLang(page, "en", detailPath);
      const favoriteButton = page.getByRole("button", {
        name: MARK_FAVORITE.en,
      });
      await expect(favoriteButton).toHaveCount(1);
      await favoriteButton.click();
      await expect(
        page.getByText("Favorited", { exact: true }),
      ).toBeVisible();
      expect(
        await repo.getRequesterMark(REQUESTER_ID, NEXT_WORKER_ID),
      ).toBe("favorite");
      expect(
        await repo.getRequesterMark(REQUESTER_ID, NO_SHOW_WORKER_ID),
      ).toBeUndefined();
    } finally {
      await markContext.close();
    }
  });
});
