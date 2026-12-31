// 简体中文字典，运营后台 Payout 批次明细页的键（operator.payoutBatch.*，
// #1310），与 en/operator-payout-batch.ts 的键集合一致（Record<keyof
// typeof enOperatorPayoutBatch, string> 强制齐全）。行状态复用
// operator.payouts.lineStatus.*；Particulars / Code / Reference 是网银批量
// 付款文件的栏位名，不翻译。
import enOperatorPayoutBatch from "../en/operator-payout-batch";

const zhCN: Record<keyof typeof enOperatorPayoutBatch, string> = {
  "operator.payoutBatch.metaTitle": "打款批次 · Worko",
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
  "operator.payoutBatch.line.branchUnregistered":
    "银行 / 支行号不在登记范围内，打款前请人工核对",
  "operator.payoutBatch.empty.title": "这个批次没有明细。",
  "operator.payoutBatch.empty.description":
    "开始记录明细之前建的批次没有可下载的付款文件。",
  "operator.payoutBatch.column.record": "转账登记",
  "operator.payoutBatch.record.operator": "操作人",
  "operator.payoutBatch.record.at": "登记时间",
  "operator.payoutBatch.record.reference": "银行流水号",
  "operator.payoutBatch.record.referenceInput": "银行流水号（选填）",
  "operator.payoutBatch.record.reason": "失败原因",
  "operator.payoutBatch.record.paid": "已转账",
  "operator.payoutBatch.record.failed": "转账失败",
  "operator.payoutBatch.record.saving": "登记中",
  // 失败原因框的字数计数与超长提示（POUT-022）：{count} / {max} 占位符由
  // 页面替换；计数与上限都按 trim 后的长度，与 action 的 reasonTooLong
  // 校验同口径。
  "operator.payoutBatch.record.reasonCount": "{count}/{max} 字",
  "operator.payoutBatch.record.reasonTooLongHint":
    "失败原因超过 {max} 字上限，请删减后再登记。",
  "operator.payoutBatch.batch.title": "全批登记",
  "operator.payoutBatch.batch.description":
    "只登记仍是「待转账」的行；已经登记过转账结果的行保持不变，计为跳过。",
  "operator.payoutBatch.record.batchReferenceInput":
    "银行流水号（选填，每一行都记这一个）",
  "operator.payoutBatch.record.batchReason": "失败原因（全批用同一个原因）",
  "operator.payoutBatch.record.batchPaid": "全批已转账",
  "operator.payoutBatch.record.batchFailed": "全批转账失败",
  "operator.payoutBatch.record.batchResult":
    "已登记 {recorded} 行，跳过 {skipped} 行",
  "operator.payoutBatch.error.reasonRequired":
    "登记「转账失败」必须填写原因。",
  "operator.payoutBatch.error.batchReasonRequired":
    "登记「全批转账失败」必须填写原因。",
  "operator.payoutBatch.error.reasonTooLong":
    "失败原因超过 {max} 字上限，本次没有登记任何结果。请删减原因后重新登记。",
  "operator.payoutBatch.error.invalidInput":
    "填写的内容不合法，请检查银行流水号和失败原因后重试。",
  "operator.payoutBatch.error.alreadyRecorded":
    "这一行已经登记过转账结果，请看该行的最新状态后再操作。",
  "operator.payoutBatch.error.batchAlreadyRecorded":
    "这一批的每一行都已登记过转账结果（可能已被他人登记），本次没有登记任何行。请查看各行最新状态。",
};

export default zhCN;
