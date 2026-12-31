// 建批（#1308，ADR 0015）：runPayout 不调支付网关，按打款计划（planPayout）
// 生成「待转账」批次——有银行账户的 Worker 每人一行，账本记
// `PAYABLE:<w>` → `PAYOUT_PENDING:<w>`（Recovery 扣回照旧先记
// `PAYABLE:<w>` → `RECOVERY:<w>`）；没有银行账户的 Worker 不进批次，
// 应付留在 PAYABLE，下一次批次再纳入。
// 这里只有纯函数：读账本、查银行账户、建批都在 executePayout 的
// exclusive("payout") 锁里做，批次行与账本条目由 savePayoutWithLines
// 同一个事务写入——不能先 appendLedgerEntry 再建批，否则会出现钱停在
// PAYOUT_PENDING 却没有批次行（#1307 验收）。

import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import type {
  NewPayoutBatchLine,
  PayoutBatchLine,
  WorkerBankAccountForPayout,
} from "./ports";
import type { PayoutPlan, PayoutPlanLine } from "./payout-summary";

const PAYABLE_PREFIX = "PAYABLE:";
const PAYOUT_PENDING_PREFIX = "PAYOUT_PENDING:";
const RECOVERY_PREFIX = "RECOVERY:";

/** 打款计划按银行账户拆开的结果（也是 previewPayout 的返回形状）。 */
export interface PayoutPlanSplit {
  /** 可入批的计划行（有银行账户的 Worker），顺序同计划（按 workerId 排序）。 */
  lines: PayoutPlanLine[];
  /** 有应付但没有银行账户的 Worker：不进批次，应付留在 PAYABLE。 */
  missingBankAccount: string[];
}

/**
 * 打款计划按银行账户拆开（ADR 0015）。previewPayout 与 executePayout
 * 共用这一个函数，预览里能入批的 Worker 就是随后建批的 Worker。
 * 只看有没有账户（userId），不读账号：预览传普通读取的结果，不解密。
 */
export function splitPayoutPlan(
  plan: PayoutPlan,
  accounts: readonly { userId: string }[],
): PayoutPlanSplit {
  const withAccount = new Set(accounts.map((account) => account.userId));
  const lines: PayoutPlanLine[] = [];
  const missingBankAccount: string[] = [];
  for (const line of plan.lines) {
    if (withAccount.has(line.workerId)) {
      lines.push(line);
    } else {
      missingBankAccount.push(line.workerId);
    }
  }
  return { lines, missingBankAccount };
}

/**
 * 已被 pending / paid 批次行覆盖的 PAYABLE 条目 id。存储层不防同一
 * 条目进两批（payable_entry_ids 是 jsonb；failed 行的条目要能重新
 * 入批，做不了唯一约束），所以建批前由 core 去掉；failed 行的钱已
 * 退回 PAYABLE（#1311），它的条目不算已覆盖。
 */
export function coveredPayableEntryIds(
  existingLines: readonly PayoutBatchLine[],
): Set<string> {
  const covered = new Set<string>();
  for (const line of existingLines) {
    if (line.status === "failed") {
      continue;
    }
    for (const id of line.payableEntryIds) {
      covered.add(id);
    }
  }
  return covered;
}

/**
 * 冲回分录：钱退回 PAYABLE——转账失败从 `PAYOUT_PENDING:<w>` 退回
 * （memo "Payout failed"），Recovery 冲回从 `RECOVERY:<w>` 退回
 *（memo "Recovery reversal"，#1311）。按 from 前缀识别，不按 memo。
 */
function isPayoutReversalEntry(entry: LedgerEntry): boolean {
  return (
    entry.from.startsWith(PAYOUT_PENDING_PREFIX) ||
    entry.from.startsWith(RECOVERY_PREFIX)
  );
}

/**
 * 按 Worker 列出「本批将覆盖的 PAYABLE 入账条目 id」（#3329）：该 Worker
 * 所有 `to === "PAYABLE:<w>"` 的条目，去掉已在 pending / paid 行里的
 * （账本顺序）。draftPayoutBatch 建批行用这一个函数，冲回分录也随下一批
 * 重新覆盖（#1311）。workerIds 里的每个人都有一条目（可能为空数组）；
 * 名单外的 Worker 的条目不收。常数次遍历，不对每个 Worker 各扫一遍账本。
 */
export function uncoveredPayableEntryIds(
  workerIds: readonly string[],
  ledgerEntries: readonly LedgerEntry[],
  existingLines: readonly PayoutBatchLine[],
): Map<string, string[]> {
  const covered = coveredPayableEntryIds(existingLines);
  const idsByWorker = new Map<string, string[]>();
  for (const workerId of workerIds) {
    idsByWorker.set(workerId, []);
  }
  for (const entry of ledgerEntries) {
    if (!entry.to.startsWith(PAYABLE_PREFIX) || covered.has(entry.id)) {
      continue;
    }
    const ids = idsByWorker.get(entry.to.slice(PAYABLE_PREFIX.length));
    if (ids !== undefined) {
      ids.push(entry.id);
    }
  }
  return idsByWorker;
}

/**
 * 按 Worker 数「确认弹窗笔数」（#3329，POUT-006）：uncoveredPayableEntryIds
 * 的结果里去掉冲回分录后计数——冲回只是这个 Worker 已有的钱退回 PAYABLE
 *（#1311），不是新收入；不计的话一笔 120、失败一次后笔数会虚成 2。
 * 建批行的 payableEntryIds 仍按 uncoveredPayableEntryIds（冲回要随下一批
 * 重新覆盖），笔数与它不再同口径。workerIds 里的每个 Worker 都有一个计数
 *（可能为 0）；名单外的 Worker 不收。常数次遍历，不对每个 Worker 各扫
 * 一遍账本。
 */
export function payableIncomeEntryCounts(
  workerIds: readonly string[],
  ledgerEntries: readonly LedgerEntry[],
  existingLines: readonly PayoutBatchLine[],
): Map<string, number> {
  const covered = coveredPayableEntryIds(existingLines);
  const counts = new Map<string, number>();
  for (const workerId of workerIds) {
    counts.set(workerId, 0);
  }
  for (const entry of ledgerEntries) {
    if (
      !entry.to.startsWith(PAYABLE_PREFIX) ||
      covered.has(entry.id) ||
      isPayoutReversalEntry(entry)
    ) {
      continue;
    }
    const workerId = entry.to.slice(PAYABLE_PREFIX.length);
    const count = counts.get(workerId);
    if (count !== undefined) {
      counts.set(workerId, count + 1);
    }
  }
  return counts;
}

/** 打款预览的一行（#3329）：计划行另带「笔数」，给确认弹窗的工人明细表。 */
export type PayoutPreviewLine = PayoutPlanLine & {
  /** 确认弹窗的「笔数」（POUT-006）：本批将覆盖的收入分录数（Job 收入、
   *  Bonus 等；转账失败冲回与 Recovery 冲回不计）。 */
  entryCount: number;
};

/**
 * 按可入批的计划行生成批次行（NewPayoutBatchLine，状态、行号由
 * Repository 分配）与账本条目，全部用建批时刻 at。金额仍按余额
 * （计划行），不从条目求和：payableEntryIds 只是「这一行覆盖了哪些
 * PAYABLE 入账条目」（uncoveredPayableEntryIds，账本顺序）。户名与账号
 * 取自银行账户，是建批那一刻的快照，不随后续改绑变化（#24）。账号是
 * 解密后的完整账号：accounts 只能来自 listWorkerBankAccountsForPayout
 *（ADR 0015，唯一解密入口）；普通读取（get / list）的结果是给页面用的，
 * 不要传进来。
 */
export function draftPayoutBatch(input: {
  at: Date;
  /** splitPayoutPlan(...).lines。 */
  planLines: readonly PayoutPlanLine[];
  /** listWorkerBankAccountsForPayout() 的结果（完整账号）。 */
  accounts: readonly WorkerBankAccountForPayout[];
  ledgerEntries: readonly LedgerEntry[];
  /** 已有的全部批次行（Repository.listPayoutLines()）。 */
  existingLines: readonly PayoutBatchLine[];
}): { lines: NewPayoutBatchLine[]; entries: NewLedgerEntry[] } {
  const { at } = input;
  const accountOf = new Map(
    input.accounts.map((account) => [account.userId, account]),
  );
  const payableEntryIds = uncoveredPayableEntryIds(
    input.planLines.map((planLine) => planLine.workerId),
    input.ledgerEntries,
    input.existingLines,
  );

  const lines: NewPayoutBatchLine[] = [];
  const entries: NewLedgerEntry[] = [];
  for (const planLine of input.planLines) {
    const { workerId } = planLine;
    const account = accountOf.get(workerId);
    // 可入批的行按定义都有账户；这里再挡一次，缺账户的 Worker 绝不记账。
    if (account === undefined) {
      continue;
    }
    if (planLine.recovered > 0) {
      entries.push({
        at,
        from: `PAYABLE:${workerId}`,
        to: `RECOVERY:${workerId}`,
        amount: planLine.recovered,
        memo: "Recovery",
      });
    }
    entries.push({
      at,
      from: `PAYABLE:${workerId}`,
      to: `PAYOUT_PENDING:${workerId}`,
      amount: planLine.amount,
      memo: "Payout",
    });
    lines.push({
      workerId,
      amount: planLine.amount,
      recovered: planLine.recovered,
      accountName: account.accountName,
      accountNumber: account.accountNumber,
      payableEntryIds: payableEntryIds.get(workerId) ?? [],
    });
  }
  return { lines, entries };
}
