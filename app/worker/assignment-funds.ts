// Worker 收入页按单列表的资金状态与金额口径（#1706、#2811，只读，不写
// 账本）：本人每个 Assignment 一行，给出已锁定 / 待打款 / 转账中 / 已打款
// 四种状态（没有「Retention 未到期」，ADR 0004）。
// - 只看本人的 Assignment；放弃和免责退出（withdrawn）只有拿到
//   Call-out Fee（#2811）才出一行，金额就是这笔费；没有 Call-out Fee
//   的 withdrawn 单不进列表（开工前放弃、Job 没关托管还在的也不出，
//   不借「没条目即锁定」的分支；Call-out Fee 等仍计入收入页上方的
//   汇总卡）。
// - 本单条目 = `to === "PAYABLE:<workerId>"` 且 jobId 是这一单的账本条目
//  （不按 memo 过滤：Variation、Dispute 部分裁决都算）。同一 jobId 可能
//   有别的 Worker 的 Assignment，一律按 jobId + workerId 归属。
// - 每行的 amount 是这一单本人实际进账（#2811）：有本人 PAYABLE 条目时
//   是条目之和；已锁定时是 Job 价格 + 已批准 Variation。breakdown 分项
//   （Job 价格、Variation、Call-out Fee、返修费、Dispute 裁决、其他
//   调整）之和恒等于 amount：Job 价格与 Variation 只认 memo "Acceptance"
//   的条目（ADR 0018：job.price 是改价后的现价），Call-out Fee 只认
//   memo "Call-out Fee"（app/core/call-out-settlement.ts），返修费只认
//   from GUARANTEE 的条目（#3446，质保返修改派，app/core/
//   warranty-claim.ts confirmAssignedRepair），Dispute 裁决只认 memo 以
//   "Dispute: " 开头的条目（app/core/dispute.ts），差额落到「其他调整」。
//   memo 只在服务端分类用（含 claimId 与 Worker id），不随行下发。
//   Recovery 扣回在打款批次层面扣（planPayout），不进按单分项。
// - 返修费收给的新 Worker 在原单上没有本人的 Assignment（或只有不拿
//   Call-out Fee 的 withdrawn 记录）时（#3446）：遍历完本人 Assignment
//   后按 jobId 补一行返修费，金额与分项只有这笔费——否则整笔漏掉、
//   各行之和就对不上汇总卡的待打款。同一 jobId 只出一行（页面按 jobId
//   作行键）。
// - 没有本单条目：`SECURED:<jobId>` 余额 > 0 → 已锁定；为 0（例如
//   Dispute 全额退给 Requester）→ 这一单不出列表。
// - 每条条目依次判断：先看老批次（#1307 之前调网关建的批次，明细在
//   jsonb lines、没有批次行）——条目时间不晚于本人最近一次老批次就是
//   已打款，老批次规则优先于批次行（#1314 sandcastle:decided）；再看
//   paid / pending 批次行的 payableEntryIds；都不在则是待打款（failed
//   行不算，钱已退回 PAYABLE，所以失败行的条目回到待打款）。
// - 一单多条条目取进度最落后的（payable < inTransfer < paid 取最小）：
//   只要还有钱没到账就不显示已打款（#1314 sandcastle:decided 第 2 项）。
// pending / paid 的条目集合在本模块算：core/payout-batch.ts 的
// coveredPayableEntryIds 参数要求 accountName/accountNumber、且不分
// pending / paid，不合这里的形状；打款建批逻辑不改。
import { balances, type LedgerEntry } from "../core/ledger";
import type { Cents } from "../core/money";
import { workerPayableOnAcceptance } from "../core/payable";
import type { Assignment, Job, Payout, WorkerPayoutLine } from "../core/ports";

export type AssignmentFundStatus = "locked" | "payable" | "inTransfer" | "paid";

/**
 * 分项的展示顺序（#2811、#3446；收入页按单列表与 Assignment 详情页的
 * 实得金额卡 #3735 共用）：非 0 的分项按这个顺序逐行列出，返修费、
 * Dispute 裁决排在「其他调整」之前。
 */
export const BREAKDOWN_KEYS = [
  "jobPrice",
  "variation",
  "callOutFee",
  "repairFee",
  "dispute",
  "other",
] as const;

/** 该行金额的分项（#2811、#3446）：之和恒等于同一行的 amount。 */
export interface AssignmentFundBreakdown {
  /** Job 价格：有 Acceptance 条目时等于 Job 现价（ADR 0018）。 */
  jobPrice: Cents;
  /** Variation：Acceptance 金额 − Job 价格（已批准的加价）。 */
  variation: Cents;
  /** memo "Call-out Fee" 的条目之和。 */
  callOutFee: Cents;
  /** 返修费（#3446）：质保返修改派后 Guarantee 出资付给新 Worker 的
   *  条目（from GUARANTEE，memo 含 claimId，只用于分类、不下发）。 */
  repairFee: Cents;
  /** Dispute 裁决（#3446）：memo 以 "Dispute: " 开头的条目之和（拆分
   *  份额与全额给 Worker）。 */
  dispute: Cents;
  /** 其他调整：amount − 前五项。 */
  other: Cents;
}

export interface AssignmentFundRow {
  jobId: string;
  status: AssignmentFundStatus;
  /** 该单本人实际进账：本人 PAYABLE 条目之和；已锁定时是价格 + 已批准 Variation。 */
  amount: Cents;
  breakdown: AssignmentFundBreakdown;
}

/**
 * 本人这一单实拿的 Call-out Fee（#3027）：按账本实付求和（memo 精确等于
 * "Call-out Fee" 的本人 PAYABLE 分录，口径同上面的 breakdown 分项），不按
 * 费率重算——取消后 Assignment 已 withdrawn，postGrabCancelSplit 的
 * status 守卫挡住重算路径。收入页（#2811）与 Assignment 详情页（#3027）
 * 共用这一个函数，两处金额不会分叉。
 */
export function workerCallOutFeeOnJob(
  workerId: string,
  jobId: string,
  ledgerEntries: readonly LedgerEntry[],
): Cents {
  const payableAccount = `PAYABLE:${workerId}`;
  return ledgerEntries
    .filter(
      (entry) =>
        entry.to === payableAccount &&
        entry.jobId === jobId &&
        entry.memo === "Call-out Fee",
    )
    .reduce((total, entry) => total + entry.amount, 0);
}

/** 进度排序：越小越落后；多条条目取最小（最落后的）。locked 不参与。 */
const ADVANCEMENT: Record<"payable" | "inTransfer" | "paid", number> = {
  payable: 0,
  inTransfer: 1,
  paid: 2,
};

/** 单条账本条目的进度：老批次规则优先，再看 paid / pending 批次行，
 *  都不在则是待打款（failed 行不算，钱已退回 PAYABLE）。 */
function entryFundStatus(
  entry: LedgerEntry,
  workerId: string,
  covered: { pending: Set<string>; paid: Set<string> },
  legacyPayoutAt: Date | undefined,
): "payable" | "inTransfer" | "paid" {
  if (
    legacyPayoutAt !== undefined &&
    entry.at.getTime() <= legacyPayoutAt.getTime()
  ) {
    // 老批次规则优先：老批次之前的条目即使进了新批次的 pending 行
    // 也按已打款。
    return "paid";
  }
  if (covered.paid.has(entry.id)) {
    return "paid";
  }
  if (covered.pending.has(entry.id)) {
    return "inTransfer";
  }
  return "payable";
}

/**
 * 按本人 Assignment 算每单的资金状态与金额（纯函数，按传入顺序返回）。
 * 参数形状与收入页 loader 的取数一致（batchLines 是 Worker 自己的掩码
 * 读法，listPayoutLinesForWorker）；jobs 用于算锁定行的价格分项，Job
 * 不在列表里的锁定行不出（loader 同样按 Job 兜一层）。
 */
export function workerAssignmentFunds(
  workerId: string,
  assignments: readonly Assignment[],
  ledgerEntries: readonly LedgerEntry[],
  batchLines: readonly WorkerPayoutLine[],
  payouts: readonly Payout[],
  jobs: readonly Pick<Job, "id" | "price">[],
): AssignmentFundRow[] {
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const snapshot = balances(ledgerEntries);
  const covered = {
    pending: new Set<string>(),
    paid: new Set<string>(),
  };
  for (const batchLine of batchLines) {
    if (batchLine.workerId !== workerId || batchLine.status === "failed") {
      continue;
    }
    for (const entryId of batchLine.payableEntryIds) {
      covered[batchLine.status].add(entryId);
    }
  }
  // 老批次只有 jsonb lines、新批次的 lines 是空数组，按它识别（与
  // app/core/reconciliation.ts 的老批次口径一致），取本人最近一次的 at。
  let legacyPayoutAt: Date | undefined;
  for (const payout of payouts) {
    if (!payout.lines.some((l) => l.workerId === workerId)) {
      continue;
    }
    if (legacyPayoutAt === undefined || payout.at > legacyPayoutAt) {
      legacyPayoutAt = payout.at;
    }
  }

  const sumEntries = (entries: readonly LedgerEntry[]): Cents =>
    entries.reduce((total, entry) => total + entry.amount, 0);

  const payableAccount = `PAYABLE:${workerId}`;
  const seenJobIds = new Set<string>();
  const rows: AssignmentFundRow[] = [];
  // 返修费条目（#3446）：from GUARANTEE 的本人 PAYABLE 入账、jobId 是
  // 原单（质保返修改派，app/core/warranty-claim.ts confirmAssignedRepair）。
  // 本人 Assignment 的行里先按条目拆出；遍历完后仍未归行的 jobId 补一行。
  const repairFeeEntriesByJob = new Map<string, LedgerEntry[]>();
  for (const entry of ledgerEntries) {
    if (
      entry.to === payableAccount &&
      entry.from === "GUARANTEE" &&
      entry.jobId !== undefined
    ) {
      const existing = repairFeeEntriesByJob.get(entry.jobId);
      if (existing === undefined) {
        repairFeeEntriesByJob.set(entry.jobId, [entry]);
      } else {
        existing.push(entry);
      }
    }
  }
  const repairFeeAndDisputeOf = (
    entries: readonly LedgerEntry[],
  ): { repairFee: Cents; dispute: Cents } => ({
    repairFee: sumEntries(entries.filter((entry) => entry.from === "GUARANTEE")),
    dispute: sumEntries(
      entries.filter((entry) => entry.memo.startsWith("Dispute: ")),
    ),
  });
  for (const assignment of assignments) {
    if (assignment.workerId !== workerId) {
      continue;
    }
    const jobId = assignment.jobId;
    const entries = ledgerEntries.filter(
      (e) => e.to === payableAccount && e.jobId === jobId,
    );
    // withdrawn（放弃、免责退出）只有拿到 Call-out Fee 才出一行（#2811）：
    // 金额以条目为准（Call-out Fee 之外还有返修费、Dispute 裁决时按
    // #3446 拆出对应分项）。检查必须挡在「没条目即锁定」分支之前——
    // 开工前放弃的单没有条目、Job 没关托管还在，不能借锁定分支出行。
    // 没有 Call-out Fee 的 withdrawn 不出行、也不占同一 Job 的去重位
    // （换人后接手人的 Assignment 照常出行；返修费由补行逻辑兜住）。
    if (assignment.status === "withdrawn") {
      const callOutFee = workerCallOutFeeOnJob(workerId, jobId, ledgerEntries);
      if (callOutFee === 0) {
        continue;
      }
      const status = entries
        .map((entry) =>
          entryFundStatus(entry, workerId, covered, legacyPayoutAt),
        )
        .reduce((worst, next) =>
          ADVANCEMENT[next] < ADVANCEMENT[worst] ? next : worst,
        );
      const amount = sumEntries(entries);
      const { repairFee, dispute } = repairFeeAndDisputeOf(entries);
      rows.push({
        jobId,
        status,
        amount,
        breakdown: {
          jobPrice: 0,
          variation: 0,
          callOutFee,
          repairFee,
          dispute,
          other: amount - callOutFee - repairFee - dispute,
        },
      });
      seenJobIds.add(jobId);
      continue;
    }
    // 同一 Worker 不会重复接同一 Job（Grab 校验挡下），兜一层去重。
    if (seenJobIds.has(jobId)) {
      continue;
    }
    seenJobIds.add(jobId);
    if (entries.length === 0) {
      // 没到 Acceptance：钱还在托管里就是已锁定（金额 = 价格 + 已批准
      // Variation）；托管也空了（全额退款）不出列表。Job 不在传入列表
      // 里算不出金额，这行不出。
      const job = jobById.get(jobId);
      if ((snapshot.get(`SECURED:${jobId}`) ?? 0) > 0 && job !== undefined) {
        const amount = workerPayableOnAcceptance(
          job.price,
          assignment.variations,
        );
        rows.push({
          jobId,
          status: "locked",
          amount,
          breakdown: {
            jobPrice: job.price,
            variation: amount - job.price,
            callOutFee: 0,
            repairFee: 0,
            dispute: 0,
            other: 0,
          },
        });
      }
      continue;
    }
    // 每条条目各自的进度，取最落后的（#1314：只要还有钱没到账就不显示
    // 已打款）。entries 非空，reduce 从第一条起取较小者，不需要哨兵初值。
    const status = entries
      .map((entry) =>
        entryFundStatus(entry, workerId, covered, legacyPayoutAt),
      )
      .reduce((worst, next) =>
        ADVANCEMENT[next] < ADVANCEMENT[worst] ? next : worst,
      );
    const amount = sumEntries(entries);
    const callOutFee = workerCallOutFeeOnJob(workerId, jobId, ledgerEntries);
    const { repairFee, dispute } = repairFeeAndDisputeOf(entries);
    // Job 价格与 Variation 只认 Acceptance 条目：acceptance 后 SECURED
    // 全额转 PAYABLE（app/core/marketplace/shared.ts completeAcceptance）。
    const hasAcceptance = entries.some((entry) => entry.memo === "Acceptance");
    const job = jobById.get(jobId);
    let jobPrice: Cents = 0;
    let variation: Cents = 0;
    if (hasAcceptance && job !== undefined) {
      jobPrice = job.price;
      variation =
        workerPayableOnAcceptance(job.price, assignment.variations) - jobPrice;
    }
    rows.push({
      jobId,
      status,
      amount,
      breakdown: {
        jobPrice,
        variation,
        callOutFee,
        repairFee,
        dispute,
        other: amount - jobPrice - variation - callOutFee - repairFee - dispute,
      },
    });
  }
  // 遍历完本人 Assignment（#3446）：本人 PAYABLE 上仍未归行的返修费
  //（原单上没有本人的 Assignment，或只有不拿 Call-out Fee 的 withdrawn
  // 记录）按 jobId 补一行，金额与分项只有返修费；状态按这些条目走的
  // 批次行取最落后。Job 不在传入列表里时不出（loader 同样按 Job 兜
  // 一层，同锁定行口径）；已出的行不重复出（页面按 jobId 作行键）。
  for (const [jobId, entries] of repairFeeEntriesByJob) {
    if (seenJobIds.has(jobId)) {
      continue;
    }
    const job = jobById.get(jobId);
    if (job === undefined) {
      continue;
    }
    seenJobIds.add(jobId);
    const repairFee = sumEntries(entries);
    const status = entries
      .map((entry) =>
        entryFundStatus(entry, workerId, covered, legacyPayoutAt),
      )
      .reduce((worst, next) =>
        ADVANCEMENT[next] < ADVANCEMENT[worst] ? next : worst,
      );
    rows.push({
      jobId,
      status,
      amount: repairFee,
      breakdown: {
        jobPrice: 0,
        variation: 0,
        callOutFee: 0,
        repairFee,
        dispute: 0,
        other: 0,
      },
    });
  }
  return rows;
}
