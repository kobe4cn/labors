// Worker 收入页按单列表的资金状态口径（#1706，只读，不写账本）：本人
// 每个 Assignment 一行，给出已锁定 / 待打款 / 转账中 / 已打款四种状态
//（没有「Retention 未到期」，ADR 0004）。
// - 只看本人的 Assignment；放弃和免责退出（withdrawn）不进列表——这类
//   单没有 Job 价格可展示（Call-out Fee 仍计入收入页上方的汇总卡）。
// - 本单条目 = `to === "PAYABLE:<workerId>"` 且 jobId 是这一单的账本条目
//  （不按 memo 过滤：Variation、Dispute 部分裁决都算）。同一 jobId 可能
//   有别的 Worker 的 Assignment，一律按 jobId + workerId 归属。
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
import type { Assignment, Payout, WorkerPayoutLine } from "../core/ports";

export type AssignmentFundStatus = "locked" | "payable" | "inTransfer" | "paid";

export interface AssignmentFundRow {
  jobId: string;
  status: AssignmentFundStatus;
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
 * 按本人 Assignment 算每单的资金状态（纯函数，按传入顺序返回）。
 * 参数形状与收入页 loader 的取数一致（batchLines 是 Worker 自己的掩码
 * 读法，listPayoutLinesForWorker）。
 */
export function workerAssignmentFunds(
  workerId: string,
  assignments: readonly Assignment[],
  ledgerEntries: readonly LedgerEntry[],
  batchLines: readonly WorkerPayoutLine[],
  payouts: readonly Payout[],
): AssignmentFundRow[] {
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

  const payableAccount = `PAYABLE:${workerId}`;
  const seenJobIds = new Set<string>();
  const rows: AssignmentFundRow[] = [];
  for (const assignment of assignments) {
    if (assignment.workerId !== workerId || assignment.status === "withdrawn") {
      continue;
    }
    // 同一 Worker 不会重复接同一 Job（Grab 校验挡下），兜一层去重。
    if (seenJobIds.has(assignment.jobId)) {
      continue;
    }
    seenJobIds.add(assignment.jobId);

    const entries = ledgerEntries.filter(
      (e) => e.to === payableAccount && e.jobId === assignment.jobId,
    );
    if (entries.length === 0) {
      // 没到 Acceptance：钱还在托管里就是已锁定；托管也空了（全额
      // 退款）不出列表。
      if ((snapshot.get(`SECURED:${assignment.jobId}`) ?? 0) > 0) {
        rows.push({ jobId: assignment.jobId, status: "locked" });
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
    rows.push({ jobId: assignment.jobId, status });
  }
  return rows;
}
