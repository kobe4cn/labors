// 企业管理员付款 / 退款通知场景 e2e（#3430，#3346 拆出；后端 #3428、
// #3429 已合并）：企业普通成员（Member）经办的单付款失败、退款后，该
// 企业的 Org Admin（不是发单人）从顶栏铃铛进通知页，看到恰好一条对应
// 通知，点开进入该工单详情。收件人口径 paymentRecipientsFor（#3428）：
// 经办 Member + 全部管理员各一条；退款 jobRefunded 同口径（#3429）。
//
// 结构照 refund-notification.spec（noticeButton 按完整文案命中、
// advanceRefundsWithInbox 只落本单通知）；企业照 top-up-permission-
// scenario 自建（seed 的 Demo Organization 只有 admin，没有普通成员）。
// 标题整套 e2e 唯一（带 3430）：通知文案里带标题，按完整文案计数才只
// 命中本单。member 不登录，两人各收到一条用查库断言（写法同 main-flow
// 的 notifications 查询）。另建一名不经办的普通成员（OTHER），断言
// 收不到（收件人不是全员）。号段 +6421000430x（取自票号）本文件独占。
import { expect, test, type Page } from "@playwright/test";

import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { assertCents } from "../app/core/money";
import type { User } from "../app/core/ports";
import {
  advanceRefundsWithInbox,
  marketplaceWithInbox,
  pool,
  repo,
} from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { login, loginSoon } from "./support/login";

const ADMIN_PHONE = "+64210004301";
const MEMBER_PHONE = "+64210004302";
const OTHER_PHONE = "+64210004303";

const FAILED_TITLE = "E2E 3430 org payment failed job";
const REFUND_TITLE = "E2E 3430 org refund job";

// 完整通知文案（app/i18n/en/notifications.ts 的 jobPaymentFailed /
// jobRefunded，标题由通知页填进模板）。en 文案含双引号、撇号与长破折号，
// 模板字符串拼。
const failedNoticeText = `Payment for job "${FAILED_TITLE}" failed. This job can't continue — publish a new job to try again.`;
const refundNoticeText = `Refund for job "${REFUND_TITLE}" has been issued to your original payment method and usually arrives within a few minutes to a few business days.`;

let admin: User;
let member: User;
let other: User;
let orgId: string;

test.beforeAll(async () => {
  // 建号查重再插（写法同 top-up-permission-scenario）。beforeAll 要幂等：
  // 用例失败后 playwright 会重启 worker、hook 重跑（NZBN 有唯一约束，
  // 直接再插会 OrganizationNzbnTakenError），先按 NZBN 查、查到就复用。
  if ((await repo.getUserByPhone(ADMIN_PHONE)) === undefined) {
    await repo.createUser({
      phone: ADMIN_PHONE,
      role: "requester",
      displayName: "E2E 3430 Org Admin",
    });
  }
  if ((await repo.getUserByPhone(MEMBER_PHONE)) === undefined) {
    await repo.createUser({
      phone: MEMBER_PHONE,
      role: "requester",
      displayName: "E2E 3430 Org Member",
    });
  }
  if ((await repo.getUserByPhone(OTHER_PHONE)) === undefined) {
    await repo.createUser({
      phone: OTHER_PHONE,
      role: "requester",
      displayName: "E2E 3430 Org Other Member",
    });
  }
  admin = (await repo.getUserByPhone(ADMIN_PHONE))!;
  other = (await repo.getUserByPhone(OTHER_PHONE))!;
  member = (await repo.getUserByPhone(MEMBER_PHONE))!;
  const NZBN = "9429039993430";
  const existing = await pool.query<{ id: string }>(
    "select id from organizations where nzbn = $1",
    [NZBN],
  );
  orgId =
    existing.rows[0]?.id ??
    (
      await repo.createOrganizationWithAdmin(
        {
          name: "E2E 3430 Org Ltd",
          nzbn: NZBN,
          createdAt: new Date(),
        },
        admin.id,
      )
    ).id;
  for (const u of [member, other]) {
    if ((await repo.getOrganizationMember(orgId, u.id)) === undefined) {
      await repo.addOrganizationMember({ orgId, userId: u.id, role: "member" });
    }
  }
});

/** user_id + kind + jobId 的站内通知恰好 expected 条（#3430 验收第 3 条）。 */
async function expectSingleNotice(
  userId: string,
  kind: string,
  jobId: string,
  expected = 1,
): Promise<void> {
  const { rows } = await pool.query<{ n: number }>(
    `select count(*)::int as n from notifications
       where user_id = $1 and kind = $2 and params->>'jobId' = $3`,
    [userId, kind, jobId],
  );
  expect(rows[0]?.n, `${kind} notice for user ${userId}`).toBe(expected);
}

/** Org Admin 登录，点顶栏铃铛进通知页（名字带未读数，用前缀正则定位）。 */
async function openNotificationsViaBell(page: Page) {
  await login(page, ADMIN_PHONE, "/");
  const bell = page.getByRole("link", { name: /^Notifications/ });
  await expect(bell).toHaveCount(1);
  await bell.click();
  await expect(page).toHaveURL(/\/requester\/notifications$/);
  await expect(
    page.getByRole("heading", { name: "Notifications" }),
  ).toBeVisible();
}

test("企业成员的单付款失败：Org Admin 从铃铛进通知页看到恰好一条「付款失败」，点开进工单详情；member 与 admin 各一条（#3430）", async ({
  page,
}) => {
  // 企业成员名下的 pendingPayment 单（saveJobAwaitingPayment 固定落
  // pendingPayment，写法照 main-flow 的 saveAwaiting 造单部分），
  // publishedBy 必须是 member：不写时收件人只有 admin，member 收不到。
  const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
  if (!preset) {
    throw new Error("PRESET_CATEGORIES 里没有 general-repair");
  }
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const job = await repo.saveJobAwaitingPayment(
    {
      requesterId: orgId,
      title: FAILED_TITLE,
      description: { text: "Payment failed scenario.", lang: "en" },
      price: assertCents(12_000),
      timeWindow: {
        start,
        end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
      },
      status: "open",
      publishedAt: new Date(),
      category: snapshotOf(preset),
      publishedBy: member.id,
    },
    { price: assertCents(12_000), fee: assertCents(600) },
  );

  // 付款失败：intent 与 reason 都不传（传 requires_action 那类 reason
  // 的话 admin 收到的是 paymentVerificationRequired，不是本票的
  // jobPaymentFailed）。
  await marketplaceWithInbox().commands.failJobPayment(job.id);

  // 两人各恰好一条（先查库，点开前收件已落地）。
  await expectSingleNotice(member.id, "jobPaymentFailed", job.id);
  await expectSingleNotice(admin.id, "jobPaymentFailed", job.id);
  await expectSingleNotice(other.id, "jobPaymentFailed", job.id, 0);

  // Admin：铃铛 → 通知页，恰好一条完整「付款失败」文案，点开进详情。
  await openNotificationsViaBell(page);
  const notice = page.getByRole("button", { name: failedNoticeText });
  await expect(notice).toHaveCount(1);
  await expect(notice).not.toContainText("$");
  await notice.click();
  await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
  // h1 里标题和状态签连在一起（PageHeader），accessible name 不止标题
  // 本身，不能 exact（写法同 refund-notification 的详情页断言）。
  const heading = page.getByRole("heading", { name: FAILED_TITLE });
  await expect(heading).toHaveCount(1);
  await expect(heading).toBeVisible();
});

test("企业成员的单取消退款：Org Admin 的通知页恰好一条「已退款」（文案无金额），点开进工单详情；member 与 admin 各一条（#3430）", async ({
  page,
}) => {
  // 企业成员经办：org 名义发（publishE2eJob 不写 publishedBy），补写
  // 后取消（cancelE2eJob 第一个参数必须是 org.id），推进一轮退款派发
  // （advanceRefundsWithInbox：notifier 照生产接线，只落本单通知）。
  const published = await publishE2eJob(orgId, REFUND_TITLE);
  const job = await repo.updateJob({
    ...published,
    publishedBy: member.id,
  });
  await cancelE2eJob(orgId, job.id);
  await advanceRefundsWithInbox(job.id);

  await expectSingleNotice(member.id, "jobRefunded", job.id);
  await expectSingleNotice(admin.id, "jobRefunded", job.id);
  await expectSingleNotice(other.id, "jobRefunded", job.id, 0);

  // Admin 第二次登录：发码 60 秒限频，撞上就等出窗口重试（loginSoon）。
  await loginSoon(page, ADMIN_PHONE, "/");
  const bell = page.getByRole("link", { name: /^Notifications/ });
  await expect(bell).toHaveCount(1);
  await bell.click();
  await expect(page).toHaveURL(/\/requester\/notifications$/);
  await expect(
    page.getByRole("heading", { name: "Notifications" }),
  ).toBeVisible();

  const notice = page.getByRole("button", { name: refundNoticeText });
  // 否定断言（不含金额）之前先断言目标存在且唯一（#1101）。
  await expect(notice).toHaveCount(1);
  await expect(notice).not.toContainText("$");
  await notice.click();
  await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
  // 同上：h1 里带状态签，不能 exact。
  const heading = page.getByRole("heading", { name: REFUND_TITLE });
  await expect(heading).toHaveCount(1);
  await expect(heading).toBeVisible();
});
