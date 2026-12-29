// English dictionary, keys for the Operator job funds ledger page
// (operator.jobLedger.*, #2822).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "operator.jobLedger.metaTitle": "Funds ledger · Worko",
  "operator.jobLedger.title": "Funds ledger",
  "operator.jobLedger.description":
    "Every ledger entry for this job, oldest first. Read-only.",
  "operator.jobLedger.backToJob": "Back to job",
  "operator.jobLedger.column.time": "Time",
  "operator.jobLedger.column.type": "Type",
  "operator.jobLedger.column.amount": "Amount",
  "operator.jobLedger.column.direction": "Direction",
  "operator.jobLedger.column.status": "Status",
  // Entry types (mapped from memo, see app/operator/job-ledger.ts).
  "operator.jobLedger.type.securedAmount": "Secured amount",
  "operator.jobLedger.type.serviceFee": "Service fee",
  "operator.jobLedger.type.variation": "Variation",
  "operator.jobLedger.type.variationServiceFee": "Variation service fee",
  "operator.jobLedger.type.paymentFee": "Payment Fee",
  "operator.jobLedger.type.refund": "Refund",
  "operator.jobLedger.type.callOutFee": "Call-out fee",
  "operator.jobLedger.type.acceptance": "Acceptance",
  "operator.jobLedger.type.dispute": "Dispute",
  "operator.jobLedger.type.topUp": "Top-up",
  "operator.jobLedger.type.warrantyRepairFee": "Warranty repair fee",
  "operator.jobLedger.type.warrantyGuarantee": "Guarantee payout",
  "operator.jobLedger.type.warrantyRecovery": "Recovery",
  "operator.jobLedger.type.other": "Other",
  // Unknown memo shown verbatim next to "Other" ({memo} = raw memo).
  "operator.jobLedger.type.otherWithMemo": "Other ({memo})",
  // Refund rows all show "Refund" with a remark for what was refunded
  // (#3427); {item} = one of operator.jobLedger.refundOf.* below, keyed by
  // the refund's source account.
  "operator.jobLedger.type.refundOf": "Refund · {item}",
  "operator.jobLedger.refundOf.jobPrice": "Job price",
  "operator.jobLedger.refundOf.serviceFee": "Service fee",
  "operator.jobLedger.refundOf.paymentFee": "Payment Fee",
  // Account kinds (no ids: only the kind is shown, #2822 AC 2).
  "operator.jobLedger.account.external": "External (gateway)",
  "operator.jobLedger.account.requester": "Requester",
  "operator.jobLedger.account.secured": "Secured (escrow)",
  "operator.jobLedger.account.fee": "Service fee",
  "operator.jobLedger.account.paymentFee": "Payment Fee",
  "operator.jobLedger.account.payable": "Worker payable",
  "operator.jobLedger.account.paidout": "Paid out",
  "operator.jobLedger.account.payoutPending": "Payout pending",
  "operator.jobLedger.account.recovery": "Recovery",
  "operator.jobLedger.account.guarantee": "Guarantee",
  "operator.jobLedger.account.writeoff": "Write-off",
  "operator.jobLedger.account.other": "Other",
  // Gateway refund status on refund entries.
  "operator.jobLedger.refund.refunded": "Refunded",
  "operator.jobLedger.refund.awaitingDispatch": "Awaiting dispatch",
  "operator.jobLedger.refund.shortfall": "Shortfall",
  "operator.jobLedger.refund.external": "Registered outside gateway",
  // Offline transfer record on the entry (#3058): the failed amount was
  // refunded via an offline bank transfer registered by finance.
  "operator.jobLedger.refund.offlineTransfer": "Refunded by offline transfer",
  // Same, with the registered amount shown in the status cell.
  "operator.jobLedger.refund.offlineTransferDetail":
    "Refunded by offline transfer {offline}",
  "operator.jobLedger.refund.failed": "Refund failed",
  "operator.jobLedger.refund.partialFailed":
    "{refunded} refunded · {failed} refund failed",
  // Split refund partially refunded via gateway, the failed part then
  // registered as an offline transfer (#3058); {offline} = registered
  // amount (= the failed total at registration).
  "operator.jobLedger.refund.partialOfflineTransfer":
    "{refunded} refunded · {offline} refunded by offline transfer",
  "operator.jobLedger.refund.partialFailedWithProcessing":
    "{refunded} refunded · {failed} refund failed · {processing} awaiting dispatch",
  "operator.jobLedger.refund.partial":
    "{refunded} refunded · {processing} awaiting dispatch",
  "operator.jobLedger.refund.shortfallDetail":
    "{refunded} refunded · shortfall {notAutoRefunded}",
  // Payout info on payable entries; {status} reuses
  // operator.payouts.lineStatus.*.
  "operator.jobLedger.payout.batch": "Batch #{seq} · {status}",
  "operator.jobLedger.payout.awaitingBatch": "Awaiting payout",
  // Bottom totals.
  "operator.jobLedger.totals.title": "Totals",
  // Collected is the requester-paid total: job price + platform service
  // fee + payment fee (#3003), i.e. the sum of this job's successful
  // PaymentIntents.
  "operator.jobLedger.totals.collected": "Collected",
  "operator.jobLedger.totals.refunded": "Refunded to requester",
  // Failed / canceled gateway refunds, already deducted from the refunded
  // total above (LEDG-005); hidden when zero.
  "operator.jobLedger.totals.refundFailed": "Refund failed",
  // Shortfall (terminal, not auto-refunded) and refunds not yet dispatched
  // to the gateway — both excluded from the refunded total above, subitems
  // of it (#3427); hidden when zero.
  "operator.jobLedger.totals.refundShortfall": "Refund shortfall",
  "operator.jobLedger.totals.refundProcessing": "Refund awaiting dispatch",
  "operator.jobLedger.totals.paidToWorker": "Paid to workers",
  // Net of what flowed in and out of the fee / payment-fee accounts
  // (#3427): hidden when the balance is fully refunded back to the
  // requester (zero).
  "operator.jobLedger.totals.serviceFee": "Platform service fee",
  "operator.jobLedger.totals.paymentFee": "Payment Fee",
  "operator.jobLedger.empty": "No ledger entries for this job.",
  "operator.jobLedger.emptyDescription":
    "Money movements appear here once payments start.",
};
