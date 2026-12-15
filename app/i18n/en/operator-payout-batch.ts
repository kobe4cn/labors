// English dictionary, keys for the Operator payout batch detail page
// (operator.payoutBatch.*, #1310). Key sets across languages are kept identical
// via Record<keyof typeof en, string>. Line status names reuse
// operator.payouts.lineStatus.*; the new batch column of the payout history
// table (operator.payouts.column.batch) stays next to its sibling columns in
// operator.ts. Particulars / Code / Reference are bank upload column names and
// are not translated.
export default {
  "operator.payoutBatch.metaTitle": "Payout batch · Labors",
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
  "operator.payoutBatch.error.reasonRequired":
    "Enter a failure reason before marking this line as transfer failed.",
  "operator.payoutBatch.error.invalidInput":
    "Some of the information you entered is not valid. Check the bank reference and failure reason, then try again.",
  "operator.payoutBatch.error.alreadyRecorded":
    "This line already has a transfer result. Check the line's current status before trying again.",
};
