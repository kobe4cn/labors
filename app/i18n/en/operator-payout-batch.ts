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
};
