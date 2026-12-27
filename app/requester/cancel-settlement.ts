// Grab 后取消的金额视图（#893，#783 拆 8b-1）：从账本分录算出详情页
// 「取消后的金额」卡要显示的数字。只按 memo 精确匹配 callOutSettlement
// （app/core/call-out-settlement.ts）写的两种分录；Abandonment 写的
// "Refund Secured Amount (Abandonment)" 与 Grab 前退款的
// "Refund Secured Amount" / "Refund Service Fee" 都不会匹配进来，所以
// 调用方必须先确认这是「Grab 后被取消」（本单还有未放弃的
// Assignment）再用本函数。免责退出（#963 起 Job 在同一事务里也转
// cancelled，Assignment 停在 withdrawn）与 Requester 的 Grab 后取消
// 满足同一前提，都走这里，账本里写的都是 callOutSettlement 的两种
// 分录。
import type { LedgerEntry } from "../core/ledger";
import type { Cents } from "../core/money";
import type { Assignment, Job } from "../core/ports";
import {
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "../core/abandonment-variation-refund";

/** 退款卡一行的金额与对应退款分录的 id（#1872）。分录查不到时 id 是
 *  undefined（金额仍有值），#1852 部分 4 按网关结果对账时没有分录可指。 */
export interface RefundCardLine {
  readonly cents: Cents;
  readonly ledgerEntryId: string | undefined;
}

/** Grab 后取消的展示金额：退回的 Job 价格与付给 Worker 的 Call-out Fee。
 * Service Fee（不退）由调用方从 row.serviceFeeCents（账本 FEE 净额）
 * 取，不在这里算。refundLines 是退回的每一笔（#1876）：金额口径与
 * refundCents 相同，带分录 id 供详情页按网关结果显示处理中（#1852
 * 拆 5）。 */
export interface PostGrabCancelAmounts {
  readonly refundCents: Cents;
  readonly callOutFeeCents: Cents;
  readonly refundLines: readonly RefundCardLine[];
}

/**
 * 本 Job 账本里 `SECURED:<jobId>` 的退回与 Call-out Fee 合计：memo
 * 精确等于 "Refund"（to 以 `REQUESTER:` 开头）与 "Call-out Fee"（to
 * 以 `PAYABLE:` 开头）的分录各加总。金额为 0 的那笔账本里本来就不写
 * （callOutSettlementEntries 的约定），没有分录时结果是 0。退回的每条
 * 分录各成一行（refundLines，#1876），顺序照账本数组。
 */
export function postGrabCancelAmounts(
  jobId: string,
  ledger: readonly LedgerEntry[],
): PostGrabCancelAmounts {
  const securedAccount = `SECURED:${jobId}`;
  let refundCents = 0;
  let callOutFeeCents = 0;
  const refundLines: RefundCardLine[] = [];
  for (const entry of ledger) {
    if (entry.jobId !== jobId || entry.from !== securedAccount) {
      continue;
    }
    if (entry.memo === "Refund" && entry.to.startsWith("REQUESTER:")) {
      refundCents += entry.amount;
      refundLines.push({ cents: entry.amount, ledgerEntryId: entry.id });
    } else if (
      entry.memo === "Call-out Fee" &&
      entry.to.startsWith("PAYABLE:")
    ) {
      callOutFeeCents += entry.amount;
    }
  }
  return { refundCents, callOutFeeCents, refundLines };
}

/** 到点过期的展示金额：整单退回的 Job 价格、Service Fee 与支付手续费
 * 各一行（支付手续费随整单退款一起退，ADR 0033，#2996）。 */
export interface ExpiredRefundAmounts {
  readonly jobPriceCents: Cents;
  readonly serviceFeeCents: Cents;
  readonly paymentFeeCents: Cents;
}

/**
 * 本 Job 账本里 memo 精确等于 "Refund Secured Amount" / "Refund Service
 * Fee" / "Refund Payment Fee" 的各最后一条的金额（#1574；退款的 memo 见
 * app/core/job-refund.ts 的 refundEntriesForJob）。取最后一条、不加总：
 * 降价也写这两种分录（先退价差，app/core/marketplace/jobs.ts 的
 * changeJobPrice），最后一条才是过期整单退的那笔；顺序按账本数组的
 * 顺序（PG 按 seq 排，FakeClock 不走时 at 相同，不能按 at 比）。没有
 * "Refund Secured Amount"（没托管过就不退）时返回 null，页面不显示
 * 退款卡；Service Fee / 支付手续费那条没有时是 0（旧单没有支付手续费
 * 退款分录）。
 *
 * 调用方必须先确认这是「没人抢、到点过期」的单：开工后 Abandonment
 * 过期的单 Service Fee 不退（ADR 0004），不该显示这张卡；放弃写的那条
 * 分录 memo 是 "Refund Secured Amount (Abandonment)"，但降过价的单账本
 * 里另有降价写的同 memo 分录，所以不能只靠 memo 精确匹配排除。
 * （#1872 起这个前提由 refundCardAmounts 判定，本函数只管从账本取数。）
 */
export function expiredRefundAmounts(
  jobId: string,
  ledger: readonly LedgerEntry[],
): ExpiredRefundAmounts | null {
  const secured = lastRefundEntry(jobId, ledger, "Refund Secured Amount");
  if (secured === undefined) {
    return null;
  }
  return {
    jobPriceCents: secured.amount,
    serviceFeeCents:
      lastRefundEntry(jobId, ledger, "Refund Service Fee")?.amount ?? 0,
    paymentFeeCents:
      lastRefundEntry(jobId, ledger, "Refund Payment Fee")?.amount ?? 0,
  };
}

/** 本 Job 账本里 memo 精确等于 memo 的最后一条分录；没有时 undefined。 */
function lastRefundEntry(
  jobId: string,
  ledger: readonly LedgerEntry[],
  memo: string,
): LedgerEntry | undefined {
  return ledger
    .filter((entry) => entry.jobId === jobId && entry.memo === memo)
    .at(-1);
}

/** 开工后放弃（Abandonment，#631）：withdrawn 且 abandonedAt 落在时间窗
 *  开始之后。开工前放弃的 Assignment（#631 起）也是 withdrawn +
 *  abandonedAt，不算；在岗的（不是 withdrawn）和别的单的都不算。过期单
 *  靠它区分「Service Fee 不退」（ADR 0004）的那种过期。 */
export function abandonedAfterStart(
  job: Pick<Job, "id" | "timeWindow">,
  assignments: readonly Assignment[],
): boolean {
  return assignments.some(
    (a) =>
      a.jobId === job.id &&
      a.status === "withdrawn" &&
      a.abandonedAt !== undefined &&
      a.abandonedAt >= job.timeWindow.start,
  );
}

/**
 * 开工后放弃（Abandonment）的退款分录（#1876）：from 本单托管、to 以
 * `REQUESTER:` 开头、memo **完整等于** "Refund Secured Amount
 * (Abandonment)" 的最后一条（同 lastRefundEntry 取最后一条的口径）。
 * 降价写的分录 memo 是 "Refund Secured Amount"，Grab 后取消写的是
 * "Refund"，按精确匹配都不会混进来；金额与分录 id 供详情页按网关结果
 * 显示退款处理中（#1852 拆 5）。没有这条分录（开工前放弃、托管净额为 0）
 * 返回 null；调用方先用 abandonedAfterStart 确认这是开工后放弃的单。
 */
export function abandonmentRefundLine(
  jobId: string,
  ledger: readonly LedgerEntry[],
): RefundCardLine | null {
  const securedAccount = `SECURED:${jobId}`;
  const entry = ledger
    .filter(
      (candidate) =>
        candidate.jobId === jobId &&
        candidate.from === securedAccount &&
        candidate.to.startsWith("REQUESTER:") &&
        candidate.memo === "Refund Secured Amount (Abandonment)",
    )
    .at(-1);
  return entry === undefined
    ? null
    : { cents: entry.amount, ledgerEntryId: entry.id };
}

/** 开始前放弃退回的 Variation 三项（#3049）：一次放弃一组，at 是放弃
 *  时刻（与 Assignment.abandonedAt 同一个 now，见 marketplace/assignments
 *  的 abandon）。某项为 0 时 #3048 不写分录，对应行是 null；页面不显示
 *  该行。 */
export interface AbandonmentVariationRefundGroup {
  readonly at: Date;
  readonly amount: RefundCardLine | null;
  readonly serviceFee: RefundCardLine | null;
  readonly paymentFee: RefundCardLine | null;
}

/**
 * 本 Job 账本里开始前放弃退回的 Variation 三项（#3049、#3015 拆 2/4）：
 * 只取本 Job、memo **精确等于** abandonment-variation-refund 的三个
 * Abandonment memo 的分录（"Refund" / "Refund Secured Amount" 等取消与
 * 降价退款、开工后放弃的 "Refund Secured Amount (Abandonment)" 都不是
 * 精确匹配，不会混进来）。按分录 at 分组（#3048 每次放弃用同一个 now
 * 写三条），组按 at 升序；同一时刻同 memo 出现多条时取最后一条（口径同
 * abandonmentRefundLine 的 .at(-1)，写侧每次放弃每项至多一条）。
 */
export function abandonmentVariationRefundGroups(
  jobId: string,
  ledger: readonly LedgerEntry[],
): AbandonmentVariationRefundGroup[] {
  const memoByLine = [
    { memo: ABANDONMENT_VARIATION_MEMO, line: "amount" as const },
    { memo: ABANDONMENT_VARIATION_SERVICE_FEE_MEMO, line: "serviceFee" as const },
    { memo: ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO, line: "paymentFee" as const },
  ];
  const entriesByAt = new Map<
    number,
    Partial<Record<"amount" | "serviceFee" | "paymentFee", LedgerEntry>>
  >();
  for (const candidate of ledger) {
    if (candidate.jobId !== jobId) {
      continue;
    }
    const line = memoByLine.find(
      ({ memo }) => candidate.memo === memo,
    )?.line;
    if (line === undefined) {
      continue;
    }
    const at = candidate.at.getTime();
    const group = entriesByAt.get(at) ?? {};
    group[line] = candidate;
    entriesByAt.set(at, group);
  }
  return [...entriesByAt.entries()]
    .sort(([a], [b]) => a - b)
    .map(([at, lines]) => {
      const toLine = (entry: LedgerEntry | undefined): RefundCardLine | null =>
        entry === undefined
          ? null
          : { cents: entry.amount, ledgerEntryId: entry.id };
      return {
        at: new Date(at),
        amount: toLine(lines.amount),
        serviceFee: toLine(lines.serviceFee),
        paymentFee: toLine(lines.paymentFee),
      };
    });
}

/** 详情页「Refunded」区与 My jobs 列表两格共用的口径（#1872）：已取消、
 *  已过期的单显示当初付的 Job price、Service Fee 与支付手续费。 */
export interface RefundCardAmounts {
  readonly jobPrice: RefundCardLine;
  readonly serviceFee: RefundCardLine;
  readonly paymentFee: RefundCardLine;
}

/**
 * 退款卡的金额与分录 id（#1872）：Grab 前取消与「没人抢、到点过期」
 *（含开工前放弃回 open 再过期的）返回三行——Job 价格、Service Fee 与
 * 支付手续费（支付手续费随整单退款一起退，ADR 0033，#2996），其余——
 * Grab 后取消（有未放弃的 Assignment，Service Fee 不退，ADR 0004）、
 * 开工后放弃而过期（abandonedAfterStart）、还没记账的状态——返回 null，
 * 调用方维持自己原来的算法。分录 id 是 ledger_entries.id，供 #1852
 * 部分 4 按网关结果对账。
 *
 * Grab 前取消：Job 价格显示取消时的价（Core 保证托管净额等于 price，
 * 详情页一直显示 job.price），id 指向账本里整单退回的那条（降过价的单
 * 是最后一条，金额恰等于当前价）；Service Fee 同 expiredRefundAmounts。
 * 过期：金额与 id 都取自账本（expiredRefundAmounts 口径），没有
 * "Refund Secured Amount"（没托管过就不退）时是 null。支付手续费那条
 * 分录没有时（旧单，#2996）金额是 0、id 为 undefined——页面按三格
 * 全 0 不显示这一行。
 */
export function refundCardAmounts(
  job: Pick<Job, "id" | "status" | "price" | "timeWindow">,
  assignments: readonly Assignment[],
  ledger: readonly LedgerEntry[],
): RefundCardAmounts | null {
  // 与详情页找未放弃 Assignment 的方法一致（job-rows、cancelJob 同）：
  // 有未放弃的就是 Grab 后取消，Job 已 cancelled 也不显示整单退款卡。
  // 已判 No-show 的行不算当前 Assignment（#2603）：那笔取消走的是
  // 全额退款（含 Service Fee 与支付手续费，ADR 0022 / 0033），写的是
  // refundEntriesForJob 的三种分录，取消后照 Grab 前取消显示同一张
  // 三行全退卡。
  const hasActiveAssignment = assignments.some(
    (a) =>
      a.jobId === job.id &&
      a.abandonedAt === undefined &&
      a.noShowAt === undefined,
  );
  const secured = lastRefundEntry(job.id, ledger, "Refund Secured Amount");
  const fee = lastRefundEntry(job.id, ledger, "Refund Service Fee");
  const paymentFee = lastRefundEntry(job.id, ledger, "Refund Payment Fee");
  const paymentFeeLine: RefundCardLine = {
    cents: paymentFee?.amount ?? 0,
    ledgerEntryId: paymentFee?.id,
  };
  if (job.status === "cancelled" && !hasActiveAssignment) {
    return {
      jobPrice: { cents: job.price, ledgerEntryId: secured?.id },
      serviceFee: { cents: fee?.amount ?? 0, ledgerEntryId: fee?.id },
      paymentFee: paymentFeeLine,
    };
  }
  if (job.status === "expired" && !abandonedAfterStart(job, assignments)) {
    if (secured === undefined) {
      return null;
    }
    return {
      jobPrice: { cents: secured.amount, ledgerEntryId: secured.id },
      serviceFee: { cents: fee?.amount ?? 0, ledgerEntryId: fee?.id },
      paymentFee: paymentFeeLine,
    };
  }
  return null;
}
