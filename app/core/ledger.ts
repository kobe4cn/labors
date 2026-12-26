import type { Cents } from "./money";

/**
 * 复式账本条目：每条描述一笔从一个账户到另一个账户的转账，
 * 因此所有账户余额之和恒为 0（见 balances）。
 *
 * 账户名约定（沿用 prototype/assignment-ledger 的思路）：
 * - `REQUESTER:<userId>`：Requester 已付出的钱
 * - `SECURED:<jobId>`：平台托管、锁定给某个 Job 的 Secured Amount
 * - `FEE`：平台收取的 Service Fee
 * - `PAYMENT_FEE`：平台代收的支付手续费（#2959，与 `FEE` 分开记，ADR 0033）；
 *   首次付款结算时由 `REQUESTER:<userId>` 转入，为 0 不写（平台承担）
 * - `PAYABLE:<workerId>`：Worker 应付，Acceptance 时由 `SECURED:<jobId>` 全额转入（不扣 Retention，ADR 0004）
 * - `PAYOUT_PENDING:<workerId>`：待转账（#1308，ADR 0015）。runPayout 建批时
 *   由 `PAYABLE:<workerId>` 的净额（扣回 Recovery 后）转入；财务登记转账
 *   后转入 `PAIDOUT:<workerId>`，登记失败则退回 `PAYABLE:<workerId>`
 *   （#24、#1311）
 * - `PAIDOUT:<workerId>`：已转账。财务登记批次行「已转账」时由
 *   `PAYOUT_PENDING:<workerId>` 转入（#1311）；#1307 之前是 runPayout 调
 *   网关后直接从 `PAYABLE:<workerId>` 转入，见 #38
 * - `GUARANTEE`：平台 Guarantee 资金（#331）。Guarantee 退款从这里出资
 *   赔给 Requester、由 Recovery 记回，净额恒 0（ADR 0004 边界 3：平台
 *   自有资金赔付，不从 Worker 未结的 `PAYABLE:` 预扣）；
 *   `GUARANTEE → PAYABLE:<workerId>`：平台出资返修（#459），另派返修
 *   确认后返修费从这里付给新 Worker，同样由原 Worker 的 Recovery 记回
 * - `RECOVERY:<workerId>`：Worker 欠平台的 Recovery（#331），负余额为
 *   未结；余额 = -balances(...).get(`RECOVERY:<workerId>`)，不从
 *   `PAYABLE:` 预扣，扣回（#333）时另记 `PAYABLE:<w>` → `RECOVERY:<w>`
 * - `BONUS`：平台发给 Worker 的 Additional Bonus 来源账户（#1017，
 *   平台专户，与 `FEE` 分开；出资不挂任何 Job）；
 *   `BONUS → PAYABLE:<workerId>`：平台自有资金发放 Additional Bonus
 *   （#161），余额为负表示累计发出，不挂 Job（ADR 0004 边界 2）
 *
 * 账本只追加：Repository 不提供 update / delete。
 */
export interface LedgerEntry {
  id: string;
  at: Date;
  from: string;
  to: string;
  amount: Cents;
  jobId?: string;
  memo: string;
}

/** 待持久化的账本条目，id 由 Repository 分配。 */
export type NewLedgerEntry = Omit<LedgerEntry, "id">;

/** 按账户累计每条账目的转出（-）与转入（+），返回各账户余额。 */
export function balances(entries: readonly LedgerEntry[]): Map<string, Cents> {
  const result = new Map<string, Cents>();
  for (const entry of entries) {
    result.set(entry.from, (result.get(entry.from) ?? 0) - entry.amount);
    result.set(entry.to, (result.get(entry.to) ?? 0) + entry.amount);
  }
  return result;
}
