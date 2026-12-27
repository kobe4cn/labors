// 72 小时自动验收通知场景 e2e（R5-02，#3022，场景验收）：照 #3022 的 AC
// 从入口走到结果——Worker 抢单、Check-in、提交完工凭证，Requester 不处理，
// 把凭证提交时刻回拨到 73 小时前（窗口 72 小时，isAcceptanceDue 用 >=），
// 推进一轮（advanceAutoAccept：notifier 照生产接线，jobAccepted 与
// jobAutoAcceptedRequester 站内通知真实写进同一个库），发单方进
// /requester/notifications，恰好一条「工单「<标题>」已自动验收，质保至
// <日期>。」，点开直达 Job 详情、状态徽章「已验收」；切 en 后同一条是英文
// 文案（日期按 en 格式）、详情「Accepted」。最后 iPhone 15（393×852）与
// Pixel 8（412×915）两机型下截图通知列表（写法同 no-show-auto-cancel；
// 语言取 zh，与 no-show / refund-notification 同口径——AC 以中文文案为准）。
//
// 文件名以 requester- 开头、排在 main-flow 之后（同 requester-split-verdict）：
// 自动验收会给没绑银行账户的 worker-3022 记一笔 PAYABLE，排在前面会改坏
// main-flow #374「Payables waiting on a bank account」写死的行数。
//
// 入口说明：AC3 写「发单方从底部导航进入通知页」，但 Requester 外壳的底栏
// 标签栏只有工单 / 发布 / 名单 / Organization 四项（app/ui/role-navs.ts 的
// mobileNav，#1051 起通知页就不在底栏里），通知入口是顶栏铃铛（#837），
// 手机宽度下也一样——照 #2899 的前例从顶栏铃铛进入。
//
// 用专用 Requester / Worker 账号（照 no-show-auto-cancel）：requester-1 的
// 收件箱整套 e2e 共享、每页 20 条，还是演示 Organization 管理员；专用账号
// 从空状态起，「恰好一条」就是列表全部。造数一步用 marketplace()（FakeNotifier
// 不落库）：Grab / Check-in / 提交凭证的站内通知不在本票断言范围，专用收件
// 箱只留自动验收这一条。自动验收推进只处理本 Job（候选过滤到 a.jobId），
// 不动别的 spec 留下的到期单。日期期望不硬编码：推进后从库里读 acceptedAt，
// 用 warrantyEndsAt（与实现同一个函数）算质保到期日、formatDayKey 格式化。
// 跨文件 helper 照 no-show-auto-cancel 抄过来不 import：导入 .spec.ts 会把
// 那边的用例一起注册。
import { expect, test, type Locator, type Page } from "@playwright/test";

import { ACCEPTANCE_WINDOW_MS } from "../app/core/acceptance";
import { warrantyEndsAt } from "../app/core/warranty";
import { formatDayKey } from "../app/i18n/datetime";
import { advanceAutoAccept, pool, repo } from "./support/db";
import { grabAndCheckIn, publishE2eJob, submitEvidence } from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { pngSize } from "./support/job-map";

/**
 * 本票专用账号（号码段 …021/022，grep 过整套 e2e 没被占）：发码有 60 秒 /
 * 号码的限频，每个号整场只登录一次。id 起成可读的。
 */
const ACCOUNTS = {
  requester: { id: "requester-3022", phone: "+64210003022", role: "requester" },
  worker: { id: "worker-3022", phone: "+64210003021", role: "worker" },
} as const;

const REQUESTER_NOTIFICATIONS = "/requester/notifications";

/** 票面指定的两台手机（写法同 no-show-auto-cancel）。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

// 标题整套 e2e 唯一：通知文案里带标题，按完整文案计数才只命中本单。
const JOB_TITLE = "E2E auto-accept notice job";

// 完整通知文案（本票落地的 key notifications.event.jobAutoAcceptedRequester，
// 标题与日期由通知页填进模板）。日期在测试推进、读到落库的 acceptedAt 之后
// 才能算出来，这里先放占位符，用例里拼。
const noticeText = {
  en: (date: string) =>
    `Job "${JOB_TITLE}" was accepted automatically. Warranty ends on ${date}.`,
  "zh-CN": (date: string) => `工单「${JOB_TITLE}」已自动验收，质保至 ${date}。`,
} as const;

/**
 * 通知页顶栏铃铛的 aria-label（zh / en 都配上，写法同
 * no-show-auto-cancel 的 BELL_NAME）：未读数来自布局 loader，可能是旧值，
 * 带数与不带数两头都配。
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
 * （专用全新账号是空状态，没有 ul），之后的访问顺手断言没有计划外的通知。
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
 * （列表 seq 倒序，新条目在最前）；点它标记已读并跳到 targetUrl。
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

test("自动验收通知场景：Worker 提交凭证 → 回拨提交时刻越过 72 小时推进一轮 → 发单方通知列表恰好一条带质保截止日的完整文案，点开直达详情「已验收」，en 显示英文，两机型截图（R5-02）", async ({
  page,
  browser,
}) => {
  // 造数：专用 Requester 发单（publishE2eJob 默认 general-repair，质保
  // 30 天），现建 Worker 抢单 + Check-in + 提交完工凭证（repo 给 Worker
  // 附带 verified 核验记录，过 #2519 的抢单门槛；不弄脏共享的 worker-1，
  // 同 no-show-cancel-scenario）。
  await repo.createUser(ACCOUNTS.requester);
  const grabber = await repo.createUser(ACCOUNTS.worker);
  const job = await publishE2eJob(ACCOUNTS.requester.id, JOB_TITLE);
  const assignment = await grabAndCheckIn(grabber.id, job.id);
  const submitted = await submitEvidence(grabber.id, assignment.id);
  expect(submitted.status).toBe("evidenceSubmitted");
  expect(submitted.evidence?.submittedAt).toBeInstanceOf(Date);

  // 基线：登录落在角色首页（en），点铃铛进通知页——专用全新账号此刻是
  // 空状态，基线 0。推进前先记，自动验收的通知落地后列表只多这一条。
  await login(page, ACCOUNTS.requester.phone, "/");
  await recordBaseline(page, REQUESTER_NOTIFICATIONS);

  // 越过验收窗口：时钟是真实墙钟、system_state 全库共享不能注入未来，只能
  // 回拨 evidence.submittedAt（jsonb 里是 ISO 字符串，见
  // app/db/postgres-repository.ts 的 evidenceFromJson）——取 72 小时窗口
  // 加 1 小时余量，Node 侧算好 ISO 串再传参（写法同 backdateLatestVariation
  // 的 jsonb_set）。行数断言 1：没改到行直接失败。
  const submittedAt = new Date(
    Date.now() - (ACCEPTANCE_WINDOW_MS + 60 * 60 * 1000),
  ).toISOString();
  const rewound = await pool.query(
    `update assignments set evidence = jsonb_set(
       evidence,
       '{submittedAt}',
       to_jsonb($2::text),
       true
     )
     where id = $1`,
    [assignment.id, submittedAt],
  );
  expect(rewound.rowCount).toBe(1);
  // 推进一轮自动验收（notifier 照生产接线）：本单自动变 accepted，工人
  // jobAccepted 与发单方 jobAutoAcceptedRequester 都真实落库。
  await advanceAutoAccept(job.id);
  const accepted = await repo.getAssignment(assignment.id);
  expect(accepted?.status).toBe("accepted");
  const acceptedAt = accepted?.acceptedAt;
  if (acceptedAt === undefined) {
    throw new Error("自动验收后 Assignment 应有 acceptedAt");
  }

  // 期望日期从落库的 acceptedAt 算（与实现同一个函数，验收时刻 = 推进
  // 时刻 ≈ 现在）：general-repair 的质保 30 天（从库里读，不写死）。
  const warrantyDays = (await repo.getJob(job.id))?.category?.warrantyDays;
  expect(warrantyDays).toBe(30);
  const endsOn = warrantyEndsAt(acceptedAt, warrantyDays);
  if (endsOn === null) {
    throw new Error("general-repair 应有 30 天质保，warrantyEndsAt 返回 null");
  }

  // zh-CN：切换语言落到角色首页（离开通知页，下一步点铃铛不是同址点击）
  // ——恰好一条新通知（基线 +1），文案就是完整中文文案（日期 zh 格式）；
  // 点开直达 Job 详情，状态徽章「已验收」。
  await switchLang(page, "zh-CN", "/");
  await expectNotice(
    page,
    REQUESTER_NOTIFICATIONS,
    noticeText["zh-CN"](formatDayKey(endsOn!, "zh-CN")),
    `/requester/jobs/${job.id}`,
  );
  await expect(statusBadge(page, "已验收")).toBeVisible();

  // en：同一条通知（不再新增），切 en 直接落到通知页，按英文完整文案
  // （日期 en 格式）断言后点开，徽章 Accepted。
  await switchLang(page, "en", REQUESTER_NOTIFICATIONS);
  await expect(page.getByRole("listitem")).toHaveCount(1);
  const enNotice = page.getByRole("button", {
    name: noticeText.en(formatDayKey(endsOn!, "en")),
  });
  await expect(enNotice).toHaveCount(1);
  await enNotice.click();
  await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
  await expect(statusBadge(page, "Accepted")).toBeVisible();

  // 两机型截图（写法同 no-show-auto-cancel）：切 zh 落到通知页，每台机型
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
        name: noticeText["zh-CN"](formatDayKey(endsOn!, "zh-CN")),
      });
      await expect(notice).toHaveCount(1);
      await expect(notice).toBeInViewport();
      const file = `test-results/auto-accept-3022-${device.key}.png`;
      await shotPage.screenshot({ path: file });
      const size = await pngSize(file);
      expect(size.width).toBe(Math.round(device.viewport.width * device.dpr));
      expect(size.height).toBe(Math.round(device.viewport.height * device.dpr));
    } finally {
      await context.close();
    }
  }
});
