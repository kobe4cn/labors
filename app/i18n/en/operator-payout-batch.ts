// English dictionary, keys for the Operator payout batch detail page
// (operator.payoutBatch.*, #1310). Key sets across languages are kept identical
// via Record<keyof typeof en, string>. Line status names reuse
// operator.payouts.lineStatus.*; the new batch column of the payout history
// table (operator.payouts.column.batch) stays next to its sibling columns in
// operator.ts. Particulars / Code / Reference are bank upload column names and
// are not translated.
export default {
  "operator.payoutBatch.metaTitle": "Payout batch · Worko",
  "operator.payoutBatch.title": "Payout batch",
  "operator.payoutBatch.description":
    "Pay each line to the account shown (recorded when the batch was created), or download the CSV and upload it to your bank for batch payment.",
  "operator.payoutBatch.downloadCsv": "Download CSV",
  "operator.payoutBatch.lines.title": "Batch lines",
  "operator.payoutBatch.total": "Total",
  "operator.payoutBatch.column.lineNo": "Line",
  "operator.payoutBatch.column.accountName": "Payee name",
  "operator.payoutBatch.column.accountNumber": "Account number",
  "operator.payoutBatch.column.amount": "Amount",
  "operator.payoutBatch.column.particulars": "Particulars",
  "operator.payoutBatch.column.code": "Code",
  "operator.payoutBatch.column.reference": "Reference",
  // 历史账号的标记（#1605）：账号的银行 / 支行号不在登记范围内，打款前人工核对。
  "operator.payoutBatch.line.branchUnregistered":
    "Bank / branch number not in the register — verify before paying",
  "operator.payoutBatch.empty.title": "This batch has no line details.",
  "operator.payoutBatch.empty.description":
    "Batches created before line details were recorded have no payment file to download.",
  // 逐行登记转账结果（#1441，ADR 0015）：登记列、行内两个表单与登记被拒的固定文案。
  "operator.payoutBatch.column.record": "Transfer record",
  "operator.payoutBatch.record.operator": "Operator",
  "operator.payoutBatch.record.at": "Recorded at",
  "operator.payoutBatch.record.reference": "Bank reference",
  "operator.payoutBatch.record.referenceInput": "Bank reference (optional)",
  "operator.payoutBatch.record.reason": "Failure reason",
  "operator.payoutBatch.record.paid": "Transferred",
  "operator.payoutBatch.record.failed": "Transfer failed",
  "operator.payoutBatch.record.saving": "Saving",
  // 失败原因框的字数计数与超长提示（POUT-022）：{count} / {max} 占位符由
  // 页面替换（t() 不支持插值）；计数与上限都按 trim 后的长度，与 action
  // 的 reasonTooLong 校验同口径。
  "operator.payoutBatch.record.reasonCount": "{count}/{max} characters",
  "operator.payoutBatch.record.reasonTooLongHint":
    "The failure reason is over the {max}-character limit. Shorten it to record the result.",
  // 全批登记（#1442，ADR 0015）：只登记仍是「待转账」的行，已登记过的行跳过；
  // 提示里的 {recorded} / {skipped} 占位符由页面替换。
  "operator.payoutBatch.batch.title": "Record the whole batch",
  "operator.payoutBatch.batch.description":
    "Only lines still pending transfer are recorded. Lines that already have a transfer result are left as they are and skipped.",
  "operator.payoutBatch.record.batchReferenceInput":
    "Bank reference (optional, written to every line)",
  "operator.payoutBatch.record.batchReason":
    "Failure reason (one reason for every line)",
  "operator.payoutBatch.record.batchPaid": "Mark all as transferred",
  "operator.payoutBatch.record.batchFailed": "Mark all as transfer failed",
  "operator.payoutBatch.record.batchResult":
    "Lines recorded: {recorded}, lines skipped: {skipped}",
  "operator.payoutBatch.error.reasonRequired":
    "Enter a failure reason before marking this line as transfer failed.",
  "operator.payoutBatch.error.batchReasonRequired":
    "Enter a failure reason before marking the whole batch as transfer failed.",
  "operator.payoutBatch.error.reasonTooLong":
    "The failure reason is over the {max}-character limit, so nothing was recorded. Shorten the reason and record the result again.",
  "operator.payoutBatch.error.invalidInput":
    "Some of the information you entered is not valid. Check the bank reference and failure reason, then try again.",
  "operator.payoutBatch.error.alreadyRecorded":
    "This line already has a transfer result. Check the line's current status before trying again.",
  "operator.payoutBatch.error.batchAlreadyRecorded":
    "Every line in this batch already has a transfer result (someone else may have just recorded it), so nothing was recorded. Check each line's current status.",
};
