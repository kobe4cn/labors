// English dictionary, keys for the Operator reconciliation page
// (operator.reconciliation.*, #1446 / #1498). Key sets across languages are
// kept identical via Record<keyof typeof en, string> in the zh-CN file.
// Account names (PAYOUT_PENDING, PAIDOUT, GUARANTEE) stay in code comments
// only: the page shows what each group means to finance, not the ledger
// account ids.
export default {
  "operator.reconciliation.metaTitle": "Reconciliation · Labors",
  "operator.reconciliation.title": "Reconciliation",
  "operator.reconciliation.description":
    "Ledger balances checked against payout batch lines and Recovery items. A group that does not add up is flagged in red.",
  "operator.reconciliation.group.payoutPending": "Payouts pending transfer",
  "operator.reconciliation.group.paidOut": "Paid out",
  "operator.reconciliation.group.guarantee": "Guarantee",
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
};
