// Marketplace 多个业务模块共用的内部辅助：完成 Acceptance、解析 Requester 侧通知收件人（#466 从 marketplace.ts 拆出）。

import type { Lang } from "../../i18n";
import { DEFAULT_NO_SHOW_GRACE_MINUTES, noShowGraceMinutesOf } from "../no-show";
import { workerPayableOnAcceptance } from "../payable";
import type {
  Assignment,
  AssignmentPrecondition,
  AssignmentStatus,
  Job,
  Notifier,
  Repository,
} from "../ports";
import { smsFailureLabel } from "../sms-failure-label";
import { hasPendingVariation } from "../variation";
import { warrantyEndsAt } from "../warranty";
import type { MarketplaceContext } from "./context";

/**
 * 该 Job 的 No-show 宽限分钟数（#2547、#2658，#2816 合成共用一份）：读
 * Category 当前值（#2533 D2：不读 Job 快照——snapshotOf 不带
 * noShowGraceMinutes），与 noShowRule 的单条口径一致；没有 categoryId
 * 或查不到时按 DEFAULT_NO_SHOW_GRACE_MINUTES 兜底。截止后拒签、重新
 * 放出与 Worker 页迟到提示都经这里取值。
 */
export async function noShowGraceFor(repo: Repository, job: Job): Promise<number> {
  const categoryId = job.category?.categoryId;
  if (categoryId === undefined) {
    return DEFAULT_NO_SHOW_GRACE_MINUTES;
  }
  const category = await repo.getCategory(categoryId);
  return category === undefined
    ? DEFAULT_NO_SHOW_GRACE_MINUTES
    : noShowGraceMinutesOf(category);
}

/**
 * 条件更新的前置条件（#18）：期望状态 + 读到的快照里 rejections /
 * variations 的条数与「最后一条 Variation 是否 pending」。variations
 * 的两个条件挡住「同一快照上两次提出互相覆盖」和「读快照后才出现
 * 待批准项」的并发窗口；disputed（快照里 disputedAt 是否已设）挡住
 * Dispute → Rework 回到 rejected 后旧快照的写入（#659 review：ABA），
 * 见 ports.ts 的 AssignmentPrecondition。
 */
export function preconditionOf(
  status: AssignmentStatus,
  snapshot: Assignment,
): AssignmentPrecondition {
  return {
    status,
    rejections: snapshot.rejections.length,
    variations: snapshot.variations.length,
    variationPending: hasPendingVariation(snapshot),
    disputed: snapshot.disputedAt !== undefined,
  };
}

/**
 * 一张 Job 的当前 Assignment（#2602）：`abandonedAt === undefined` 的
 * 行里取最后一条。#2598 放宽唯一索引后，一张 Job 可能同时有 No-show
 * 行和新 Grab 行（两条都没写 abandonedAt）；listAssignments 按 seq
 * 排序返回，最后一条是最新一次成交。取消、页面找「当前 Assignment」
 * 都用这个口径，不要再另写 .find。
 */
export function currentAssignmentForJob(
  assignments: readonly Assignment[],
  jobId: string,
): Assignment | undefined {
  let current: Assignment | undefined;
  for (const candidate of assignments) {
    if (candidate.jobId === jobId && candidate.abandonedAt === undefined) {
      current = candidate;
    }
  }
  return current;
}

/**
 * 存储里实际锁到的 Assignment 是否仍满足前置条件（#785）：与上面的
 * preconditionOf 一组——一个按快照造条件，一个按锁内的现状核对。
 * PostgreSQL 适配器在条件 UPDATE 里比同一条件（updateAssignmentWhere），
 * 锁行后改在 JS 里比就用这个函数，两处口径只有一份。
 */
export function matchesAssignmentPrecondition(
  stored: {
    status: AssignmentStatus;
    rejections: { length: number };
    variations: { status?: string }[];
    disputedAt?: Date | null;
  },
  expected: AssignmentPrecondition,
): boolean {
  const lastVariation = stored.variations.at(-1);
  return (
    stored.status === expected.status &&
    stored.rejections.length === expected.rejections &&
    stored.variations.length === expected.variations &&
    (lastVariation?.status === "pending") === expected.variationPending &&
    (stored.disputedAt !== null && stored.disputedAt !== undefined) ===
      expected.disputed
  );
}

/**
 * 手动与自动 Acceptance 共用的完成逻辑：状态转移、SECURED→PAYABLE
 * 记账、给 Worker 发 jobAccepted 事件（auto 区分手动 / 自动推进）。
 * 转移失败（并发下别人先验收完）返回 undefined，由调用方决定抛错
 * （手动）还是跳过（自动，见 advanceToNow）。「状态改为 accepted +
 * 记 Acceptance 账」由 Repository 的 transitionAssignmentWithEntries
 * 在同一事务里完成：账本写入失败时状态一起回滚，重试从原状态重做，
 * 不会留下「已验收但没记账」。通知在事务提交之后发，失败只记日志。
 *
 * acceptedBy 是动手验收的操作成员（#3796，手动验收才传；72h 自动验收
 * 没有操作成员，autoAcceptDue 不传），与状态转移、记账写在同一次
 * transitionAssignmentWithEntries 里。
 */
export async function completeAcceptance(
  ctx: MarketplaceContext,
  current: Assignment,
  now: Date,
  auto: boolean,
  acceptedBy?: string,
): Promise<Assignment | undefined> {
  const { repo, notifier } = ctx;
  // 先读 Job 算金额（纯读，无副作用）：Job 价格发布后没有修改路径
  // （updateJob 无调用方），事务外读是安全的。
  const job = await repo.getJob(current.jobId);
  if (job === undefined) {
    throw new Error(`job ${current.jobId} not found`);
  }
  // Secured Amount 全额转入 Worker 应付，不扣 Retention（ADR 0004）；
  // 不调 payments.payout：转账由 Operator 触发 runPayout 汇总完成。
  const next = await repo.transitionAssignmentWithEntries(
    // 验收方式落库（#3318）：手动 / 自动推进共用此处，边界期不再靠
    // 72h 窗口推断。
    {
      ...current,
      status: "accepted",
      acceptedAt: now,
      acceptanceMethod: auto ? "auto" : "manual",
      // 动手验收的操作成员（#3796）：没传时（自动验收）不写键，旧数据的
      // 读回不带 acceptedBy，读路径不用区分「没有」和「存了空」。
      ...(acceptedBy === undefined ? {} : { acceptedBy }),
    },
    preconditionOf("evidenceSubmitted", current),
    [
      {
        at: now,
        from: `SECURED:${current.jobId}`,
        to: `PAYABLE:${current.workerId}`,
        amount: workerPayableOnAcceptance(job.price, current.variations),
        jobId: current.jobId,
        memo: "Acceptance",
      },
    ],
  );
  if (next === undefined) {
    return undefined;
  }
  // 通知写入失败不影响 Acceptance 结果（决定见 #468 的评论）：只记
  // 一条日志，不让自动推进中断。日志只写 kind 与 id，不打错误文本。
  try {
    await notifier.publish(current.workerId, {
      kind: "jobAccepted",
      jobId: current.jobId,
      assignmentId: current.id,
      auto,
    });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    console.error(`notification jobAccepted ${current.id}: ${errorName}`);
  }
  // 自动验收（R5-02）再给发单方一侧发「已自动验收」通知；手动验收不发
  // ——发单方自己刚操作完，再发一条自动验收反而误导。
  if (auto) {
    await publishAutoAcceptedToRequester(ctx, current, now, job);
  }
  return next;
}

/**
 * 自动验收后给发单方一侧发 jobAutoAcceptedRequester（R5-02）：收件人由
 * recipientsFor 现查（口径同 publishDisputeToEach 的 requesterSide），
 * 查库抛错只记一条日志、不往外抛——autoAcceptDue 在 advanceToNow 的
 * 推进里跑，落库后再抛会中断整轮推进，而这条已经 accepted，下一轮不会
 * 重发。每个收件人单独 try/catch（#536，决定见 #468 的评论），publish
 * 失败只记一条日志，一个失败不挡后面的收件人，也不影响 Acceptance
 * 结果。质保到期日用验收时刻算（warrantyEndsAt 纯函数，与发单方 Job
 * 详情页同口径），没有 Category 快照或 warrantyDays <= 0 时为 null，
 * 展示层换不带日期的文案。
 */
async function publishAutoAcceptedToRequester(
  ctx: MarketplaceContext,
  assignment: Pick<Assignment, "id" | "jobId" | "requesterId">,
  acceptedAt: Date,
  job: Pick<Job, "category">,
): Promise<void> {
  const warrantyEndsOn = warrantyEndsAt(
    acceptedAt,
    job.category?.warrantyDays,
  );
  let recipients: ReadonlyArray<string>;
  try {
    recipients = await recipientsFor(ctx, assignment.requesterId, assignment.jobId);
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    console.error(
      `notification jobAutoAcceptedRequester ${assignment.id}: ${errorName}`,
    );
    return;
  }
  for (const userId of recipients) {
    try {
      await ctx.notifier.publish(userId, {
        kind: "jobAutoAcceptedRequester",
        jobId: assignment.jobId,
        assignmentId: assignment.id,
        warrantyEndsOn,
      });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(
        `notification jobAutoAcceptedRequester ${assignment.id}: ${errorName}`,
      );
    }
  }
}

/**
 * Requester 侧通知的收件人（#187，ADR 0007）：个人 Requester 只发本人；
 * Organization 名下 Job 发给发布 Member（publishedBy），发布人已不是
 * 当前 Member（每次发送实时查成员关系，不缓存）或没记录发布人时，
 * 改发全部管理员——提醒和通知不因发布人离开而丢，被移除的人也不再
 * 收到 Organization 的 Job 信息。是否 Organization 只看 getOrganization，
 * 不看 publishedBy 有没有值：没记发布人的 Organization Job 也发管理员。
 */
export async function recipientsFor(
  ctx: {
    repo: Pick<
      Repository,
      | "getOrganization"
      | "getJob"
      | "getOrganizationMember"
      | "listOrganizationMembers"
    >;
  },
  requesterId: string,
  jobId: string,
): Promise<string[]> {
  const { repo } = ctx;
  const org = await repo.getOrganization(requesterId);
  if (org === undefined) {
    return [requesterId];
  }
  const job = await repo.getJob(jobId);
  if (job?.publishedBy !== undefined) {
    const publisher = await repo.getOrganizationMember(
      org.id,
      job.publishedBy,
    );
    if (publisher !== undefined) {
      return [job.publishedBy];
    }
  }
  return adminUserIds(repo, org.id);
}

/** 某个 Organization 里管理员的 userId（去重，按加入顺序）。 */
async function adminUserIds(
  repo: Pick<Repository, "listOrganizationMembers">,
  orgId: string,
): Promise<string[]> {
  const members = await repo.listOrganizationMembers(orgId);
  return [
    ...new Set(
      members.filter((member) => member.role === "admin").map((m) => m.userId),
    ),
  ];
}

/**
 * Organization 全部管理员的 userId（#524，ADR 0010）：离线扣卡被发卡行
 * 要求验证时要通知管理员回来处理。requesterId 不是 Organization（个人
 * Requester，或组织已不存在）时返回空数组。成员一次查出再过滤，查库
 * 次数固定；成员关系每次实时查、不缓存（口径同 recipientsFor）。
 */
export async function adminsOf(
  ctx: { repo: Pick<Repository, "getOrganization" | "listOrganizationMembers"> },
  requesterId: string,
): Promise<string[]> {
  const org = await ctx.repo.getOrganization(requesterId);
  if (org === undefined) {
    return [];
  }
  return adminUserIds(ctx.repo, org.id);
}

/**
 * 付款 / 退款类通知（jobPaymentSucceeded、jobPaymentFailed 等，含以后
 * 新增的付款 / 退款类 kind，如 #3340、#3339）的收件人（#3428）：个人
 * Requester 只发本人；Organization 名下 Job 发给发布 Member + 该组织
 * 全部管理员——钱是组织的，管理员和经办人一样要知道付款结果。去重
 * （Set 保序：先发布人、后管理员，管理员按加入顺序），发布人本人是
 * 管理员时只发一条，发布人已被移除时 recipientsFor 本身就返回全部
 * 管理员、不重复。成员关系每次实时查、不缓存（口径同 recipientsFor）。
 * 聊天、Dispute、验收等通知不用它，仍走 recipientsFor；No-show 自动
 * 取消通知 jobNoShowAutoCancelled 也走它（#3493：取消意味着退款）；
 * requires_action 分支也不走它（管理员收 paymentVerificationRequired、
 * 经办 Member 收 jobPaymentFailed，见 failJobPayment）。
 */
export async function paymentRecipientsFor(
  ctx: {
    repo: Pick<
      Repository,
      | "getOrganization"
      | "getJob"
      | "getOrganizationMember"
      | "listOrganizationMembers"
    >;
  },
  requesterId: string,
  jobId: string,
): Promise<string[]> {
  const recipients = await recipientsFor(ctx, requesterId, jobId);
  const admins = await adminsOf(ctx, requesterId);
  return [...new Set([...recipients, ...admins])];
}

/**
 * Requester 侧短信的共用发送骨架（剩 12 小时验收提醒、过期前加价提醒共用）：
 * 按 recipientsFor 解析收件人，逐个发送，返回是否至少一条送达。
 * 收件人用户或手机号不存在：跳过这个收件人，不改发（#187 决定：与个人
 * Requester 行为一致）、不抛错（不中断其他规则）。每个收件人单独
 * try/catch，一个失败不挡其他收件人。
 * 日志只写调用方给的 label（job / assignment id）与错误名、AWS Reason
 * 枚举（smsFailureLabel），不写手机号（隐私红线）；不打印 error.message：
 * 短信服务商的错误文本常带收件号码。
 * message 是按收件人语言取正文的函数（G3 JOB-050，写法同
 * sms-notifier 的 `user.lang ?? "en"`）：Organization 的多个收件人各按
 * 自己的 lang 收到；调用方保证正文不带手机号等个人数据。
 */
export async function sendSmsToRequesterSide(
  ctx: MarketplaceContext,
  requesterId: string,
  jobId: string,
  message: (lang: Lang) => string,
  failureLogLabel: string,
): Promise<boolean> {
  const { repo, sms } = ctx;
  const recipients = await recipientsFor(ctx, requesterId, jobId);
  let sentAny = false;
  for (const userId of recipients) {
    const requester = await repo.getUser(userId);
    if (requester === undefined || requester.phone === "") {
      continue;
    }
    try {
      await sms.sendSms(requester.phone, message(requester.lang ?? "en"));
    } catch (error) {
      console.error(`${failureLogLabel}: ${smsFailureLabel(error)}`);
      continue;
    }
    sentAny = true;
  }
  return sentAny;
}

/**
 * Dispute 站内通知的共用发送骨架（#1781，raiseDispute / autoDisputeDue /
 * 第二次打回 / escalate / confirmVerdict 五处共用）：事件只有
 * disputeOpened 与 disputeResolved 两种，都带 jobId 与 assignmentId，
 * 不带裁决金额和裁决种类（#27 的红线）。每个收件人单独 try/catch，
 * publish 失败只记一条日志（kind、id 与错误名），一个失败不挡后面的
 * 收件人（#536，决定见 #468 的评论）；调用方保证先落库再通知，通知失败
 * 不影响命令结果。
 *
 * Requester 一侧的收件人由 requesterSide 现查（recipientsFor 要读库）：
 * 查库抛错同样只记一条日志、不往外抛——autoDisputeDue 在 advanceToNow
 * 的锁里跑，落库后再抛会中断整轮推进，而这条已是 disputed，下一轮不会
 * 再发；confirmVerdict 已动账，抛错会让财务看到失败。others（Worker）
 * 不依赖这次查库，查库失败也照发。
 */
export async function publishDisputeToEach(
  notifier: Notifier,
  kind: "disputeOpened" | "disputeResolved",
  assignment: Pick<Assignment, "id" | "jobId">,
  requesterSide: () => Promise<ReadonlyArray<string>>,
  others: ReadonlyArray<string> = [],
): Promise<void> {
  let requesterRecipients: ReadonlyArray<string> = [];
  try {
    requesterRecipients = await requesterSide();
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    console.error(`notification ${kind} ${assignment.id}: ${errorName}`);
  }
  for (const userId of [...requesterRecipients, ...others]) {
    try {
      await notifier.publish(userId, {
        kind,
        jobId: assignment.jobId,
        assignmentId: assignment.id,
      });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(`notification ${kind} ${assignment.id}: ${errorName}`);
    }
  }
}
