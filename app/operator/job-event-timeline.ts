// 运营 Job 详情页「事件记录」（UAT R4 G2-b，#2821/#2824；R5-03 补验收与
// 打回，#3023）的事件编排：把一张 Job 全部 Assignment 上的关键时刻
//（Grab、Check-in、完工凭证、打回、验收、放弃、No-show、No-show 撤销，
// #3024 起加 Dispute 与返修申请的关键动作，#3671 起加另派返修单的关键
// 动作）与 Job 级的重新放出、取消、无人抢单过期的「已过期」与过期退款
// 两行（#3795，开工后放弃的过期不算）合成
// 一条按时间正序的时间线。纯函数、不读库：定位核对视图、撤销时刻、
// Dispute 记录、返修申请、另派返修单与账本分录由调用方（job-detail.ts 的
// loadOperatorJobDetail）先取好传入——定位视图只带距离档、不带坐标
//（ADR 0017）；事件里也只放用户 id，名字由路由 loader 用 loadUserNames
// 批量取后再下发。assignments 须是本 Job 的（调用方过滤）。
import type { LedgerEntry } from "../core/ledger";
import { ACCEPTANCE_WINDOW_MS } from "../core/acceptance";
import {
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "../core/abandonment-variation-refund";
import { currentAssignmentForJob } from "../core/marketplace/shared";
import { noShowAutoCancelAt } from "../core/no-show-auto-cancel";
import type { Assignment, Job } from "../core/ports";
import {
  abandonmentSeverity,
  type AbandonmentSeverity,
} from "../core/reliability";
import {
  abandonedAfterStart,
  expiredRefundAmounts,
  postGrabCancelAmounts,
} from "../requester/cancel-settlement";
import type { Cents } from "../core/money";
import type { DisputeRecord } from "../core/dispute";
import type { WarrantyClaim, WarrantyRepair } from "../core/warranty-claim";
import type { LocationCheckView } from "./dispute-evidence";
import { refundStatusFor, type JobLedgerOutcomes } from "./job-ledger";

/**
 * Dispute 与 Warranty Claim（返修）事件的种类（#3024，#3671 起含另派
 * 返修单）：一行一个动作，直接取 DisputeRecord / WarrantyClaim /
 * WarrantyRepair 上的留痕字段。
 */
export type OperatorActorEventKind =
  | "disputeRaised"
  | "reworkOrdered"
  | "disputeEscalated"
  | "verdictSubmitted"
  | "verdictConfirmed"
  | "disputeResolved"
  | "warrantyRaised"
  | "warrantyResponded"
  | "warrantyRepairSubmitted"
  | "warrantyRepairAssigned"
  | "warrantyReassignedRepairSubmitted"
  | "warrantyRepairCancelled"
  | "warrantyClosed";

/** 事件种类；同一时刻并列时按票面列出的顺序排（见 KIND_ORDER）。 */
export type OperatorJobEventKind =
  | "grab"
  | "checkIn"
  | "evidence"
  | "rejected"
  | "accepted"
  | "abandon"
  | "noShow"
  | "noShowOverturned"
  | OperatorActorEventKind
  | "reopened"
  | "cancel"
  | "expired"
  | "expiredRefund";

/** 取消事件的资金结果（#2824，从账本推导）：退给 Requester 的金额与
 * 付给 Worker 的 Call-out Fee（没有则 0，页面不显示该段）。过期退款行
 *（#3795）复用同一组金额字段（callOutCents 恒为 0）；导出给路由的退款
 * 文案函数共用。 */
export type CancelMoney = {
  refundCents: Cents;
  callOutCents: Cents;
  /** Grab 前取消 / No-show 取消：Job 价格与 Service Fee 全退（ADR 0022）。 */
  fullRefund: boolean;
  /** 网关退款状态（#3327，LEDG-005）：取消行文案按它取，与资金流水
   * 同一函数（refundStatusFor）同一口径——全部失败 / 部分失败 / 处理
   * 中时不再写「全额退款」。调用方没传网关读数（旧调用 / 部分测试）
   * 按已退。 */
  refundState: "refunded" | "processing" | "failed" | "partialFailed";
  refundedCents: Cents;
  failedCents: Cents;
  processingCents: Cents;
};

/** 取消行的网关退款读数（#3327）：与资金流水页同一路查询——网关退款
 * 记录 / 拆分 / 线下转账登记按 Job 一次查出，网关外事件一次全表。
 * job-detail.ts 在 Job 已取消时才查。 */
export type CancelRefundOutcomes = {
  outcomes: JobLedgerOutcomes;
  externalRefundIds: ReadonlySet<string>;
};

/** 开始前放弃事件的 Variation 退款（#3050，从账本推导）：退给发单方的
 * 三项与合计，页面按 ADR 0004 三项分开列、不合并展示。 */
type VariationRefundMoney = {
  amount: Cents;
  serviceFee: Cents;
  paymentFee: Cents;
  total: Cents;
};

/**
 * 事件记录的一行（服务端视图）：按种类区分字段，坐标与名字都不进
 * 这里。打回（R5-03）的相关人是发单方（#3327：打回是发单方的动作，
 * 不是 Worker），与重新放出一样带 byUserId，企业单另带动手打回的操作
 * 成员 actorId（#3797）；No-show 等其余 Worker 事件带该 Assignment 的
 * workerId；验收（R5-03）的相关人是发单方或系统，不带 workerId、带
 * auto 标注（按落库的 acceptanceMethod；旧数据没有时按 72h 窗口推断，
 * 见 jobEventTimeline 里的推断注释），手动验收另带动手验收的操作成员
 * actorId（#3797 拆 2；个人单的这位就是发单人本人）；重新放出是 Job 级
 * 事件，带发单方 byUserId（只有发单方能放出）；Check-in 带该相的定位
 * 核对视图、
 * 完工凭证只在最后一次提交（evidence）带（#3327：打回快照补出的
 * 历史提交没有定位，快照里只有时刻）。取消事件（#2824）的时刻从
 * 账本推导，一条匹配分录都没有（脏数据）时 at 为 null，页面显示
 * 「时间未记录」；按 by 区分是否带 workerId（只有免责退出带）。
 * Dispute 与返修事件（#3024）是 OperatorActorEvent：相关人只有一个，
 * 带 actorId；没有操作人的系统行用 system 标注。
 */
export type OperatorJobEvent =
  | { at: Date; kind: "grab"; workerId: string; autoGrab?: boolean }
  | { at: Date; kind: "checkIn"; workerId: string; location?: LocationCheckView }
  | {
      at: Date;
      kind: "evidence";
      workerId: string;
      location?: LocationCheckView;
      /** 同一 Assignment 的第几次提交（#3422）：提交多于一次时按提交
       * 时刻带 1..n；单次提交（含旧数据打回没有快照、只剩当前一行）
       * 不带这个字段。序号按 Assignment 编，不跨 Assignment 累计。 */
      submissionNo?: number;
    }
  | {
      at: Date;
      kind: "rejected";
      /** 打回的相关人是发单方（#3327）：发布人（Organization 单是下单
       * Member，不一定是动手打回的那位）或个人单的 Requester。 */
      byUserId: string;
      /** 动手打回的操作成员（#3797，ACC-021）：来自打回记录的
       * rejectedBy（#3796 落库），企业单路由显示「成员名 · 企业名」。
       * 旧数据没有这个键，读回不带——不写 undefined，键在不在要和
       * 存储一致。 */
      actorId?: string;
      /** 打回理由原文（#3319，用户内容不翻译），详情列只对 Operator 下发。 */
      reason: string;
    }
  | {
      at: Date;
      kind: "accepted";
      /** true 是 72 小时自动验收（相关人是「System」），false 是手动。 */
      auto: boolean;
      /** 动手验收的操作成员（#3797 拆 2，ACC-021）：来自 Assignment 的
       * acceptedBy（#3796 落库），只在手动验收时带，路由显示
       *「成员名 · 企业名」。自动验收与旧数据不带这个键——不写
       * undefined，键在不在要和存储一致。 */
      actorId?: string;
    }
  | {
      at: Date;
      kind: "abandon";
      workerId: string;
      abandonSeverity: AbandonmentSeverity;
      /** 开始前放弃且 #3048 退了已付 Variation：退给发单方的三项与合计
       *（没有退款——包括开工后的放弃——无此键，页面不显示金额）。 */
      variationRefund?: VariationRefundMoney;
    }
  | { at: Date; kind: "noShow"; workerId: string }
  | { at: Date; kind: "noShowOverturned"; workerId: string }
  | OperatorActorEvent
  | { at: Date; kind: "reopened"; byUserId: string }
  | ({ at: Date | null; kind: "cancel"; by: "requester" | "system" } & CancelMoney)
  | ({ at: Date | null; kind: "cancel"; by: "worker"; workerId: string } & CancelMoney)
  | { at: Date | null; kind: "expired" }
  | ({ at: Date | null; kind: "expiredRefund"; fullRefund: true } & CancelMoney);

/** 一条 Assignment 的两个定位核对视图（没做的相无此键）。 */
export type AssignmentLocationViews = {
  checkIn?: LocationCheckView;
  evidence?: LocationCheckView;
};

/**
 * Dispute 与返修事件的一行（#3024）：相关人只有一个操作人（Dispute 上
 * 对应动作的留痕人、返修申请上提出 / 关闭的发单方与响应 / 提交返修的
 * Worker）；没有操作人的系统行（打回到期自动转 disputed、返修申请超时
 * 关闭）用 system 标注，页面相关人显示「系统」。两种形态按必需键区分
 *（路由用 in 收窄），事件行必有其一。
 */
export type OperatorActorEvent =
  | {
      at: Date;
      kind: OperatorActorEventKind;
      /** 操作人（用户 id；Organization 名下的返修申请提出人可以是 orgId）。 */
      actorId: string;
    }
  | {
      at: Date;
      kind: OperatorActorEventKind;
      /** 无操作人的系统行。 */
      system: true;
    };

/** 同一时刻的并列顺序：照票面列出的顺序（Grab 最先、取消最后；打回与
 * 验收按履约流程排在完工凭证之后、放弃之前，#3023）。同一
 * Assignment 的 Dispute 行按动作发生序排（财务确认先于裁决生效——
 * confirmedAt 与 resolvedAt 同笔写入），再排返修申请，最后是 Job 级的
 * 重新放出与取消。
 *
 * 例外是同一 Assignment 的完工凭证与打回（#3934）：两行同刻时先比业务
 * 序号（第 n 次提交 2n−1、第 n 次打回 2n，见 jobEventTimeline），打回
 * 排在下一次提交之前——只按这里的顺序会把同刻的下一次提交排到打回前面。 */
const KIND_ORDER: Record<OperatorJobEventKind, number> = {
  grab: 0,
  checkIn: 1,
  evidence: 2,
  rejected: 3,
  accepted: 4,
  abandon: 5,
  noShow: 6,
  noShowOverturned: 7,
  disputeRaised: 8,
  reworkOrdered: 9,
  disputeEscalated: 10,
  verdictSubmitted: 11,
  verdictConfirmed: 12,
  disputeResolved: 13,
  warrantyRaised: 14,
  warrantyResponded: 15,
  warrantyRepairSubmitted: 16,
  warrantyRepairAssigned: 17,
  warrantyReassignedRepairSubmitted: 18,
  warrantyRepairCancelled: 19,
  warrantyClosed: 20,
  reopened: 21,
  cancel: 22,
  // 过期两行（#3795）：「已过期」在前、过期退款在后；它们与取消不同时
  // 出现（status 互斥），排在取消之后只为并列顺序留位。
  expired: 23,
  expiredRefund: 24,
};

/** 取消会写的账本分录 memo（精确匹配）：Grab 后取消与免责退出写前两种
 *（callOutSettlementEntries，金额为 0 的那笔不写），Grab 前取消与
 * No-show 取消写后三种（refundEntriesForJob，支付手续费随整单退款一起
 * 退，ADR 0033）。放弃退款的 memo 是
 * "Refund Secured Amount (Abandonment)"，不在这组里——它不是取消。 */
const POST_GRAB_CANCEL_MEMOS = ["Refund", "Call-out Fee"] as const;
const FULL_REFUND_MEMOS = [
  "Refund Secured Amount",
  "Refund Service Fee",
  "Refund Payment Fee",
] as const;

/** 本 Job 账本里 memos 中的最后一条分录的时刻（按数组顺序，同 seq；
 * FakeClock 不走时 at 相同，不能按 at 比）。一条都没有时 undefined。 */
function lastEntryAt(
  jobId: string,
  ledger: readonly LedgerEntry[],
  memos: readonly string[],
): Date | undefined {
  let at: Date | undefined;
  for (const entry of ledger) {
    if (entry.jobId === jobId && memos.includes(entry.memo)) {
      at = entry.at;
    }
  }
  return at;
}

/**
 * 取消方（#2824）：最后一条 Assignment（currentAssignmentForJob 的口径，
 * 含 withdrawn——取消与免责退出都把 Assignment 置为 withdrawn 且不写
 * abandonedAt）的最后一条 Variation 带 withdrawnAt 时是 Worker 免责
 * 退出；否则判过 No-show、取消时刻到了自动取消时限（noShowAutoCancelAt，
 * #2553）时是系统自动取消；其余都是 Requester（No-show 后、截止前
 * Requester 手动取消也在这里——资金结果同为全额退款，ADR 0022）。
 * at 未知（脏数据）时无从比时刻，按 Requester。
 */
function cancelBy(
  assignments: readonly Assignment[],
  job: Pick<Job, "id" | "timeWindow">,
  at: Date | null,
): { by: "requester" | "system" } | { by: "worker"; workerId: string } {
  const current = currentAssignmentForJob(assignments, job.id);
  if (current?.variations.at(-1)?.withdrawnAt !== undefined) {
    return { by: "worker", workerId: current.workerId };
  }
  if (
    current?.noShowAt !== undefined &&
    at !== null &&
    at.getTime() >= noShowAutoCancelAt(current.noShowAt, job).getTime()
  ) {
    return { by: "system" };
  }
  return { by: "requester" };
}

/** 取消行涉及的退款分录（#3327）：与金额口径一一对应——Grab 后路径是
 *  本 Job memo 精确等于 "Refund" 的分录（postGrabCancelAmounts 的取数
 *  范围），整单路径是 FULL_REFUND_MEMOS 三种 memo 各自的最后一条
 * （expiredRefundAmounts 的口径，降价写的同 memo 分录不会混进来）。 */
function cancelRefundEntries(
  jobId: string,
  ledger: readonly LedgerEntry[],
  postGrab: boolean,
): LedgerEntry[] {
  if (postGrab) {
    return ledger.filter(
      (entry) => entry.jobId === jobId && entry.memo === "Refund",
    );
  }
  const entries: LedgerEntry[] = [];
  for (const memo of FULL_REFUND_MEMOS) {
    const last = ledger
      .filter((entry) => entry.jobId === jobId && entry.memo === memo)
      .at(-1);
    if (last !== undefined) {
      entries.push(last);
    }
  }
  return entries;
}

/**
 * 取消行的网关退款状态（#3327，LEDG-005）：对取消涉及的退款分录逐条调
 * refundStatusFor（资金流水同一函数、同一口径），已退 / 失败 / 处理中
 * 三项分别求和后归并——有失败也有已退是部分失败；只有失败是全部失败；
 * 没有失败还有处理中是处理中；其余按已退。线下转账登记（#3058）的金额
 * 单独记在 refundStatusFor 的 offlineTransferCents，不进 refundedCents /
 * failedCents / processingCents 任一项（登记那笔分录三项全 0），于是三
 * 项都不计时按「已退」归、取消行显示的金额来自 refundCents（分录合计）
 * ——与资金流水把登记视作已退同口径。没传读数（旧调用 / 不查网关的
 * 测试）三项全 0、按已退。
 */
function cancelRefundState(
  jobId: string,
  ledger: readonly LedgerEntry[],
  postGrab: boolean,
  refundOutcomes: CancelRefundOutcomes | undefined,
): Pick<
  CancelMoney,
  "refundState" | "refundedCents" | "failedCents" | "processingCents"
> {
  if (refundOutcomes === undefined) {
    return {
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    };
  }
  let refundedCents: Cents = 0;
  let failedCents: Cents = 0;
  let processingCents: Cents = 0;
  for (const entry of cancelRefundEntries(jobId, ledger, postGrab)) {
    const status = refundStatusFor(
      entry,
      refundOutcomes.outcomes,
      refundOutcomes.externalRefundIds,
    );
    if (status === null) {
      continue;
    }
    refundedCents += status.refundedCents;
    failedCents += status.failedCents;
    processingCents += status.processingCents;
  }
  let refundState: CancelMoney["refundState"];
  if (failedCents > 0 && refundedCents === 0) {
    refundState = "failed";
  } else if (failedCents > 0) {
    refundState = "partialFailed";
  } else if (processingCents > 0) {
    refundState = "processing";
  } else {
    refundState = "refunded";
  }
  return { refundState, refundedCents, failedCents, processingCents };
}

/**
 * 已取消 Job 的「取消」事件（#2824，UAT R4 G2-b 2/2）：谁取消、何时、
 * 资金结果，全部从账本与 Assignment 推导（不加字段、不加迁移）。资金
 * 分两条路径，与写账一一对应：
 * - Grab 后取消与免责退出（callOutSettlementEntries）：Refund +
 *   Call-out Fee，按 postGrabCancelAmounts 取数，Service Fee 不退
 *  （ADR 0004）；
 * - Grab 前取消与 No-show 取消（refundEntriesForJob）：整单退款，按
 *   expiredRefundAmounts 取数——它取各种 memo 各自的最后一条，降价写
 *   的同 memo 分录不会混进来；价格与 Service Fee 全退（ADR 0022），
 *   支付手续费也退（ADR 0033），退款金额按三项合计（#2996）。
 * 退款分录的网关状态按 refundOutcomes 算（#3327，见 cancelRefundState）。
 * 一条匹配分录都没有的已取消单（脏数据兜底）：at 为 null、金额为 0。
 */
function cancelEvent(
  job: Pick<Job, "id" | "timeWindow">,
  assignments: readonly Assignment[],
  ledger: readonly LedgerEntry[],
  refundOutcomes?: CancelRefundOutcomes,
): Extract<OperatorJobEvent, { kind: "cancel" }> {
  const postGrab = postGrabCancelAmounts(job.id, ledger);
  const hasPostGrab =
    postGrab.refundCents > 0 || postGrab.callOutFeeCents > 0;
  const expired = expiredRefundAmounts(job.id, ledger);
  let at: Date | null = null;
  let money: CancelMoney = {
    refundCents: 0,
    callOutCents: 0,
    fullRefund: false,
    // 一条匹配分录都没有（脏数据）：按已退显示金额 0。
    refundState: "refunded",
    refundedCents: 0,
    failedCents: 0,
    processingCents: 0,
  };
  if (hasPostGrab) {
    at = lastEntryAt(job.id, ledger, POST_GRAB_CANCEL_MEMOS) ?? null;
    money = {
      refundCents: postGrab.refundCents,
      callOutCents: postGrab.callOutFeeCents,
      fullRefund: false,
      ...cancelRefundState(job.id, ledger, true, refundOutcomes),
    };
  } else if (expired !== null) {
    at = lastEntryAt(job.id, ledger, FULL_REFUND_MEMOS) ?? null;
    money = {
      refundCents:
        expired.jobPriceCents + expired.serviceFeeCents + expired.paymentFeeCents,
      callOutCents: 0,
      fullRefund: true,
      ...cancelRefundState(job.id, ledger, false, refundOutcomes),
    };
  }
  const by = cancelBy(assignments, job, at);
  if (by.by === "worker") {
    return {
      at,
      kind: "cancel",
      by: "worker",
      workerId: by.workerId,
      ...money,
    };
  }
  return { at, kind: "cancel", by: by.by, ...money };
}

/**
 * 无人抢单过期的两张事件行（#3795，CAN-025/CAN-042）：「已过期」与过期
 * 全额退款。只展示与取数，过期与退款的执行不在这里：判定由调用方按
 * `job.status === "expired" && !abandonedAfterStart(...)` 先做——开工后
 * 放弃（Abandonment，#631）同样把 Job 置为 expired 但 Service Fee 不退
 *（ADR 0004），不加这两行。Job 上没有 expiredAt 字段，时刻也从账本推
 * 导：取 FULL_REFUND_MEMOS 各自最后一条里最晚的（整单退款落账的时刻），
 * 一条都没有（脏数据）时照取消行给 at: null。金额照 cancelEvent 的整单
 * 路径写：expiredRefundAmounts 三项合计——价格与 Service Fee 全退
 *（ADR 0022），支付手续费也退（ADR 0033），fullRefund 为真；网关退款
 * 状态复用 cancelRefundState（#3327），与资金流水同一口径。降过价的单
 * 取各 memo 最后一条，降价写的同 memo 分录不会混进来。
 */
function expiredEvents(
  job: Pick<Job, "id">,
  ledger: readonly LedgerEntry[],
  refundOutcomes?: CancelRefundOutcomes,
): [
  Extract<OperatorJobEvent, { kind: "expired" }>,
  Extract<OperatorJobEvent, { kind: "expiredRefund" }>,
] {
  const expired = expiredRefundAmounts(job.id, ledger);
  const at = lastEntryAt(job.id, ledger, FULL_REFUND_MEMOS) ?? null;
  const money: CancelMoney = {
    refundCents:
      expired === null
        ? 0
        : expired.jobPriceCents +
          expired.serviceFeeCents +
          expired.paymentFeeCents,
    callOutCents: 0,
    fullRefund: true,
    ...cancelRefundState(job.id, ledger, false, refundOutcomes),
  };
  return [
    { at, kind: "expired" },
    {
      at,
      kind: "expiredRefund",
      ...money,
      // CancelMoney.fullRefund 是宽类型 boolean；这一行的值恒为真（上面
      // 构造 money 时也写 true），显式收窄满足事件类型。
      fullRefund: true,
    },
  ];
}

/**
 * 某次开始前放弃退给发单方的 Variation 三项（#3050）：#3048 写的退款
 * 分录（abandonmentVariationRefundEntries）按三个 memo 精确匹配、分别
 * 求和。账本没有 assignmentId，只能按 jobId + 分录 at 归到放弃事件
 *（分录 at 与 abandonedAt 取同一个 clock.now()，见
 * marketplace/assignments.ts 的 abandon，必须 getTime() 比较）；开工后
 * 放弃写的 "Refund Secured Amount (Abandonment)" 不在这组 memo 里，不算。
 * 三项全 0（没写过分录）返回 undefined，事件不带 variationRefund 键。
 */
function abandonVariationRefund(
  jobId: string,
  abandonedAt: Date,
  ledger: readonly LedgerEntry[],
): VariationRefundMoney | undefined {
  let amount = 0;
  let serviceFee = 0;
  let paymentFee = 0;
  for (const entry of ledger) {
    if (entry.jobId !== jobId || entry.at.getTime() !== abandonedAt.getTime()) {
      continue;
    }
    if (entry.memo === ABANDONMENT_VARIATION_MEMO) {
      amount += entry.amount;
    } else if (entry.memo === ABANDONMENT_VARIATION_SERVICE_FEE_MEMO) {
      serviceFee += entry.amount;
    } else if (entry.memo === ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO) {
      paymentFee += entry.amount;
    }
  }
  if (amount === 0 && serviceFee === 0 && paymentFee === 0) {
    return undefined;
  }
  return {
    amount,
    serviceFee,
    paymentFee,
    total: amount + serviceFee + paymentFee,
  };
}

/**
 * 一行 Dispute / 返修事件（#3024）：有操作人带 actorId，没有的是系统行
 *（打回到期自动转 disputed 的记录、超时自动关闭的返修申请）。
 */
function actorEvent(
  at: Date,
  kind: OperatorActorEventKind,
  by: string | undefined,
): OperatorActorEvent {
  return by === undefined
    ? { at, kind, system: true }
    : { at, kind, actorId: by };
}

/**
 * 一条 Dispute 的事件行（#3024，GLOSSARY「Dispute」）：按记录上的留痕
 * 逐行生成——提交（时刻取 Assignment.disputedAt，由调用方传入；发起人
 * 没有留痕——打回到期规则自动转 disputed——时相关人显示系统）、返工
 * 指令、交终裁、裁决提交、财务确认与裁决生效。裁决生效只在 resolvedAt
 * 有值时生成（Rework 裁决不动钱、不写 resolvedAt），相关人是确认裁决的
 * finance 运营（R5-19，#3366；confirmedAt 与 resolvedAt 同笔写入，
 * confirmedBy 缺失只会是脏数据，回落提交人——提交人另有裁决提交行）；
 * 资金类裁决的 confirmedAt 与 resolvedAt 同笔写入，同刻时财务确认排前
 * （KIND_ORDER）。
 * kind = noShow 的申诉记录不进这里（调用方跳过）：它的判定与撤销已由
 * noShow / noShowOverturned 事件表达。
 */
function disputeEvents(
  record: DisputeRecord,
  raisedAt: Date | undefined,
): OperatorActorEvent[] {
  const events: OperatorActorEvent[] = [];
  if (raisedAt !== undefined) {
    events.push(actorEvent(raisedAt, "disputeRaised", record.raisedBy));
  }
  if (record.reworkOrderedAt !== undefined) {
    events.push(
      actorEvent(record.reworkOrderedAt, "reworkOrdered", record.reworkOrderedBy),
    );
  }
  if (record.escalatedAt !== undefined) {
    events.push(
      actorEvent(record.escalatedAt, "disputeEscalated", record.escalatedBy),
    );
  }
  if (record.submittedAt !== undefined) {
    events.push(actorEvent(record.submittedAt, "verdictSubmitted", record.submittedBy));
  }
  if (record.confirmedAt !== undefined) {
    events.push(actorEvent(record.confirmedAt, "verdictConfirmed", record.confirmedBy));
  }
  if (record.resolvedAt !== undefined) {
    // 相关人是确认裁决的 finance 运营（R5-19，#3366），不是提交裁决的
    // 普通运营（提交人已有上面的 verdictSubmitted 行）；confirmedBy 缺失
    // 只会是脏数据，回落提交人。
    events.push(
      actorEvent(
        record.resolvedAt,
        "disputeResolved",
        record.confirmedBy ?? record.submittedBy,
      ),
    );
  }
  return events;
}

/**
 * 一张另派返修单的事件行（#3671）：另派（assignedAt，相关人是另派的
 * finance Operator）、另派 Worker 提交（submittedAt，相关人是返修单上
 * 的 Worker——不是 Claim 存的原 Worker，#3645）与取消（endedAt，
 * 相关人是取消的 finance Operator；超时结束的返修单没有 cancelledBy，
 * 不出取消行）。completedAt 与 Claim 的 closedAt 同笔写入
 *（completeRepair），关闭行已表达，不再出行。
 */
function warrantyRepairEvents(repair: WarrantyRepair): OperatorActorEvent[] {
  const events: OperatorActorEvent[] = [
    actorEvent(repair.assignedAt, "warrantyRepairAssigned", repair.assignedBy),
  ];
  if (repair.submittedAt !== undefined) {
    events.push(
      actorEvent(
        repair.submittedAt,
        "warrantyReassignedRepairSubmitted",
        repair.workerId,
      ),
    );
  }
  if (
    repair.status === "cancelled" &&
    repair.cancelledBy !== undefined &&
    repair.endedAt !== undefined
  ) {
    events.push(
      actorEvent(repair.endedAt, "warrantyRepairCancelled", repair.cancelledBy),
    );
  }
  return events;
}

/**
 * 一条返修申请的事件行（#3024，GLOSSARY「返修」）：按申请上的留痕逐行
 * 生成——提出（raisedAt，发单方；Organization 名下的 Job 是 orgId，
 * 路由按 Organization 名显示）、响应（respondedAt，接受或拒绝，Worker）、
 * 提交返修（repairSubmittedAt，Worker）、关闭（closedAt）。只有 closed
 * 状态的 closedAt 是发单方确认的时刻（confirm / confirmAssignedRepair
 * 写确认时刻），相关人是发单方；其余带 closedAt 的状态（timedOut，以及
 * 超时后赔付的 guaranteed、另派返修的 reassigned / recoveryEscalated）
 * 保留的是超时规则写的时刻，相关人是系统。refused 的结束时刻就是
 * respondedAt（不重复记 closedAt），所以被拒的申请没有关闭行。
 * 先超时、后确认的申请（#3319）两行都保留：closedAt 已被确认时刻覆盖，
 * 超时时刻在 timedOutAt（超时规则写入、之后不再被覆盖）——多推一行
 * 超时关闭的系统行；旧数据没有 timedOutAt，只显示确认一行。
 */
function warrantyEvents(
  claim: WarrantyClaim,
  repairs: readonly WarrantyRepair[] = [],
): OperatorActorEvent[] {
  const events: OperatorActorEvent[] = [
    actorEvent(claim.raisedAt, "warrantyRaised", claim.requesterId),
  ];
  if (claim.respondedAt !== undefined) {
    events.push(actorEvent(claim.respondedAt, "warrantyResponded", claim.workerId));
  }
  if (claim.repairSubmittedAt !== undefined) {
    events.push(
      actorEvent(
        claim.repairSubmittedAt,
        "warrantyRepairSubmitted",
        claim.workerId,
      ),
    );
  }
  if (claim.status === "closed" && claim.timedOutAt !== undefined) {
    events.push(actorEvent(claim.timedOutAt, "warrantyClosed", undefined));
  }
  if (claim.closedAt !== undefined) {
    events.push(
      actorEvent(
        claim.closedAt,
        "warrantyClosed",
        claim.status === "closed" ? claim.requesterId : undefined,
      ),
    );
  }
  // 先另派、取消、再另派的 Claim（#3668 的多张返修单）逐张展开。
  return [...events, ...repairs.flatMap(warrantyRepairEvents)];
}

export function jobEventTimeline(
  job: Pick<
    Job,
    "id" | "status" | "reopenedAt" | "timeWindow" | "publishedBy" | "requesterId"
  >,
  assignments: readonly Assignment[],
  ledger: readonly LedgerEntry[],
  overturnedAtById: ReadonlyMap<string, Date>,
  locationViews: ReadonlyMap<string, AssignmentLocationViews>,
  disputeById: ReadonlyMap<string, DisputeRecord> = new Map(),
  claimsById: ReadonlyMap<string, readonly WarrantyClaim[]> = new Map(),
  refundOutcomes?: CancelRefundOutcomes,
  repairs: readonly WarrantyRepair[] = [],
): OperatorJobEvent[] {
  const events: OperatorJobEvent[] = [];
  // 凭证行与打回行的业务序号（#3934）：同一 Assignment 的两类行同刻时
  // 按它排——第 n 次提交 2n−1、第 n 次打回 2n，打回一定在下一次提交之前。
  // 序号按 Assignment 编（同 submissionNo，#3422），所以连同 Assignment
  // id 一起记，只在两边属于同一个 Assignment 时参与比较。key 是事件行
  // 对象本身，spread 出的新行要登记推入数组的那个对象。
  const businessSeq = new WeakMap<
    OperatorJobEvent,
    { assignmentId: string; seq: number }
  >();
  // 另派返修单（#3671）按 Claim 分组：一张 Claim 可以先另派、取消、
  // 再另派，全部返修单的事件都展开。调用方一次批量取好传入（不查库）。
  const repairsByClaim = new Map<string, WarrantyRepair[]>();
  for (const repair of repairs) {
    const list = repairsByClaim.get(repair.claimId);
    if (list === undefined) {
      repairsByClaim.set(repair.claimId, [repair]);
    } else {
      list.push(repair);
    }
  }
  for (const a of assignments) {
    const views = locationViews.get(a.id);
    // 自动 Grab 的成交时刻与 grabbedAt 同一笔转移写入，取它并标注；
    // 手动 Grab 只有 grabbedAt。
    events.push({
      at: a.autoGrabbedAt ?? a.grabbedAt,
      kind: "grab",
      workerId: a.workerId,
      ...(a.autoGrabbedAt !== undefined ? { autoGrab: true } : {}),
    });
    if (a.checkedInAt !== undefined) {
      events.push({
        at: a.checkedInAt,
        kind: "checkIn",
        workerId: a.workerId,
        ...(views?.checkIn !== undefined ? { location: views.checkIn } : {}),
      });
    }
    // 完工凭证行（#3422）：当前提交与打回快照补出的历史提交先收进局部
    // 数组，多于一行时按提交时刻升序编 submissionNo 1..n 再推进 events
    //（打回返工后运营能看出是第几次提交）；只有一行不加序号。序号按
    // Assignment 编——第二个 Worker 的第一次提交仍是第 1 次。
    const evidenceRows: Extract<OperatorJobEvent, { kind: "evidence" }>[] = [];
    if (a.evidence !== undefined) {
      evidenceRows.push({
        at: a.evidence.submittedAt,
        kind: "evidence",
        workerId: a.workerId,
        ...(views?.evidence !== undefined ? { location: views.evidence } : {}),
      });
    }
    // 历史提交（#3327）：重交会整个覆盖 evidence，被覆盖的那几版提交
    // 时刻在打回快照里（evidenceSubmittedAt）。每条带快照的打回补一行
    // 完工凭证（不带定位——快照里只有时刻），与最后一次提交同刻的
    // 不重复出行；旧数据没有快照（已被覆盖的时刻补不回），只剩当前
    // 一行、不加序号。
    for (const rejection of a.rejections) {
      if (
        rejection.evidenceSubmittedAt === undefined ||
        rejection.evidenceSubmittedAt.getTime() ===
          a.evidence?.submittedAt.getTime()
      ) {
        continue;
      }
      evidenceRows.push({
        at: rejection.evidenceSubmittedAt,
        kind: "evidence",
        workerId: a.workerId,
      });
    }
    if (evidenceRows.length > 1) {
      // 同刻的脏数据靠 Array.prototype.sort 的稳定性保持原有先后。
      evidenceRows.sort((x, y) => x.at.getTime() - y.at.getTime());
      for (const [index, row] of evidenceRows.entries()) {
        const event = { ...row, submissionNo: index + 1 };
        businessSeq.set(event, { assignmentId: a.id, seq: 2 * index + 1 });
        events.push(event);
      }
    } else {
      // 单次提交不带 submissionNo，按第 1 次（序号 1）算。
      for (const row of evidenceRows) {
        businessSeq.set(row, { assignmentId: a.id, seq: 1 });
        events.push(row);
      }
    }
    // 打回（R5-03）：每次打回各一行，时刻取 rejectedAt；相关人是发单方
    //（#3327：打回是发单方的动作，不是 Worker——与验收行同口径）。
    // Organization 单另带动手打回的操作成员 actorId（#3797：取打回记录
    // 上的 rejectedBy，#3796 落库），路由显示「成员名 · 企业名」；旧数据
    // 没有 rejectedBy，不带这个键，路由回落企业名。理由原文随行下发
    //（#3319，只进运营详情，发单方 / 工人页面不读本模块）。
    for (const [index, rejection] of a.rejections.entries()) {
      const event = {
        at: rejection.rejectedAt,
        kind: "rejected" as const,
        byUserId: job.publishedBy ?? job.requesterId,
        reason: rejection.reason.text,
        ...(rejection.rejectedBy === undefined
          ? {}
          : { actorId: rejection.rejectedBy }),
      };
      businessSeq.set(event, { assignmentId: a.id, seq: 2 * (index + 1) });
      events.push(event);
    }
    if (a.acceptedAt !== undefined) {
      // 验收方式已落库（#3318）的按落库值显示；旧数据没有这个键，仍
      // 按时间推断：距最近一次提交（Rework 重交会覆盖 evidence，
      // submittedAt 就是最后一次）满 72 小时自动验收窗口是自动验收。
      // 推断的已知边界：发单方在超窗后、调度器还没跑的那一小段时间里
      // 手动验收，也会被标成自动。evidence 缺失（脏数据）无从比时刻，
      // 按手动显示。
      const submittedAt = a.evidence?.submittedAt;
      const auto =
        a.acceptanceMethod !== undefined
          ? a.acceptanceMethod === "auto"
          : submittedAt !== undefined &&
            a.acceptedAt.getTime() - submittedAt.getTime() >=
              ACCEPTANCE_WINDOW_MS;
      events.push({
        at: a.acceptedAt,
        kind: "accepted",
        auto,
        // 手动验收才带动手的 Member（#3797 拆 2：取 Assignment 上的
        // acceptedBy，#3796 落库），路由显示「成员名 · 企业名」。72h
        // 自动验收没有操作成员、行上一律不带（相关人是「System」）；旧
        // 数据没有 acceptedBy，不带这个键，路由回落企业名。
        ...(auto || a.acceptedBy === undefined
          ? {}
          : { actorId: a.acceptedBy }),
      });
    }
    if (a.abandonedAt !== undefined) {
      const variationRefund = abandonVariationRefund(
        job.id,
        a.abandonedAt,
        ledger,
      );
      events.push({
        at: a.abandonedAt,
        kind: "abandon",
        workerId: a.workerId,
        abandonSeverity: abandonmentSeverity(a.abandonedAt, job.timeWindow.start),
        ...(variationRefund !== undefined ? { variationRefund } : {}),
      });
    }
    if (a.noShowAt !== undefined) {
      events.push({ at: a.noShowAt, kind: "noShow", workerId: a.workerId });
    }
    // 每轮重新放出的时刻落在被放出的这条 No-show Assignment 上
    //（#3318）：一条 Assignment 至多被放出一次，有值即推一行，多次
    // 重新放出逐条显示。
    if (a.reopenedAt !== undefined) {
      events.push({
        at: a.reopenedAt,
        kind: "reopened",
        byUserId: job.publishedBy ?? job.requesterId,
      });
    }
    const overturnedAt = overturnedAtById.get(a.id);
    if (overturnedAt !== undefined) {
      events.push({
        at: overturnedAt,
        kind: "noShowOverturned",
        workerId: a.workerId,
      });
    }
    // Dispute 与返修申请（#3024）：记录 / 申请由调用方按 Assignment 取好
    // 传入（每个 Assignment 至多一条 Dispute、按 id 建索引只是内存查找，
    // 不产生查库）。No-show 申诉记录不算 Dispute 事件。
    const dispute = disputeById.get(a.id);
    if (dispute !== undefined && dispute.kind !== "noShow") {
      events.push(...disputeEvents(dispute, a.disputedAt));
    }
    for (const claim of claimsById.get(a.id) ?? []) {
      events.push(
        ...warrantyEvents(claim, repairsByClaim.get(claim.id) ?? []),
      );
    }
  }
  const jobReopenedAt = job.reopenedAt;
  if (jobReopenedAt !== undefined) {
    // 旧数据兼容（#3318）：每轮时刻落库前只有 job.reopenedAt 一个值；
    // 新旧混合（早几轮旧、最近一轮新）时 job.reopenedAt 等于最后一轮
    // Assignment 的时刻。等于任何 Assignment 的 reopenedAt（按 getTime
    // 比较）就不再重复推，只有旧数据独有的那一轮才在这里补一行。
    const reopenedOnAssignment = assignments.some(
      (a) => a.reopenedAt?.getTime() === jobReopenedAt.getTime(),
    );
    if (!reopenedOnAssignment) {
      // 重新放出的发单方（R5-03）：只有发单方能重新放出
      //（reopenAfterNoShow 的门禁），个人单就是发布人本人。Organization
      // 名下的单任一 Member 都能放出、没有 reopenedBy 字段：路由对
      // Organization 单显示 Organization 名，不用这里的发布人猜成员。
      events.push({
        at: jobReopenedAt,
        kind: "reopened",
        byUserId: job.publishedBy ?? job.requesterId,
      });
    }
  }
  if (job.status === "cancelled") {
    events.push(cancelEvent(job, assignments, ledger, refundOutcomes));
  }
  if (job.status === "expired" && !abandonedAfterStart(job, assignments)) {
    events.push(...expiredEvents(job, ledger, refundOutcomes));
  }
  return events.sort((a, b) => {
    // at 未知的取消（脏数据）不参与时刻排序，固定排最后：取消本来就是
    // 这张单的最后一个事件，只是时刻没记上。
    if (a.at === null || b.at === null) {
      if (a.at === null && b.at === null) {
        return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
      }
      return a.at === null ? 1 : -1;
    }
    const byTime = a.at.getTime() - b.at.getTime();
    if (byTime !== 0) {
      return byTime;
    }
    const seqA = businessSeq.get(a);
    const seqB = businessSeq.get(b);
    if (
      seqA !== undefined &&
      seqB !== undefined &&
      seqA.assignmentId === seqB.assignmentId
    ) {
      return seqA.seq - seqB.seq;
    }
    return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  });
}
