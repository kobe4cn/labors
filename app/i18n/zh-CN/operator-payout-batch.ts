// 简体中文字典，运营后台 Payout 批次明细页的键（operator.payoutBatch.*，
// #1310），与 en/operator-payout-batch.ts 的键集合一致（Record<keyof
// typeof enOperatorPayoutBatch, string> 强制齐全）。行状态复用
// operator.payouts.lineStatus.*；Particulars / Code / Reference 是网银批量
// 付款文件的栏位名，不翻译。
import enOperatorPayoutBatch from "../en/operator-payout-batch";

const zhCN: Record<keyof typeof enOperatorPayoutBatch, string> = {
  "operator.payoutBatch.metaTitle": "打款批次 · Labors",
  "operator.payoutBatch.title": "打款批次",
  "operator.payoutBatch.description":
    "按行转账到表内账号（建批时记录的快照），或下载 CSV 上传网银做批量付款。",
  "operator.payoutBatch.downloadCsv": "下载 CSV",
  "operator.payoutBatch.lines.title": "批次明细",
  "operator.payoutBatch.total": "合计",
  "operator.payoutBatch.column.lineNo": "行号",
  "operator.payoutBatch.column.accountName": "收款户名",
  "operator.payoutBatch.column.accountNumber": "银行账号",
  "operator.payoutBatch.column.amount": "金额",
  "operator.payoutBatch.column.particulars": "Particulars",
  "operator.payoutBatch.column.code": "Code",
  "operator.payoutBatch.column.reference": "Reference",
  "operator.payoutBatch.empty.title": "这个批次没有明细。",
  "operator.payoutBatch.empty.description":
    "开始记录明细之前建的批次没有可下载的付款文件。",
};

export default zhCN;
