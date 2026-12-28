// English dictionary, keys for the Operator external refund registration
// page (operator.refundRegistration.*, #2094). Key sets across languages are
// kept identical via Record<keyof typeof en, string> in the zh-CN file.
export default {
  "operator.refundRegistration.metaTitle":
    "External refund registration · Worko",
  "operator.refundRegistration.title": "External refund registration",
  "operator.refundRegistration.description":
    "Ledger refund entries of this job that are not fully registered yet. Register each refund by its Stripe refund id; an entry leaves the list once its whole amount is registered.",
  // A full refund is two ledger entries (Secured Amount and Service Fee,
  // #2139). Two amount rules (#2309): an original entry is refunded once on
  // the first payment and must match the entry exactly; a split entry (a
  // Top-up took effect before the refund, #2096) is refunded and registered
  // per payment, each refund = min(what that payment could still refund,
  // entry remaining) — same rule as expectedSplitPartAmount in core.
  "operator.refundRegistration.hint":
    "A full refund is recorded as up to three entries: one for the job price, one for the service fee, and one for the payment fee if the job was charged one. Refund each entry separately in the Stripe dashboard. A regular entry is refunded once on the first payment; the refund amount must not exceed the entry amount, and a smaller refund can be registered only after you confirm the shortfall, which will not be refunded automatically. A split entry (shown with registered and remaining amounts; the job had a top-up before the refund) is refunded and registered payment by payment: each refund must equal the smaller of the amount that payment could still refund at registration time and the entry's remaining amount, so the payment you register first changes the amount owed on the next one.",
  "operator.refundRegistration.backToJob": "Back to job",
  "operator.refundRegistration.column.at": "Recorded at",
  // #2196：来源列按分录来源显示本地化标签（Job price / Service Fee），
  // 列头不再叫 Memo。
  "operator.refundRegistration.column.source": "Source",
  "operator.refundRegistration.column.amount": "Amount",
  "operator.refundRegistration.column.actions": "Actions",
  "operator.refundRegistration.action": "Register refund",
  "operator.refundRegistration.empty": "No refund entries to register",
  // Reached differently per path (#2309): an original entry leaves the list
  // once it has a gateway record, a split entry only once it is registered
  // in full — "registered in full" covers both.
  "operator.refundRegistration.emptyDescription":
    "Every refund entry of this job has been registered in full.",
  "operator.refundRegistration.form.title": "Register an external refund",
  "operator.refundRegistration.form.entryAmount": "Entry amount",
  // Split entries only (#2309): how much is already registered as parts and
  // how much is still left to register.
  "operator.refundRegistration.registered": "Registered",
  "operator.refundRegistration.remaining": "Remaining",
  "operator.refundRegistration.form.refundId": "Stripe refund id",
  "operator.refundRegistration.form.refundIdHelp":
    "The refund id from the Stripe dashboard, starting with re_.",
  "operator.refundRegistration.form.refundIdPlaceholder": "re_…",
  "operator.refundRegistration.form.reason": "Reason",
  "operator.refundRegistration.form.submit": "Register refund",
  "operator.refundRegistration.form.saving": "Registering…",
  "operator.refundRegistration.form.reasonRequired": "A reason is required.",
  "operator.refundRegistration.form.reasonInvalidCharacters":
    "The reason contains characters that are not allowed.",
  "operator.refundRegistration.form.reasonTooLong": "The reason is too long.",
  "operator.refundRegistration.confirm.title": "Confirm registration",
  "operator.refundRegistration.confirm.entry": "Entry",
  "operator.refundRegistration.confirm.refundId": "Refund id",
  "operator.refundRegistration.confirm.reason": "Reason",
  "operator.refundRegistration.confirm.button": "Confirm registration",
  // Second dialog step for a partial refund on the first payment (#2334,
  // #2274): the gateway refunded less than the entry amount. Amounts are
  // shown as labeled rows (Money), never baked into copy.
  "operator.refundRegistration.confirm.shortfallTitle":
    "Confirm partial refund",
  "operator.refundRegistration.confirm.refundAmount": "Refund amount",
  "operator.refundRegistration.confirm.shortfall": "Shortfall",
  "operator.refundRegistration.confirm.shortfallWarning":
    "The shortfall will not be refunded automatically.",
  "operator.refundRegistration.confirm.shortfallButton":
    "Confirm and register",
  "operator.refundRegistration.success": "Refund registered",
  // Error messages are keyed by the core error code (plus the route-level
  // unconfirmed gate and the three reason parse errors). Fixed copy only:
  // user input and gateway messages are never echoed back.
  "operator.refundRegistration.error.unconfirmed":
    "Confirm the registration before submitting.",
  "operator.refundRegistration.error.invalidInput":
    "Invalid request. Refresh and try again.",
  "operator.refundRegistration.error.invalidRefundId":
    "The refund id must look like re_, followed by letters, digits or underscores.",
  "operator.refundRegistration.error.refundNotFound":
    "No refund with this id exists on the payment gateway.",
  "operator.refundRegistration.error.refundNotSucceeded":
    "This refund is not completed on the payment gateway yet.",
  // Which payment a refund may sit on depends on the entry path (#2309):
  // original entries register on the first payment, split entries also on a
  // top-up that has taken effect.
  "operator.refundRegistration.error.paymentNotOfJob":
    "This refund is not on a payment this entry can be registered against: a regular entry registers on the job's first payment, a split entry on the first payment or a top-up that has taken effect.",
  "operator.refundRegistration.error.amountMismatch":
    "The refund amount must not exceed the selected entry amount.",
  // Split entries use this one instead (chosen by entry path in the page).
  "operator.refundRegistration.error.amountMismatchSplit":
    "For a split entry, each refund must equal the smaller of the amount that payment could still refund at registration time and the entry's remaining amount. Check the refund against that amount.",
  // Split entries stay listed until fully registered, so a filled-out split
  // entry also lands here.
  "operator.refundRegistration.error.entryNotRegistrable":
    "This entry already has a gateway record, has already been registered in full, or no longer exists. Refresh the list.",
  "operator.refundRegistration.error.duplicateRefundId":
    "This refund id has already been registered.",
  "operator.refundRegistration.error.alreadyRecorded":
    "This entry already has a gateway refund, shortfall or split record.",
  "operator.refundRegistration.error.gatewayUnavailable":
    "The payment gateway is unavailable. Try again later.",
  // "Failed refunds" block and the void action (#2371): gateway refunds whose
  // latest event is failed / canceled, listed by listVoidableGatewayRefunds.
  // A row is voidable 24 hours after the refund was issued (voidableAt);
  // voiding moves it aside so the dispatch rules re-refund the entry.
  "operator.refundRegistration.failed.title": "Failed refunds",
  "operator.refundRegistration.failed.column.refundId": "Refund id",
  "operator.refundRegistration.failed.column.status": "Status",
  "operator.refundRegistration.failed.status.failed": "Failed",
  "operator.refundRegistration.failed.status.canceled": "Canceled",
  "operator.refundRegistration.failed.action": "Void and re-dispatch",
  "operator.refundRegistration.failed.voiding": "Voiding…",
  "operator.refundRegistration.failed.empty": "No failed refunds",
  "operator.refundRegistration.failed.voidableFrom":
    "The refund was issued less than 24 hours ago. It can be voided after {time}.",
  "operator.refundRegistration.failed.success":
    "Voided. The next dispatch round will refund it again.",
  "operator.refundRegistration.failed.confirm.title": "Confirm void",
  "operator.refundRegistration.failed.confirm.status": "Gateway status",
  "operator.refundRegistration.failed.confirm.button": "Confirm void",
  // Error messages keyed by the void error code (plus the route-level
  // unconfirmed gate and invalidInput). Fixed copy only: user input and
  // gateway messages are never echoed back. The reason errors reuse the
  // registration's form.reason* keys; hasShortfall must tell the operator
  // that this entry will NOT be re-refunded and needs manual handling.
  "operator.refundRegistration.voidError.unconfirmed":
    "Confirm the void before submitting.",
  "operator.refundRegistration.voidError.invalidInput":
    "Invalid request. Refresh and try again.",
  "operator.refundRegistration.voidError.refundNotVoidable":
    "This refund can no longer be voided. Refresh the list.",
  "operator.refundRegistration.voidError.hasShortfall":
    "This entry has an unrefunded shortfall record; it will not be refunded again after voiding. Please handle it manually according to the runbook.",
  "operator.refundRegistration.voidError.noRefundEvent":
    "No gateway event exists for this refund. Refresh the list.",
  "operator.refundRegistration.voidError.refundNotFailed":
    "This refund is no longer failed or canceled. Refresh the list.",
  "operator.refundRegistration.voidError.tooEarly":
    "The refund was issued less than 24 hours ago. It can be voided 24 hours after it was issued.",
  "operator.refundRegistration.voidError.alreadyVoided":
    "This refund has already been voided.",
  // "Offline transfer records" block and the inline record form (#3057):
  // guarantee payouts whose gateway refund failed can be recorded as
  // refunded via an offline bank transfer. Fixed copy only: the bank
  // reference and note are never echoed back in error messages.
  "operator.refundRegistration.offlineTransfer.title":
    "Offline transfer records",
  "operator.refundRegistration.offlineTransfer.success":
    "Offline transfer recorded. The refund is treated as settled.",
  "operator.refundRegistration.offlineTransfer.empty":
    "No offline transfer records",
  "operator.refundRegistration.offlineTransfer.action":
    "Record offline transfer",
  "operator.refundRegistration.offlineTransfer.transferDate": "Transfer date",
  "operator.refundRegistration.offlineTransfer.bankReference":
    "Bank reference",
  "operator.refundRegistration.offlineTransfer.note": "Note",
  "operator.refundRegistration.offlineTransfer.noteHelp": "Optional",
  "operator.refundRegistration.offlineTransfer.column.amount": "Amount",
  "operator.refundRegistration.offlineTransfer.column.transferDate":
    "Transfer date",
  "operator.refundRegistration.offlineTransfer.column.bankReference":
    "Bank reference",
  "operator.refundRegistration.offlineTransfer.column.note": "Note",
  "operator.refundRegistration.offlineTransfer.column.operator":
    "Recorded by",
  "operator.refundRegistration.offlineTransfer.column.at": "Recorded at",
  // Error messages keyed by the offline transfer error code; invalidInput
  // is per field. Fixed copy only: user input is never echoed back.
  "operator.refundRegistration.offlineTransfer.error.transferDate":
    "The transfer date must be an existing date not in the future.",
  "operator.refundRegistration.offlineTransfer.error.bankReference":
    "A bank reference is required.",
  "operator.refundRegistration.offlineTransfer.error.note":
    "The note contains characters that are not allowed or is too long.",
  "operator.refundRegistration.offlineTransfer.error.invalidInput":
    "Invalid request. Refresh and try again.",
  "operator.refundRegistration.offlineTransfer.error.notGuarantee":
    "This ledger entry is not a guarantee payout of this job. Refresh the list.",
  "operator.refundRegistration.offlineTransfer.error.notFailed":
    "This entry has no failed refund left to record. Refresh the list.",
  "operator.refundRegistration.offlineTransfer.error.pending":
    "A refund of this entry has not settled yet. Wait for it to finish before recording an offline transfer.",
  "operator.refundRegistration.offlineTransfer.error.alreadyRecorded":
    "This entry already has an offline transfer record.",
};
