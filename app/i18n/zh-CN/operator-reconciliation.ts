// 简体中文字典，运营后台对账页的键（operator.reconciliation.*，#1446 /
// #1498），与 en/operator-reconciliation.ts 的键集合一致（Record<keyof
// typeof enOperatorReconciliation, string> 强制齐全）。Recovery、Guarantee
// 保留英文（terms.ts 译名表与代码注释同一种写法）。
import enOperatorReconciliation from "../en/operator-reconciliation";

const zhCN: Record<keyof typeof enOperatorReconciliation, string> = {
  "operator.reconciliation.metaTitle": "对账 · Worko",
  "operator.reconciliation.title": "对账",
  "operator.reconciliation.description":
    "账本余额对照打款批次行和 Recovery 各分项，对不上的组标红。",
  "operator.reconciliation.group.payoutPending": "待转账的打款",
  "operator.reconciliation.group.paidOut": "已打款",
  "operator.reconciliation.group.guarantee": "Guarantee",
  // Guarantee 组的「已退成功 / 处理中 / 失败」两列（#3335 之二）：处理中含
  // 尚未派发、processing、failed / canceled 待重派；已退成功含网关退款成功、
  // 已登记线下转账，以及无退款状态的存量分录。两列之和恒等于已赔付合计。
  "operator.reconciliation.guarantee.refundedToRequesters": "已退成功",
  "operator.reconciliation.guarantee.pendingToRequesters": "处理中 / 失败",
  "operator.reconciliation.group.recovery": "Recovery",
  "operator.reconciliation.column.worker": "工人",
  "operator.reconciliation.column.ledger": "账本",
  "operator.reconciliation.column.expected": "对照",
  "operator.reconciliation.column.diff": "差异",
  "operator.reconciliation.column.amount": "金额",
  "operator.reconciliation.total": "总计",
  "operator.reconciliation.hasDiff": "有差异",
  // PAIDOUT 组的说明（#1445 验收留下的页面侧后续）：只在有老批次的数据里
  // 出现正差异，属于历史数据。
  "operator.reconciliation.paidOutNote":
    "以前执行打款中途失败时，已经转账的工人记了账本，但没有批次记录，所以这一组会显示正差异。这是历史数据，不是新问题。",
  "operator.reconciliation.overRecovered.title": "未结 < 0",
  "operator.reconciliation.overRecovered.description":
    "这些工人被扣回的比欠的多：Recovery 余额为正。",
  // 缺银行账户的待付（#1448）：只是清单，没有对照值，不参与标红。
  "operator.reconciliation.group.missingBankAccount": "缺银行账户的待付",
  "operator.reconciliation.missingBankAccount.description":
    "这些工人有待打款余额，但没有填写银行账户，不计入任何打款批次；补填后随下一次打款一起转出。",
  "operator.reconciliation.missingBankAccount.empty": "没有缺银行账户的待付。",
};

export default zhCN;
