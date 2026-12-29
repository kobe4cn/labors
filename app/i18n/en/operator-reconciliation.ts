// English dictionary, keys for the Operator reconciliation page
// (operator.reconciliation.*, #1446 / #1498). Key sets across languages are
// kept identical via Record<keyof typeof en, string> in the zh-CN file.
// Account names (PAYOUT_PENDING, PAIDOUT, GUARANTEE) stay in code comments
// only: the page shows what each group means to finance, not the ledger
// account ids.
export default {
  "operator.reconciliation.metaTitle": "Reconciliation · Worko",
  "operator.reconciliation.title": "Reconciliation",
  "operator.reconciliation.description":
    "Ledger balances checked against payout batch lines and Recovery items. A group that does not add up is flagged in red.",
  "operator.reconciliation.group.payoutPending": "Payouts pending transfer",
  "operator.reconciliation.group.paidOut": "Paid out",
  "operator.reconciliation.group.guarantee": "Guarantee",
  // Guarantee 组的「已退成功 / 处理中 / 失败」两列（#3335 之二）：赔付和
  // Recovery 等额配对记账，组内差异恒为 0；已赔付合计（#3039）按单条赔付
  // 分录的退款状态分出这两列，两列之和恒等于已赔付合计。
  "operator.reconciliation.guarantee.refundedToRequesters": "Refunded",
  "operator.reconciliation.guarantee.pendingToRequesters": "Processing or failed",
  "operator.reconciliation.group.recovery": "Recovery",
  "operator.reconciliation.column.worker": "Worker",
  "operator.reconciliation.column.ledger": "Ledger",
  "operator.reconciliation.column.expected": "Expected",
  "operator.reconciliation.column.diff": "Difference",
  "operator.reconciliation.column.amount": "Amount",
  "operator.reconciliation.total": "Total",
  "operator.reconciliation.hasDiff": "Difference found",
  // PAIDOUT 组的说明（#1445 验收留下的页面侧后续）：只在有老批次的数据里
  // 出现正差异，属于历史数据。
  "operator.reconciliation.paidOutNote":
    "Before batch records were kept, a Run payout that failed halfway had already put the Workers who were paid in the ledger, but left no batch record. This group then shows a positive difference. This is historical data, not a new problem.",
  "operator.reconciliation.overRecovered.title": "Outstanding < 0",
  "operator.reconciliation.overRecovered.description":
    "More was deducted from these Workers than they owed: their Recovery balance is positive.",
  // 缺银行账户的待付（#1448）：只是清单，没有对照值，不参与标红。文案和
  // 打款页的 operator.payouts.missingBankAccount.description 同一个说法。
  "operator.reconciliation.group.missingBankAccount": "Payables waiting on a bank account",
  "operator.reconciliation.missingBankAccount.description":
    "These Workers have money payable but no bank account, so they aren't included in any payout batch. Their pay stays payable and joins the next payout once they add an account.",
  "operator.reconciliation.missingBankAccount.empty": "No pay is waiting on a bank account.",
};
