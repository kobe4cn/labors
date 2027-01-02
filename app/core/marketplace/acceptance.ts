// 验收（手动 Acceptance、打回）命令，以及 72 小时自动验收、剩 12 小时验收提醒两条到期规则（#466 从 marketplace.ts 拆出）。

import {
  ACCEPTANCE_WINDOW_MS,
  isAcceptanceDue,
  isReminderDue,
  nextAfterRejection,
  validateRejection,
} from "../acceptance";
import type { Lang } from "../../i18n";
import { formatDateTime } from "../../i18n/datetime";
import { callOutSettlementEntries } from "../call-out-settlement";
import { netForJob } from "../job-refund";
import type { NewLedgerEntry } from "../ledger";
import { assertCents } from "../money";
import type { Cents } from "../money";
import { opsAlert } from "../ops-alert";
import {
  PAYMENT_FEE_ACCOUNT,
  paymentFeeFor,
  paymentTotal,
} from "../payment-fee";
import type {
  Assignment,
  LocalizedText,
  Notifier,
  PaymentIntentInfo,
  TopUp,
} from "../ports";
import {
  callOutFeeFor,
  hasPendingVariation,
  isVariationExpired,
  latestVariationCountsAsRejected,
  respondToLatestVariation,
  variationCapExceeded,
  variationServiceFee,
} from "../variation";
import { VariationRejectedError } from "../variation-rejected";
import { type MarketplaceContext, putPhoto, type PhotoUpload } from "./context";
import {
  completeAcceptance,
  preconditionOf,
  publishDisputeToEach,
  recipientsFor,
  sendSmsToRequesterSide,
} from "./shared";
import { TopUpAlreadyPendingError } from "./top-up-already-pending";
import { cancelAndVoidTopUp } from "./top-up-void";

/**
 * approveVariation 的结果（#2186，ADR 0018「先记待补付，到账再生效」）：
 * 批准只记一笔 pending 的 Variation Top-up 并建 PaymentIntent，返回
 * topUpPending——Assignment、Variation 与账本都不变，客户端凭
 * clientSecret 在付款页完成补付，到账由 confirmTopUp（#2185）批准
 * Variation 记账。approved 只由 Fake 网关的即时到账包装
 *（withInstantPayment，#693）返回。
 */
export type ApproveVariationResult =
  | { kind: "approved"; assignment: Assignment }
  | { kind: "topUpPending"; topUp: TopUp; clientSecret: string };

/** 验收相关命令（#466）。 */
export interface AcceptanceCommands {
  /**
   * 该 Job 的 Requester 验收：evidenceSubmitted → accepted。
   *
   * actorId 是动手验收的操作成员的 userId（#3796、#3797 拆 2，ACC-021），
   * 记进 Assignment 的 acceptedBy：企业单的 requesterId 是 orgId
   *（ADR 0007），成员要另外记；个人单就是发单人本人。命令层传会话里的
   * user.id——它不是入参里的表单值。不传时不写键（72h 自动验收没有操作
   * 成员；与旧数据的存储读回一致）。
   */
  accept(
    requesterId: string,
    assignmentId: string,
    actorId?: string,
  ): Promise<Assignment>;
  /**
   * 该 Job 的 Requester 打回完工（#102）：evidenceSubmitted → rejected，
   * 第二次打回 → disputed。理由必填、照片至少一张；不碰账本。
   * 照片是 PhotoUpload（#1402）：对象形式带客户端 File.type 的
   * contentType，put 前过白名单；裸字节 / 字符串是旧形式，照旧合法。
   *
   * actorId 是动手打回的操作成员的 userId（#3796、#3797，ACC-021），
   * 记进这条打回记录的 rejectedBy：企业单的 requesterId 是 orgId
   *（ADR 0007），成员要另外记；个人单就是发单人本人。命令层传会话里
   * 的 user.id——它不属于 input，表单夹带的值到不了这里。不传时不写键
   *（与旧数据的存储读回一致）。
   */
  reject(
    requesterId: string,
    assignmentId: string,
    input: { reason: LocalizedText; photos: PhotoUpload[] },
    actorId?: string,
  ): Promise<Assignment>;
  /**
   * 该 Job 的 Requester 批准待批准的 Variation（#400 拆 1/2，#2186 起
   * ADR 0018「先记待补付，到账再生效」）：只记一笔 pending 的
   * Variation Top-up（追加金额与对应的 Service Fee 分开记）并建
   * PaymentIntent，返回 topUpPending——Variation 保持 pending、账本
   * 不变、不发批准通知，也不设单张付款上限（#1038 B1 的决定：任何
   * Member 以 Organization 名义批准也照常放行）。客户端凭 clientSecret
   * 在付款页完成补付，到账由 confirmTopUp 批准 Variation、把追加金额
   * 记入 SECURED:<jobId> 并发批准通知（#2185）；Fake 网关下由
   * withInstantPayment 包装成立即到账，返回 approved。追加的 Service
   * Fee 按发布时快照的同一费率只收比例部分、不收固定部分（#18 的
   * 决定）。追加金额的累计上限在提出时校验（#642：已批准 + 待批准 +
   * 本笔不超过该 Job 的 Job 价格），批准时再校验一次作为防御（#643）。
   * 越权、状态不对、超出累计上限、没有 Category 快照的旧 Job（费率
   * 无从取）都在记 Top-up 之前抛错：不记 Top-up、不建 PaymentIntent、
   * 不记账。同一 Variation 已有 pending 的 Top-up 时沿用那一笔（金额
   * 或 fee 对不上则抛 TopUpAlreadyPendingError，#2041「一次只有
   * 一笔」）。2 小时未回应由 advanceToNow 的 autoRejectVariationDue
   * 视为拒绝（#400 拆 2/2）。
   */
  approveVariation(
    requesterId: string,
    assignmentId: string,
  ): Promise<ApproveVariationResult>;
  /**
   * 该 Job 的 Requester 拒绝待批准的 Variation（#400 拆 1/2）：不扣款、
   * 不记账、不退 Service Fee（Grab 之后一律不退，ADR 0004），没有
   * Category 快照的旧 Job 也可以拒绝。
   */
  rejectVariation(
    requesterId: string,
    assignmentId: string,
  ): Promise<Assignment>;
  /**
   * 该 Assignment 的 Worker 在最后一条 Variation 被拒（含超时视为拒绝）
   * 后免责退出（#402）：Assignment → withdrawn（终态），Job 在同一事务
   * 里 → cancelled（终态，不重新开放，#963），不扣
   * Reliability、不写任何处罚记录、不调 payments、不发通知。Call-out
   * Fee 前提是 Worker 在 Time Window 内带定位 Check-in 过（判定在
   * callOutFeeFor），从 Secured Amount 的账本净额里付（上限 Job 价格），
   * 余额全额退回 Requester——两笔都只记账，网关退款由退款派发规则按
   * 分录原路退回（#863，#1491 起对账含 Top-up 来源）。Service Fee
   * 不退（ADR 0004）。越权（非本人的 Worker、Requester）、状态不是
   * checkedIn、最后一条不是 rejected（pending 且未超时、approved、没有
   * Variation）都在记账之前抛错：不记账、不转移。
   */
  withdrawAfterRejectedVariation(
    workerId: string,
    assignmentId: string,
  ): Promise<Assignment>;
}

/**
 * reject 的前置检查：Assignment 必须存在、仍为 evidenceSubmitted、
 * 且属于该 Requester。reject 读到快照后要上传照片，落地前会再读一次
 * 并重查，所以抽成一个函数供两处共用。
 */
function ensureRejectable(
  assignment: Assignment | undefined,
  assignmentId: string,
  requesterId: string,
): asserts assignment is Assignment {
  if (assignment === undefined) {
    throw new Error(`assignment ${assignmentId} not found`);
  }
  if (
    assignment.status !== "evidenceSubmitted" ||
    assignment.requesterId !== requesterId
  ) {
    throw new Error(
      `assignment ${assignmentId} in status ${assignment.status} cannot be rejected by requester ${requesterId}`,
    );
  }
  // 每个 Assignment 至多一次 Dispute（#547）：进过 Dispute 后被 Rework
  // 退回返工的，再次打回会经 nextAfterRejection 直接进第二次 Dispute，
  // 挡在照片上传之前，不留任何写入
  if (assignment.disputedAt !== undefined) {
    throw new Error(`assignment ${assignmentId} has already been disputed`);
  }
}

/**
 * 批准 / 拒绝 Variation 的前置检查（#400 拆 1/2）：Assignment 必须存在、
 * 属于该 Requester、仍是 checkedIn（审批只在 Check-in 之后、提交完工
 * 之前进行），且最后一条 Variation 是 pending。越权 / 状态不对都在
 * 扣款之前抛错，不会扣款或记账。
 */
function ensureVariationRespondable(
  assignment: Assignment | undefined,
  assignmentId: string,
  requesterId: string,
): asserts assignment is Assignment {
  if (assignment === undefined) {
    throw new Error(`assignment ${assignmentId} not found`);
  }
  if (
    assignment.requesterId !== requesterId ||
    assignment.status !== "checkedIn" ||
    !hasPendingVariation(assignment)
  ) {
    throw new Error(
      `assignment ${assignmentId} in status ${assignment.status} cannot have its variation responded to by requester ${requesterId}`,
    );
  }
}

/**
 * 免责退出的前置检查（#402，写法照 ensureVariationRespondable，但比对
 * 的是 workerId）：Assignment 必须存在、属于该 Worker、仍是 checkedIn，
 * 且最后一条 Variation 已是 rejected 或 expiredUnpaid（到期未付款同
 * 拒绝，VAR-009 #3688）——或仍是 pending 但已超时（含「视为拒绝」的
 * 口径，decided：超时还没被 advanceToNow 推进的也能退）。判定与路由
 * 层同一个 latestVariationCountsAsRejected。越权 / 状态不对都在记账之前抛错，
 * 不会记账或转移。
 */
function ensureWithdrawable(
  assignment: Assignment | undefined,
  assignmentId: string,
  workerId: string,
  now: Date,
): asserts assignment is Assignment {
  if (assignment === undefined) {
    throw new Error(`assignment ${assignmentId} not found`);
  }
  if (
    assignment.workerId !== workerId ||
    assignment.status !== "checkedIn" ||
    !latestVariationCountsAsRejected(assignment, now)
  ) {
    throw new Error(
      `assignment ${assignmentId} in status ${assignment.status} cannot be withdrawn from by worker ${workerId}`,
    );
  }
}

/**
 * 72 小时自动 Acceptance（#99）：advanceToNow 内置规则，在注入的
 * dueRules 之前执行。completeAcceptance 返回 undefined 说明并发下
 * 已被别人验收（手动或另一次推进），跳过而不是抛错中断整个推进。
 */
export async function autoAcceptDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo } = ctx;
  // 窄读（#3541）：isAcceptanceDue 第一行就要求 evidenceSubmitted，
  // 按状态预过滤不会漏行，不再整表读。
  for (const current of await repo.listAssignmentsByStatusOrIds(
    ["evidenceSubmitted"],
    [],
  )) {
    if (!isAcceptanceDue(current, now)) {
      continue;
    }
    await completeAcceptance(ctx, current, now, true);
  }
}

/**
 * 提醒尝试上限：同一次提交内累计这么多个推进轮次一条都没送达就放弃，
 * 之后的推进不再发送（#1533）。不加间隔翻倍，每轮推进最多尝试一次。
 */
export const ACCEPTANCE_REMINDER_MAX_ATTEMPTS = 3;

/**
 * 各语言的固定文案（#16 人的决定，G3 JOB-050）：不带链接、Job 标题、
 * 地址、电话（隐私红线：短信文本会离开平台，泄露面最小），也不带
 * Job id——id 只在站内有意义，收件人按「打开 Worko」从自己的列表找
 * 这一单。时间由调用方用 formatDateTime 换算成收件人语言的奥克兰
 * 本地时间（与页面同一格式函数）。
 */
const ACCEPTANCE_REMINDER_SMS: Record<Lang, (at: string) => string> = {
  en: (at) =>
    `Please accept or reject the completion evidence by ${at}, or it will be accepted automatically. Open Worko to check details.`,
  "zh-CN": (at) =>
    `请在 ${at} 前验收或打回完工凭证，逾期将自动验收。打开 Worko 查看详情。`,
};

/**
 * 剩 12 小时验收提醒（#104）：advanceToNow 内置规则，在 autoDisputeDue
 * 之后、注入的 dueRules 之前执行。给 72 小时窗口只剩 12 小时仍未处理
 * 的 Assignment 的 Requester 发一条短信，每次提交各发一次；收件人按
 * recipientsFor 解析（Organization 名下 Job 发 Member，#187）。
 * 先发短信后记 reminderSentAt：transitionAssignment 返回 undefined
 * 说明并发下已被别人推进（打回、重交等），跳过不抛错。先发后记意味
 * 着短信已发出而条件更新失败（存储故障）时，下次推进会重发——提醒
 * 按「至少一次」送达，可接受。
 * 提醒是尽力送达：某一条 sendSms 抛错（渠道故障、拒收、限流）只跳过
 * 这一条——不记 reminderSentAt，下次推进仍在窗口内就重试；绝不能让
 * 整次 advanceToNow 抛错，否则会卡住其他提醒、注入的 dueRules
 * （Time Window 过期退款等动钱的规则）和推进时间的保存。
 *
 * 尝试次数上限（#1777）：一条都没送达（包括「没有手机号」）也把
 * acceptanceReminderAttempts 加 1，连续达到上限记为「已放弃」——之后的
 * 推进在跳过条件处直接跳过，所以放弃日志自然只打一次；成功时不清零，
 * Rework 重交证据时清零（见 submitCompletionEvidence）。次数与
 * reminderSentAt 一样经 transitionAssignment / updateAssignmentWhere
 * 整行覆盖写回，前置条件（status、rejections、variations、disputed）里
 * 不含这个计数：别的路径若拿着旧快照、在前置条件不变时推进，可能把
 * 次数写回旧值，最坏的后果是多发一轮提醒，可接受，不在这里修。
 */
export async function remindDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo } = ctx;
  // 窄读（#3541）：isReminderDue 第一行就要求 evidenceSubmitted，按
  // 状态预过滤不会漏行，不再整表读。
  for (const current of await repo.listAssignmentsByStatusOrIds(
    ["evidenceSubmitted"],
    [],
  )) {
    const submittedAt = current.evidence?.submittedAt;
    if (
      submittedAt === undefined ||
      !isReminderDue(current, now) ||
      // 已达尝试上限的 Assignment 放弃，不再发送（次数见下方没送达分支）
      (current.acceptanceReminderAttempts ?? 0) >=
        ACCEPTANCE_REMINDER_MAX_ATTEMPTS
    ) {
      continue;
    }
    // 隐私红线（#16）：正文是按收件人语言的固定文案，截止时间是奥克兰
    // 本地时间；不带 Job id、标题、地址、手机号等个人数据
    const dueAt = new Date(submittedAt.getTime() + ACCEPTANCE_WINDOW_MS);
    const sentAny = await sendSmsToRequesterSide(
      ctx,
      current.requesterId,
      current.jobId,
      (lang) => ACCEPTANCE_REMINDER_SMS[lang](formatDateTime(dueAt, lang)),
      `acceptance reminder send failed for job ${current.jobId} (assignment ${current.id})`,
    );
    // 至少一条送达才记 reminderSentAt（#187 决定）：一条都没发出去
    // （收件人都查不到手机号或全部失败）时不记，下次推进仍在窗口内
    // 就重试。
    if (!sentAny) {
      // 一条都没送达也计一次尝试：连续达到上限记为「已放弃」。放弃
      // 日志只在记下上限的这一轮打——之后轮次跳过条件直接跳过这个
      // Assignment，不会重复打。
      const attempts = (current.acceptanceReminderAttempts ?? 0) + 1;
      const updated = await repo.transitionAssignment(
        { ...current, acceptanceReminderAttempts: attempts },
        preconditionOf("evidenceSubmitted", current),
      );
      // 被验收 / 拒收抢先（返回 undefined）：不给已不在提交状态的
      // Assignment 计数，也不打放弃日志
      if (
        updated !== undefined &&
        attempts === ACCEPTANCE_REMINDER_MAX_ATTEMPTS
      ) {
        // 只写 job / assignment id 与次数：不带手机号（隐私红线）
        console.error(
          `acceptance reminder given up for job ${current.jobId} (assignment ${current.id}) after ${ACCEPTANCE_REMINDER_MAX_ATTEMPTS} attempts`,
        );
      }
      continue;
    }
    await repo.transitionAssignment(
      { ...current, reminderSentAt: now },
      preconditionOf("evidenceSubmitted", current),
    );
  }
}

/** 按 jobId 分组的一批 Top-up（getTopUpsByJobIds 的返回形状）。 */
type TopUpsByJob = Map<string, TopUp[]>;

/**
 * 最后一条 Variation 这个槽位名下的 Variation Top-up，任意 status。
 * kind=variation、assignmentId 与 variationIndex 都匹配最后一条才算；
 * 被拒后重新提出占新的 variationIndex，别的槽位与 Price Change 的
 * Top-up 都不算。
 */
function variationTopUpsFor(
  assignment: Pick<Assignment, "id" | "jobId" | "variations">,
  topUpsByJob: TopUpsByJob,
): TopUp[] {
  const variationIndex = assignment.variations.length - 1;
  return (topUpsByJob.get(assignment.jobId) ?? []).filter(
    (topUp) =>
      topUp.kind === "variation" &&
      topUp.assignmentId === assignment.id &&
      topUp.variationIndex === variationIndex,
  );
}

/**
 * 到期的最后一条 Variation 名下对得上的待补付 Top-up（VAR-009，#3688）：
 * kind=variation、status=pending、assignmentId 与 variationIndex 都匹配
 * 最后一条。作废 Top-up 时只碰这几笔（已 refunded / void 的不必再动）：
 * Price Change 的 Top-up 与别的槽位不动。
 */
export function pendingVariationTopUpsFor(
  assignment: Pick<Assignment, "id" | "jobId" | "variations">,
  topUpsByJob: TopUpsByJob,
): TopUp[] {
  return variationTopUpsFor(assignment, topUpsByJob).filter(
    (topUp) => topUp.status === "pending",
  );
}

/**
 * 到期的最后一条 Variation 发单方批准过没有（VAR-009，#3688，#3910）：
 * 槽位名下有 variation Top-up 就算批准过，不看 status。批准的唯一写入口
 * 是 approveVariation 记下的 pending Top-up，所以「有 Top-up」与「批准
 * 过」等价；但 Top-up 的状态会先于推进变——窗口过期后、推进跑之前钱
 * 才到，confirmTopUp 先把它退回转 refunded（#3910），只看 pending 就会
 * 认不出这笔批准，把已批准未付款的落成 rejected 并发「已拒绝」通知。
 * 判定终态用它；作废仍只碰 pending（pendingVariationTopUpsFor）。
 */
export function hasVariationTopUpFor(
  assignment: Pick<Assignment, "id" | "jobId" | "variations">,
  topUpsByJob: TopUpsByJob,
): boolean {
  return variationTopUpsFor(assignment, topUpsByJob).length > 0;
}

/**
 * 关闭到期的 pending Variation 前一次批量查 Top-up（#1101：一轮推进只
 * 查一次，查库次数不随全表数据量增长），判定终态与之后的作废共用这
 * 一份快照。查不出来返回 undefined：这些 Assignment 按 rejected 关闭，
 * Top-up 留 pending（PI 状态未知，留在 pending 才能让晚到的钱走退回
 * 路径），下一轮由调度的作废规则（topUpVoidRule，#2348）兜底。仍按同
 * 一个 key 告警留痕（#2290 代理验收），带 Assignment id；只写错误类型：
 * message 可能含隐私。
 */
export async function loadTopUpsForClosingVariations(
  ctx: Pick<MarketplaceContext, "repo">,
  assignmentIds: readonly string[],
  jobIds: readonly string[],
): Promise<TopUpsByJob | undefined> {
  try {
    return await ctx.repo.getTopUpsByJobIds(jobIds);
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    opsAlert("variation-topup-cancel-failed", {
      assignmentIds: assignmentIds.join(","),
      error: errorName,
    });
    return undefined;
  }
}

/**
 * 已批准未付款的 Variation 到期关闭后通知双方（VAR-009，#3688 拆 5/5）：
 * 本单工人一条 variationExpiredUnpaidWorker；发单方按 recipientsFor 展开
 * 各一条 variationExpiredUnpaidRequester（个人发本人，Organization 发
 * 发布 Member，ADR 0007）。取代超时拒绝那条 variationResponded，两种
 * 口径不混发。事件只带 jobId 与 assignmentId，不带金额（#27，ADR 0004）。
 *
 * 不抛错（写法照 publishAutoAcceptedToRequester）：到期推进与提交完工
 * 凭证都在落库之后调它，这条 Variation 已不是 pending，抛出去会中断
 * 整轮推进，而且下一轮不会重发。查收件人、每个收件人各自兜住，出错只
 * 记一条日志，一侧失败不挡另一侧。
 */
export async function publishVariationExpiredUnpaid(
  ctx: MarketplaceContext,
  assignment: Pick<Assignment, "id" | "jobId" | "workerId" | "requesterId">,
): Promise<void> {
  const { notifier } = ctx;
  const event = {
    jobId: assignment.jobId,
    assignmentId: assignment.id,
  } as const;
  try {
    await notifier.publish(assignment.workerId, {
      kind: "variationExpiredUnpaidWorker",
      ...event,
    });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    console.error(
      `notification variationExpiredUnpaidWorker ${assignment.id}: ${errorName}`,
    );
  }
  let recipients: ReadonlyArray<string>;
  try {
    recipients = await recipientsFor(ctx, assignment.requesterId, assignment.jobId);
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    console.error(
      `notification variationExpiredUnpaidRequester ${assignment.id}: ${errorName}`,
    );
    return;
  }
  for (const userId of recipients) {
    try {
      await notifier.publish(userId, {
        kind: "variationExpiredUnpaidRequester",
        ...event,
      });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(
        `notification variationExpiredUnpaidRequester ${assignment.id}: ${errorName}`,
      );
    }
  }
}

/**
 * 2 小时未回应视为拒绝（#400 拆 2/2）：advanceToNow 内置规则，在
 * 剩 12 小时验收提醒（remindDue）之后、过期前 24 小时加价提醒
 * （remindExpiryDue）之前执行。超时拒绝与手动拒绝同一口径：不写账本，
 * 拒绝（含超时拒绝）不退 Service Fee（ADR 0004），0 元的「拒绝」账目
 * 也不写（#18 的决定），respondedAt 记推进时刻；落库成功后给 Worker
 * 发站内通知 variationResponded（approved: false，#1784 拆），文案与
 * 跳转同手动拒绝，只发站内不发短信。
 *
 * 已批准但窗口内没到账的（槽位名下有 Variation Top-up，不论它此刻是
 * pending 还是已被退回 / 作废，见 hasVariationTopUpFor）到期写
 * expiredUnpaid（VAR-009，#3688，ADR 0018「期限」）：仍 pending 的 Top-up
 * 照样作废、不记账，但不发 variationResponded，改由
 * publishVariationExpiredUnpaid 通知双方。业务处理同拒绝：不计入累计
 * 上限、Worker 可免责退出，晚到的钱由 confirmTopUp 全额退回。先收齐
 * 到期的 Assignment、一次批量查 Top-up 再逐条落库（判定与作废共用）。
 * transitionAssignment 返回 undefined 说明并发下已被 Requester 先回应
 * （批准 / 拒绝）或提交完工抢先落库，跳过（也不发通知、也不碰它的
 * Top-up）而不是抛错中断整个推进。落库成功的，名下待补付的 Variation
 * Top-up 由 cancelRejectedVariationTopUps 取消 PI 并作废（#2278）。
 */
export async function autoRejectVariationDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo, notifier } = ctx;
  // 窄读（#3541）：isVariationExpired 第一行就要求 checkedIn（「最后
  // 一条 Variation 是 pending」仍是循环里的判定），按状态预过滤不会
  // 漏行，不再整表读。
  const due: Assignment[] = [];
  for (const current of await repo.listAssignmentsByStatusOrIds(
    ["checkedIn"],
    [],
  )) {
    if (isVariationExpired(current, now)) {
      due.push(current);
    }
  }
  if (due.length === 0) {
    return;
  }
  const topUpsByJob = await loadTopUpsForClosingVariations(
    ctx,
    due.map((a) => a.id),
    [...new Set(due.map((a) => a.jobId))],
  );
  const closed: Assignment[] = [];
  for (const current of due) {
    // 查 Top-up 失败（topUpsByJob 为 undefined）时认不出已批准的，一律
    // 按 rejected 关闭；截止后不能再批准（approveVariation 会抛），所以
    // 批准只可能发生在这次查询之前，不会漏判。只看 pending 会漏判：
    // 窗口过期后、这轮推进前钱才到的，Top-up 已被 confirmTopUp 退回转
    // refunded（#3910）
    const expiredUnpaid =
      topUpsByJob !== undefined && hasVariationTopUpFor(current, topUpsByJob);
    // 单条失败不拖垮其他规则：吞掉异常、继续下一条。到期判定只看时间，
    // 下次推进自然重试。
    let next: Assignment | undefined;
    try {
      next = await repo.transitionAssignment(
        respondToLatestVariation(
          current,
          expiredUnpaid ? "expiredUnpaid" : "rejected",
          now,
        ),
        preconditionOf("checkedIn", current),
      );
    } catch (error) {
      // 只写 assignment id 与错误类型：message 可能含隐私
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(
        `variation auto-reject failed for assignment ${current.id}: ${errorName}`,
      );
    }
    if (next === undefined) {
      continue;
    }
    closed.push(next);
    if (expiredUnpaid) {
      // 自己兜住异常：通知失败只记日志，不拖垮本轮推进
      await publishVariationExpiredUnpaid(ctx, next);
      continue;
    }
    // 通知在自动拒绝的 try 外单独包一层（口径同手动拒绝）：通知失败
    // 只记日志，不能记成 auto-reject failed，也不能拖垮本轮推进的
    // 后续规则与 saveSystemState。
    try {
      await notifier.publish(next.workerId, {
        kind: "variationResponded",
        jobId: next.jobId,
        assignmentId: next.id,
        approved: false,
      });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(`notification variationResponded ${next.id}: ${errorName}`);
    }
  }
  if (topUpsByJob === undefined) {
    // 查 Top-up 已经告警过：没有快照可作废，全部留 pending
    return;
  }
  await cancelRejectedVariationTopUps(ctx, closed, topUpsByJob);
}

/**
 * 超时被拒的 Variation 名下待补付 Top-up 一并取消并作废（#2278，ADR
 * 0018）：Variation 已拒，这笔补付再也不能生效，取消 PI 让晚到的钱
 * 不再扣款，作废挡住到账后生效。按被拒 Assignment 的 jobId 批量查
 * 一次 Top-up（#1101：一轮推进只查一次，查库次数不随全表数据量
 * 增长），只碰 kind=variation、status=pending、assignmentId 与
 * variationIndex 都对得上被拒那条的；Price Change 的 Top-up 与别的
 * 状态不动。逐笔走共用的 cancelAndVoidTopUp（#2293）：有 PI 的先取消
 * 再作废，只作废仍是 pending 的那笔（#2326）；回 "paid"（取消前已
 * 扣款）或 "stale"（作废前已转终态）都跳过、不告警。"paid" 的 Top-up
 * 留 pending，Variation 已被拒，晚到的钱由 confirmTopUp 全额退回
 *（#2185）；"stale" 的已不是 pending，不再动它。网关或
 * 库抛错只记告警、留 pending（PI 状态未知，留在 pending 才能让晚到
 * 的钱走退回路径）。单笔失败只记告警，不让整轮推进抛错
 *（saveSystemState 照常落库）。
 *
 * 调用方有三处，口径一致（#2349 拆 2/2）：超时推进
 * （autoRejectVariationDue）、Requester 手动拒绝（rejectVariation）、
 * 提交完工凭证把超时 pending 就地关闭（submitCompletionEvidence，
 * rejected 或 expiredUnpaid 与到期推进同一判定）。
 * 被拒包括到期未付款（expiredUnpaid，VAR-009 #3688）：这笔追加同样
 * 不会付款。后两处只传一条，且都在转移成功之后调用：转移没落库（并发
 * 条件下更新落空）绝不能作废。调用方已经为判定终态批量查过 Top-up 的
 *（超时推进、提交完工凭证）把那份快照传进来，不重复查库。本函数不
 * 抛错，调用方不必再包 try。
 */
export async function cancelRejectedVariationTopUps(
  ctx: MarketplaceContext,
  rejected: readonly Assignment[],
  preloadedTopUps?: TopUpsByJob,
): Promise<void> {
  if (rejected.length === 0) {
    return;
  }
  const { repo } = ctx;
  let topUpsByJob: TopUpsByJob | undefined = preloadedTopUps;
  if (topUpsByJob === undefined) {
    try {
      const jobIds = [...new Set(rejected.map((a) => a.jobId))];
      topUpsByJob = await repo.getTopUpsByJobIds(jobIds);
    } catch (error) {
      // 查不出来就没法取消：全部留在 pending，晚到的钱由 confirmTopUp
      // 退回兜底。这些 Variation 已不再是 pending，本规则之后不会再选中；
      // 下一轮由调度的作废规则（topUpVoidRule，#2348）兜底作废。仍按同一
      // 个 key 告警留痕（#2290 代理验收），带被拒
      // 的 Assignment id；只写错误类型：message 可能含隐私
      const errorName = error instanceof Error ? error.name : typeof error;
      opsAlert("variation-topup-cancel-failed", {
        assignmentIds: rejected.map((a) => a.id).join(","),
        error: errorName,
      });
      return;
    }
  }
  for (const a of rejected) {
    // 被拒的就是最后一条（respondToLatestVariation 只改最后一条）
    for (const topUp of pendingVariationTopUpsFor(a, topUpsByJob)) {
      try {
        // 共用步骤（#2293）：回 "paid"（取消前已扣款，留 pending 交给
        // confirmTopUp 全额退回）或 "stale"（作废前已不是 pending）都
        // 当跳过、不告警；网关或库的错原样上抛，落进下面的 catch
        await cancelAndVoidTopUp(ctx, topUp);
      } catch (error) {
        // 告警只带 id 与错误名，不带错误 message（可能含隐私）
        const errorName = error instanceof Error ? error.name : typeof error;
        const fields: Record<string, string> = { topUpId: topUp.id };
        if (topUp.paymentIntentId !== undefined) {
          fields.intentId = topUp.paymentIntentId;
        }
        fields.error = errorName;
        opsAlert("variation-topup-cancel-failed", fields);
      }
    }
  }
}

/**
 * Variation 获批要记的分录（#1989 从 approveVariation 抽出，给
 * confirmTopUp 的 Variation 分支复用）：补付的差额进 SECURED:<jobId>，
 * 追加的 Service Fee 进 FEE，支付手续费在 Service Fee 之后单独进
 * PAYMENT_FEE（#2965，ADR 0033 §6；为 0 不写——平台承担，口径同首次
 * 付款与 Price Change Top-up；Service Fee 为 0 也不写，FEE-009 与
 * 其余路径统一）。金额用调用方传入的值、不按费率重算——confirmTopUp
 * 用 Top-up 记录上的 amount / fee / paymentFee（费率是记待补付那一刻
 * 定下的，ADR 0018）。memo 与 from 的口径同 approveVariation 原来的
 * 分录。
 */
export function variationApprovalEntries(input: {
  requesterId: string;
  jobId: string;
  amount: Cents;
  fee: Cents;
  paymentFee: Cents;
  at: Date;
}): NewLedgerEntry[] {
  const entries: NewLedgerEntry[] = [
    {
      at: input.at,
      from: `REQUESTER:${input.requesterId}`,
      to: `SECURED:${input.jobId}`,
      amount: assertCents(input.amount),
      jobId: input.jobId,
      memo: "Variation",
    },
  ];
  if (input.fee !== 0) {
    entries.push({
      at: input.at,
      from: `REQUESTER:${input.requesterId}`,
      to: "FEE",
      amount: assertCents(input.fee),
      jobId: input.jobId,
      memo: "Variation Service Fee",
    });
  }
  if (input.paymentFee !== 0) {
    entries.push({
      at: input.at,
      from: `REQUESTER:${input.requesterId}`,
      to: PAYMENT_FEE_ACCOUNT,
      amount: assertCents(input.paymentFee),
      jobId: input.jobId,
      memo: "Variation Payment Fee",
    });
  }
  return entries;
}

/**
 * Variation 获批后给本单 Worker 发站内通知（#1989 从 approveVariation
 * 抽出，confirmTopUp 生效后发同一个事件）：事件不带追加金额（#27 的
 * 红线：参数只放 id 和布尔值）。通知写入失败不影响批准结果（同
 * evidenceRejected，#468）：只记一条日志，kind 与 id，不打错误文本。
 */
export async function notifyVariationApproved(
  notifier: Notifier,
  approved: Assignment,
): Promise<void> {
  try {
    await notifier.publish(approved.workerId, {
      kind: "variationResponded",
      jobId: approved.jobId,
      assignmentId: approved.id,
      approved: true,
    });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    console.error(
      `notification variationResponded ${approved.id}: ${errorName}`,
    );
  }
}

export function createAcceptanceCommands(ctx: MarketplaceContext): AcceptanceCommands {
  const { clock, repo, photos, payments, notifier } = ctx;

  return {
    async accept(requesterId, assignmentId, actorId) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (
        current.status !== "evidenceSubmitted" ||
        current.requesterId !== requesterId
      ) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be accepted by requester ${requesterId}`,
        );
      }
      const next = await completeAcceptance(
        ctx,
        current,
        clock.now(),
        false,
        actorId,
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer evidenceSubmitted`,
        );
      }
      return next;
    },

    async reject(requesterId, assignmentId, input, actorId) {
      const current = await repo.getAssignment(assignmentId);
      ensureRejectable(current, assignmentId, requesterId);
      // 先校验完输入（纯函数）再上传照片：被挡下时不留任何写入
      validateRejection(input);
      const photoRefs: string[] = [];
      for (const photo of input.photos) {
        photoRefs.push(await putPhoto(photos, photo));
      }
      // 上传可能耗时：期间 Assignment 可能被打回又重交（Rework 让状态能
      // 转一圈回到 evidenceSubmitted），重读最新数据计算下一状态；
      // 条件更新还比 rejections 条数，兜住重读到落库之间的剩余窗口，
      // 旧快照推不动（#102 review：ABA）。
      const latest = await repo.getAssignment(assignmentId);
      ensureRejectable(latest, assignmentId, requesterId);
      const now = clock.now();
      const next = await repo.transitionAssignment(
        nextAfterRejection(
          latest,
          {
            reason: input.reason,
            photoRefs,
            rejectedAt: now,
            // 打回时快照当时的完工照片（#321）：重交会整个覆盖 evidence，
            // 拷贝一份 ref，不和 evidence 共用数组
            evidencePhotoRefs: [...(latest.evidence?.photoRefs ?? [])],
            // 打回时快照那一版的提交时刻（#3327）：重交覆盖 evidence 后
            // 「每次提交都出行」的历史行靠它；旧数据没有这个键，undefined
            // 时不写键（与存储读回一致）
            ...(latest.evidence?.submittedAt === undefined
              ? {}
              : { evidenceSubmittedAt: latest.evidence.submittedAt }),
            // 动手打回的操作成员（#3796）：undefined 时不写键，旧数据的
            // 读回不带 rejectedBy，读路径不用区分「没有」和「存了空」
            ...(actorId === undefined ? {} : { rejectedBy: actorId }),
          },
          now,
        ),
        preconditionOf("evidenceSubmitted", latest),
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer evidenceSubmitted`,
        );
      }
      // 打回通知只发给落库成功的那次并发请求（条件更新失败在前面就抛
      // 409 / undefined），收件人与 disputed 都取 next：下一状态按重读
      // 的 latest 算，ABA 里 current 的 rejections 是 0 条但结果是
      // disputed。事件不带打回原因（#27 的红线）。
      // 通知写入失败不影响打回结果（同 jobAccepted，#468）：只记一条
      // 日志，kind 与 id，不打错误文本。
      try {
        await notifier.publish(next.workerId, {
          kind: "evidenceRejected",
          jobId: next.jobId,
          assignmentId: next.id,
          disputed: next.status === "disputed",
        });
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`notification evidenceRejected ${next.id}: ${errorName}`);
      }
      // 第二次打回进 Dispute（#1781）：给 Requester 一侧发 disputeOpened
      // （个人发本人、Organization 按 recipientsFor 展开）。不给 Worker
      // 发——上面已有 evidenceRejected{disputed:true}，不重复通知。用
      // next 判断（ABA 下 current 的 rejections 可能还是 0 条）。
      if (next.status === "disputed") {
        await publishDisputeToEach(notifier, "disputeOpened", next, () =>
          recipientsFor(ctx, next.requesterId, next.jobId),
        );
      }
      // 打回不碰账本：钱只在 Acceptance 时从 SECURED 转 PAYABLE（ADR 0004）
      return next;
    },

    async approveVariation(requesterId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      ensureVariationRespondable(current, assignmentId, requesterId);
      // 满 2 小时未回应已视为拒绝（#529），即使推进还没跑到也不能再批准：
      // 在记 Top-up 之前拒掉，免得记下一笔永远到不了账的补付。
      if (isVariationExpired(current, clock.now())) {
        throw new Error(
          `variation on assignment ${assignmentId} has expired and counts as rejected`,
        );
      }
      // 追加的 Service Fee 按发布时快照的同一费率，所以没有快照的旧 Job
      // （#265 之前发布）不能批准：费率无从取，按默认费率重算可能和发布
      // 时不一致、多收或少退（人的决定，同 changeJobPrice）。这类 Job
      // 仍可以拒绝（rejectVariation 不读 Job）或等超时。
      const job = await repo.getJob(current.jobId);
      if (job === undefined) {
        throw new Error(`job ${current.jobId} not found`);
      }
      if (job.category === undefined) {
        throw new Error(
          `job ${current.jobId} has no category snapshot to approve a variation`,
        );
      }
      // 追加金额是提出时校验过的正整数分；追加的 Service Fee 只收
      // 比例部分、不收固定部分（#18 的决定），零费率 Category 为 0
      //（到账时 Service Fee 为 0 不写 FEE 分录，FEE-009，口径同
      // changeJobPrice「差额为 0 不记」）。
      const variationIndex = current.variations.length - 1;
      const amount = current.variations[variationIndex].amount;
      // 批准时再校验一次累计上限（#530 的决定，#643）：提出时已校验过
      //（#642），这里是防御路径，正常流程走不到超限。只能传「除本笔
      // 以外」的 variations：纯函数会把所有非 rejected 的金额都计入
      //（pending 也算在内），传全部再加本笔会把本笔算两次。超限在记
      // Top-up 之前抛错：不记 Top-up、不建 PaymentIntent、不记账，
      // Variation 保持原状。
      if (
        variationCapExceeded(job.price, current.variations.slice(0, -1), amount)
      ) {
        throw new VariationRejectedError("cumulativeCapExceeded");
      }
      const fee = variationServiceFee(amount, job.category.serviceFeeRate);
      // 支付手续费（#2965，ADR 0033 §6）：基数是追加金额 + 追加的
      // Service Fee，比例与固定额都收（口径与 Variation Service Fee
      // 只收比例不同，是用户拍板的，不统一）；费率取发布时快照（旧
      // Job 没有 paymentFeeRate 键按 0）。
      const paymentFee = paymentFeeFor(
        amount + fee,
        job.category.paymentFeeRate,
      );
      // ADR 0018「先记待补付，到账再生效」（#2186）：批准只记 pending 的
      // Variation Top-up 并建 PaymentIntent，不改 Assignment、不写分录、
      // 不发通知——这些由 confirmTopUp 在到账时做（#2185）。不设单张
      // 付款上限（#1038 B1：任何 Member 以 Organization 名义批准都
      // 放行，连已授权的 Member 也不查本人上限）。PI id 建好立刻落库，
      // 下次沿用时用 getPaymentIntent 取回，不靠网关只缓存 24 小时的
      // 幂等键防重复扣款（#1987）。
      const topUp = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "variation",
        assignmentId: current.id,
        variationIndex,
        amount,
        fee,
        paymentFee,
      });
      // savePendingTopUp 已有 pending 时原样返回那一笔：属性对不上就
      // 不能沿用（另一条 Variation 的补付到账也会被 confirmTopUp 退回），
      // 拒绝而不是另开付款。paymentFee 一并比：费率排期变了或旧记录
      //（上线前存的 0）都会对不上——按预期拒绝、走放弃后重新批准，
      // 不放宽（同 changeJobPrice，#2964）。
      if (
        topUp.kind !== "variation" ||
        topUp.assignmentId !== current.id ||
        topUp.variationIndex !== variationIndex ||
        topUp.amount !== amount ||
        topUp.fee !== fee ||
        topUp.paymentFee !== paymentFee
      ) {
        throw new TopUpAlreadyPendingError(job.id, topUp.id);
      }
      // 金额与费率都在安全整数内（amount 提出时过校验、fee 与
      // paymentFee 走 serviceFeeFor 的 assertCents），PI 一笔收三项
      // 合计（#2965，口径同首次付款与 Price Change Top-up）。
      let intent: PaymentIntentInfo;
      if (topUp.paymentIntentId !== undefined) {
        intent = await payments.getPaymentIntent(topUp.paymentIntentId);
      } else {
        intent = await payments.createTopUpPaymentIntent({
          jobId: job.id,
          topUpId: topUp.id,
          amount: paymentTotal({ price: amount, fee, paymentFee }),
        });
        await repo.setTopUpPaymentIntent(topUp.id, intent.id);
      }
      if (intent.clientSecret === null) {
        throw new Error(
          `payment intent ${intent.id} for top-up ${topUp.id} has no client secret`,
        );
      }
      return {
        kind: "topUpPending",
        topUp: { ...topUp, paymentIntentId: intent.id },
        clientSecret: intent.clientSecret,
      };
    },

    async rejectVariation(requesterId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      ensureVariationRespondable(current, assignmentId, requesterId);
      // 拒绝不读 Job（没有 Category 快照的旧 Job 也能拒绝）、不扣款、
      // 不写账本：Grab 之后 Service Fee 一律不退（ADR 0004），0 元的
      // 「拒绝」账目也不写（#18 的决定）。唯一碰 payments 的是转移成功后
      // 取消名下待补付 Top-up 的 PI（#2349，见下）。
      const now = clock.now();
      const next = await repo.transitionAssignment(
        respondToLatestVariation(current, "rejected", now),
        preconditionOf("checkedIn", current),
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer checkedIn with a pending variation`,
        );
      }
      // 拒绝通知与批准同口径（见 approveVariation 的注释）：发给落库
      // 成功的那次并发请求，写入失败只记日志不拖垮拒绝。
      try {
        await notifier.publish(next.workerId, {
          kind: "variationResponded",
          jobId: next.jobId,
          assignmentId: next.id,
          approved: false,
        });
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `notification variationResponded ${next.id}: ${errorName}`,
        );
      }
      // 名下待补付的 Variation Top-up 同步作废（#2349）：拒绝后这笔
      // 补付再也不能生效，不等调度规则（topUpVoidRule，#2348）兜底。
      // 放在通知之后：helper 不抛错（失败只发告警），作废失败不挡
      // 通知、也不影响拒绝本身。
      await cancelRejectedVariationTopUps(ctx, [next]);
      return next;
    },

    async withdrawAfterRejectedVariation(workerId, assignmentId) {
      const now = clock.now();
      const current = await repo.getAssignment(assignmentId);
      ensureWithdrawable(current, assignmentId, workerId, now);
      const job = await repo.getJob(current.jobId);
      if (job === undefined) {
        throw new Error(`job ${current.jobId} not found`);
      }
      // 金额从账本净额算（netForJob），不按 job.price 重算：SECURED 里
      // 有发布时的 Secured Amount 和批准 Variation 时追加的部分，按
      // 净额拆才能让 SECURED 归零。Call-out Fee 不超过已托管净额
      // （callOutFeeFor 已封顶到 Job 价格，这里再兜住「批准金额还没
      // 托管进来」之类净额更小的情况），余额全额退回 Requester。
      const { securedNet } = netForJob(
        job.id,
        await repo.listLedgerEntriesForJob(job.id),
      );
      const callOut = Math.min(callOutFeeFor(job, current), securedNet);
      const entries = callOutSettlementEntries(
        job,
        current,
        securedNet,
        now,
        callOut,
      );
      // 超时还没被推进的 pending 在同一次转移里先改成 rejected
      //（decided）：条件更新按读到的快照（preconditionOf 带
      // variationPending），与并发的批准 / 拒绝 / 提交完工互斥。
      const responded = hasPendingVariation(current)
        ? respondToLatestVariation(current, "rejected", now)
        : current;
      const variations = [...responded.variations];
      variations[variations.length - 1] = {
        ...variations[variations.length - 1],
        withdrawnAt: now,
      };
      // 转移、Job 转 cancelled 与两笔记账在同一个事务里
      //（transitionAssignmentAndJobWithEntries）：不会留下「已退出但
      // 没记账」，也不会「Assignment 退出、Job 还停在 grabbed」。
      const next = await repo.transitionAssignmentAndJobWithEntries(
        { ...responded, status: "withdrawn", variations },
        preconditionOf("checkedIn", current),
        "cancelled",
        entries,
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer checkedIn with a rejected variation`,
        );
      }
      return next;
    },
  };
}
