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
  "operator.jobLedger.type.securedAmount": "Secured Amount",
  "operator.jobLedger.type.serviceFee": "Service Fee",
  "operator.jobLedger.type.variation": "Variation",
  "operator.jobLedger.type.variationServiceFee": "Variation Service Fee",
  "operator.jobLedger.type.variationPaymentFee": "Variation Payment Fee",
  "operator.jobLedger.type.paymentFee": "Payment Fee",
  "operator.jobLedger.type.refund": "Refund",
  // The three Abandonment Variation refunds (#3048) have their own type
  // keys instead of the generic "Refund" (#3660); wording aligns with
  // operator.jobDetail.events.abandon.*.
  "operator.jobLedger.type.variationRefund": "Variation refund",
  "operator.jobLedger.type.variationServiceFeeRefund":
    "Variation Service Fee refund",
  "operator.jobLedger.type.variationPaymentFeeRefund":
    "Variation Payment Fee refund",
  "operator.jobLedger.type.callOutFee": "Call-out Fee",
  "operator.jobLedger.type.acceptance": "Acceptance",
  "operator.jobLedger.type.dispute": "Dispute",
  "operator.jobLedger.type.topUp": "Top-up",
  "operator.jobLedger.type.warrantyRepairFee": "Warranty Repair Fee",
  "operator.jobLedger.type.warrantyGuarantee": "Guarantee payout",
  "operator.jobLedger.type.warrantyRecovery": "Recovery",
  "operator.jobLedger.type.other": "Other",
  // Unknown memo shown verbatim next to "Other" ({memo} = raw memo).
  "operator.jobLedger.type.otherWithMemo": "Other ({memo})",
  // Refund rows all show "Refund" with a remark for what was refunded
  // (#3427); {item} = one of operator.jobLedger.refundOf.* below, keyed by
  // the refund's source account.
  "operator.jobLedger.type.refundOf": "Refund · {item}",
  "operator.jobLedger.refundOf.jobPrice": "Job Price",
  "operator.jobLedger.refundOf.serviceFee": "Service Fee",
  "operator.jobLedger.refundOf.paymentFee": "Payment Fee",
  // Price top-up rows (#3499): the three entries a settled price_change
  // Top-up writes share the first payment's memos, so the type column
  // marks them "Top-up"; {item} = one of operator.jobLedger.topUpOf.*
  // below, keyed by the row's type.
  "operator.jobLedger.topUpOf": "Top-up · {item}",
  "operator.jobLedger.topUpOf.jobPrice": "Job Price",
  "operator.jobLedger.topUpOf.serviceFee": "Service Fee",
  "operator.jobLedger.topUpOf.paymentFee": "Payment Fee",
  // Account kinds (no ids: only the kind is shown, #2822 AC 2).
  "operator.jobLedger.account.external": "External (gateway)",
  "operator.jobLedger.account.requester": "Requester",
  // Organization-owned jobs (ADR 0007) name the organization payer on the
  // Requester side of Direction (LEDG-013, #3799); {name} = the
  // organization name as entered (user content, not translated).
  "operator.jobLedger.account.organization": "Organization ({name})",
  "operator.jobLedger.account.secured": "Secured (escrow)",
  "operator.jobLedger.account.fee": "Service Fee",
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
  // Dispatched to the gateway, waiting for Stripe to confirm (REF-050):
  // pending / requires_action money has been sent to Stripe — it is not
  // "awaiting dispatch" (nothing sent yet) any more.
  "operator.jobLedger.refund.dispatched": "Dispatched, awaiting Stripe",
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
  // Failed refund whose processing balance has been dispatched (REF-050):
  // dispatched money gets its own wording; the not-yet-dispatched balance
  // keeps the awaiting-dispatch wording ({processing} = remaining).
  "operator.jobLedger.refund.partialFailedWithDispatch":
    "{refunded} refunded · {failed} refund failed · {dispatched} dispatched, awaiting Stripe",
  "operator.jobLedger.refund.partialFailedWithDispatchMixed":
    "{refunded} refunded · {failed} refund failed · {dispatched} dispatched, awaiting Stripe · {processing} awaiting dispatch",
  "operator.jobLedger.refund.partial":
    "{refunded} refunded · {processing} awaiting dispatch",
  // Partial refunds with dispatched money (REF-050): state dispatched
  // means the whole processing balance was sent to Stripe; a mixed
  // awaiting-dispatch row lists the dispatched amount separately from the
  // remaining balance ({processing} = not yet dispatched).
  "operator.jobLedger.refund.partialDispatched":
    "{refunded} refunded · {dispatched} dispatched, awaiting Stripe",
  "operator.jobLedger.refund.partialMixedDispatch":
    "{refunded} refunded · {dispatched} dispatched, awaiting Stripe · {processing} awaiting dispatch",
  "operator.jobLedger.refund.dispatchMixed":
    "{dispatched} dispatched, awaiting Stripe · {processing} awaiting dispatch",
  "operator.jobLedger.refund.shortfallDetail":
    "{refunded} refunded · shortfall {notAutoRefunded}",
  // The shortfall was refunded outside the gateway (LEDG-022): the whole
  // shortfall was covered by external gateway refunds, so no shortfall
  // remains to show.
  "operator.jobLedger.refund.refundedOutsideGateway":
    "Refunded outside the gateway",
  // Only part of the shortfall was covered externally: three segments —
  // gateway-refunded, refunded outside the gateway, remaining shortfall.
  "operator.jobLedger.refund.shortfallOffsetDetail":
    "{refunded} refunded · {external} refunded outside the gateway · shortfall {notAutoRefunded}",
  // Payout info on payable entries; {status} reuses
  // operator.payouts.lineStatus.*.
  "operator.jobLedger.payout.batch": "Batch #{seq} · {status}",
  "operator.jobLedger.payout.awaitingBatch": "Awaiting payout",
  // Bottom totals.
  "operator.jobLedger.totals.title": "Totals",
  // Totals are net (decision on #3660): refunds and chargebacks already
  // deducted, equal to the account balances — not gross inflow.
  "operator.jobLedger.totals.net": "Net",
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
  // The offset part of the shortfall refunded outside the platform
  // (#3716), already deducted from the Refund shortfall line above and
  // shown on its own row; hidden when zero.
  "operator.jobLedger.totals.refundedOutsidePlatform":
    "Refunded outside platform",
  "operator.jobLedger.totals.refundProcessing": "Refund awaiting dispatch",
  // Dispatched to the gateway, waiting for Stripe to confirm (REF-050) —
  // the dispatched part of the processing balance above; hidden when zero.
  "operator.jobLedger.totals.refundDispatched":
    "Refund dispatched, awaiting Stripe",
  "operator.jobLedger.totals.paidToWorker": "Paid to workers",
  // Net of what flowed in and out of the fee / payment-fee accounts
  // (#3427): hidden when the balance is fully refunded back to the
  // requester (zero).
  "operator.jobLedger.totals.serviceFee": "Platform Service Fee",
  "operator.jobLedger.totals.paymentFee": "Payment Fee",
  "operator.jobLedger.empty": "No ledger entries for this job.",
  "operator.jobLedger.emptyDescription":
    "Money movements appear here once payments start.",
};
