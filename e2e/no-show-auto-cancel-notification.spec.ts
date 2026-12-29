// No-show 自动取消通知场景 e2e（#2899，#2828 拆 3/3，场景验收）：照 #2828
// 的 Scenario 从入口走到结果——现建 Worker 抢单后未到场被判 No-show，
// Requester 不处理，越过自动取消时刻（noShowAutoCancelAt = min(判定 + 2h,
// Time Window 结束)）后规则跑一轮（advanceNoShowAutoCancel：notifier 照
// 生产接线，jobNoShowAutoCancelled 站内通知真实写进同一个库），Requester
// 点顶栏铃铛进 /requester/notifications，恰好一条完整「工人未到场…已自动
// 取消…」通知，点开直达 Job 详情、状态徽章「已取消」；切 en 后同一条是
// 英文文案、详情「Cancelled」。最后 iPhone 15（393×852）与 Pixel 8
//（412×915）两机型下截图通知列表（写法同 warranty-notifications 的循环；
// 语言取 zh，与 refund-notification 同口径——AC 以中文文案为准）。
//
// 用专用 Requester / Worker 账号（照 warranty-notifications）：requester-1
// 的收件箱整套 e2e 共享、每页 20 条，还是演示 Organization 管理员；专用
// 账号从空状态起，「恰好一条」就是列表全部。判定一步用 FakeNotifier（写
// 法同 no-show-cancel-scenario）：判定的 assignmentNoShow 通知不在本票
// 范围，专用收件箱只留自动取消这一条。自动取消推进只处理本 Job（候选
// 过滤到 job.id），不动别的 spec 留下的到期 No-show 单。铃铛 zh 下也有（aria-label 两种语言
// 都配上）；跨文件 helper 照 warranty-notifications 抄过来不 import：
// 导入 .spec.ts 会把那边的用例一起注册。
import { expect, test, type Locator, type Page } from "@playwright/test";

import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";
import { advanceNoShowAutoCancel, pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { pngSize } from "./support/job-map";

/**
 * 本票专用账号（号码段 …898/899，grep 过整套 e2e 没被占）：发码有 60 秒 /
 * 号码的限频，每个号整场只登录一次。id 起成可读的。
 */
const ACCOUNTS = {
  requester: { id: "requester-2899", phone: "+64210002899", role: "requester" },
  worker: { id: "worker-2899", phone: "+64210002898", role: "worker" },
} as const;

const REQUESTER_NOTIFICATIONS = "/requester/notifications";

/** 票面指定的两台手机（写法同 warranty-notifications）。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

// 标题整套 e2e 唯一：通知文案里带标题，按完整文案计数才只命中本单。
const JOB_TITLE = "E2E no-show auto-cancel notice job";

// 完整通知文案（#2897 落地的 key notifications.event.jobNoShowAutoCancelled，
// 标题由通知页填进模板；#3312 改了末句——自动取消与退款是两条通知，
// 文案明说退款到账后会再通知）。en 文案含撇号和双引号，模板字符串拼。
const noticeText = {
  en: `The worker didn't show up, so job "${JOB_TITLE}" has been cancelled automatically. We'll notify you again once the full refund has been sent.`,
  "zh-CN": `工人未到场，工单「${JOB_TITLE}」已自动取消，全额退款到账后会再通知你。`,
} as const;

/**
 * 通知页顶栏铃铛的 aria-label（zh / en 都配上，写法同
 * warranty-notifications 的 BELL_NAME）：未读数来自布局 loader，可能是旧
 * 值，带数与不带数两头都配。
 */
const BELL_NAME = /^(Notifications( \(\d+ unread\))?|通知(（\d+ 条未读）)?)$/;
/** 通知列表为空时的空状态标题（基线落在专用全新账号上，首次访问是 en）。 */
const EMPTY_TITLE = "No notifications";

/** 详情页 h1 里的状态徽章文案（写法同 no-show-cancel-scenario）。 */
function statusBadge(page: Page, status: string) {
  return page
    .getByRole("heading", { level: 1 })
    .getByText(status, { exact: true });
}

/** 点顶栏铃铛进通知页（客户端跳转），返回通知条目定位器。 */
async function openNotifications(page: Page, url: string): Promise<Locator> {
  const bell = page.getByRole("link", { name: BELL_NAME });
  await expect(bell).toHaveCount(1);
  await bell.click();
  await expect(page).toHaveURL(url);
  return page.getByRole("listitem");
}

/** 每个账号（page）上次在通知页看到的条数：断言只比基线，不写死绝对条数。 */
const baselines = new Map<Page, number>();

/**
 * 记基线：进通知页数一遍当前条数。第一次访问等「列表或空状态」渲染完再数
 *（专用全新账号是空状态，没有 ul），之后的访问顺手断言没有计划外的通知。
 */
async function recordBaseline(page: Page, url: string): Promise<void> {
  await openNotifications(page, url);
  if (!baselines.has(page)) {
    await expect(
      page.getByRole("list").or(page.getByText(EMPTY_TITLE, { exact: true })),
    ).toBeVisible();
    baselines.set(page, await page.getByRole("listitem").count());
  } else {
    await expect(page.getByRole("listitem")).toHaveCount(baselines.get(page)!);
  }
}

/**
 * 断言恰好收到一条新通知：列表比基线恰好多 1，最新一条的文案就是 text
 *（列表 seq 倒序，新条目在最前）；点它标记已读并跳到 targetUrl。
 */
async function expectNotice(
  page: Page,
  url: string,
  text: string,
  targetUrl: string,
): Promise<void> {
  const items = await openNotifications(page, url);
  const expected = (baselines.get(page) ?? 0) + 1;
  await expect(items).toHaveCount(expected);
  baselines.set(page, expected);
  const newest = items.first();
  const button = newest.getByRole("button", { name: text });
  await expect(button).toHaveCount(1);
  await button.click();
  await expect(page).toHaveURL(targetUrl);
}

test("No-show 自动取消通知场景：Worker 抢单未到场被判 No-show → 越过自动取消时刻推进一轮 → Requester 通知列表恰好一条完整文案，点开直达详情「已取消」，en 显示英文，两机型截图（#2899、#2828）", async ({
  page,
  browser,
}) => {
  // 造数：专用 Requester 发单、现建 Worker 抢单（repo 给 Worker 附带
  // verified 核验记录，过 #2519 的抢单门槛；判 No-show 扣 Reliability，
  // 不弄脏共享的 worker-1，同 no-show-cancel-scenario）。
  await repo.createUser(ACCOUNTS.requester);
  const grabber = await repo.createUser(ACCOUNTS.worker);
  const job = await publishE2eJob(ACCOUNTS.requester.id, JOB_TITLE);
  const assignment = await grab(grabber.id, job.id);

  // 判 No-show（生产里在调度进程的 advanceToNow 里跑）：Time Window 开始
  // 挪到 2 小时前、end 留 3 小时——自动取消时限取 min(noShowAt + 2h, end)
  // = noShowAt + 2h，回拨后命中的是前者。判定用 FakeNotifier：判定的站内
  // 通知不在本票断言范围，专用收件箱只留自动取消这一条。
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
    [job.id],
  );
  expect(moved.rowCount).toBe(1);
  await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
  const judged = await repo.getAssignment(assignment.id);
  expect(judged?.status).toBe("withdrawn");
  expect(judged?.noShowAt).toBeInstanceOf(Date);
  expect((await repo.getJob(job.id))?.status).toBe("grabbed");

  // 基线：登录落在角色首页（en），点铃铛进通知页——专用全新账号此刻是
  // 空状态，基线 0。推进前先记，自动取消的通知落地后列表只多这一条。
  await login(page, ACCOUNTS.requester.phone, "/");
  await recordBaseline(page, REQUESTER_NOTIFICATIONS);

  // 越过自动取消时刻：时钟是真实墙钟、system_state 全库共享不能注入未来，
  // 只能回拨 no_show_at——3 小时 > 2 小时处理窗，足够越过 min(noShowAt +
  // 2h, end)（写法同 no-show-appeal 的 closeAppealWindow）。行数断言 1：
  // 没改到行直接失败。
  const rewound = await pool.query(
    "update assignments set no_show_at = now() - interval '3 hours' where id = $1",
    [assignment.id],
  );
  expect(rewound.rowCount).toBe(1);
  // 推进一轮自动取消（notifier 照生产接线）：本单取消，通知真实落库。
  await advanceNoShowAutoCancel(job.id);
  expect((await repo.getJob(job.id))?.status).toBe("cancelled");

  // zh-CN：切换语言落到角色首页（离开通知页，下一步点铃铛不是同址点击）
  // ——恰好一条新通知（基线 +1），文案就是完整中文文案；点开直达 Job
  // 详情，状态徽章「已取消」。
  await switchLang(page, "zh-CN", "/");
  await expectNotice(
    page,
    REQUESTER_NOTIFICATIONS,
    noticeText["zh-CN"],
    `/requester/jobs/${job.id}`,
  );
  await expect(statusBadge(page, "已取消")).toBeVisible();

  // en：同一条通知（不再新增），切 en 直接落到通知页，按英文完整文案断言
  // 后点开，徽章 Cancelled。
  await switchLang(page, "en", REQUESTER_NOTIFICATIONS);
  await expect(page.getByRole("listitem")).toHaveCount(1);
  const enNotice = page.getByRole("button", { name: noticeText.en });
  await expect(enNotice).toHaveCount(1);
  await enNotice.click();
  await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
  await expect(statusBadge(page, "Cancelled")).toBeVisible();

  // 两机型截图（写法同 refund-notification）：切 zh 落到通知页，每台机型
  // 新开带 deviceScaleFactor 的 context（沿用登录态，避开发码限频），先确认
  // 列表在、本单那条唯一，再截视口图并断言物理像素 = 视口 × DPR。语言偏好
  // 写在本票专用账号上，不漏给后面的用例，不用切回 en。
  await switchLang(page, "zh-CN", REQUESTER_NOTIFICATIONS);
  const storageState = await page.context().storageState();
  for (const device of DEVICES) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const shotPage = await context.newPage();
      await shotPage.goto(REQUESTER_NOTIFICATIONS);
      const list = shotPage.getByRole("list");
      await expect(list).toHaveCount(1);
      await expect(list).toBeVisible();
      const notice = shotPage.getByRole("button", {
        name: noticeText["zh-CN"],
      });
      await expect(notice).toHaveCount(1);
      await expect(notice).toBeInViewport();
      const file = `test-results/no-show-auto-cancel-2899-${device.key}.png`;
      await shotPage.screenshot({ path: file });
      const size = await pngSize(file);
      expect(size.width).toBe(Math.round(device.viewport.width * device.dpr));
      expect(size.height).toBe(Math.round(device.viewport.height * device.dpr));
    } finally {
      await context.close();
    }
  }
});
