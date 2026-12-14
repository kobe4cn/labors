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

/** Grab 后取消的展示金额：退回的 Job 价格与付给 Worker 的 Call-out Fee。
 * Service Fee（不退）由调用方从 row.serviceFeeCents（账本 FEE 净额）
 * 取，不在这里算。 */
export interface PostGrabCancelAmounts {
  readonly refundCents: Cents;
  readonly callOutFeeCents: Cents;
}

/**
 * 本 Job 账本里 `SECURED:<jobId>` 的退回与 Call-out Fee 合计：memo
 * 精确等于 "Refund"（to 以 `REQUESTER:` 开头）与 "Call-out Fee"（to
 * 以 `PAYABLE:` 开头）的分录各加总。金额为 0 的那笔账本里本来就不写
 * （callOutSettlementEntries 的约定），没有分录时结果是 0。
 */
export function postGrabCancelAmounts(
  jobId: string,
  ledger: readonly LedgerEntry[],
): PostGrabCancelAmounts {
  const securedAccount = `SECURED:${jobId}`;
  let refundCents = 0;
  let callOutFeeCents = 0;
  for (const entry of ledger) {
    if (entry.jobId !== jobId || entry.from !== securedAccount) {
      continue;
    }
    if (entry.memo === "Refund" && entry.to.startsWith("REQUESTER:")) {
      refundCents += entry.amount;
    } else if (
      entry.memo === "Call-out Fee" &&
      entry.to.startsWith("PAYABLE:")
    ) {
      callOutFeeCents += entry.amount;
    }
  }
  return { refundCents, callOutFeeCents };
}
