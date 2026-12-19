// English dictionary, keys for the Operator external refund registration
// page (operator.refundRegistration.*, #2094). Key sets across languages are
// kept identical via Record<keyof typeof en, string> in the zh-CN file.
export default {
  "operator.refundRegistration.metaTitle":
    "External refund registration · Labors",
  "operator.refundRegistration.title": "External refund registration",
  "operator.refundRegistration.description":
    "Ledger refund entries of this job that have no gateway record yet. Register each one by its Stripe refund id.",
  // A full refund is two ledger entries (Secured Amount and Service Fee,
  // #2139): finance refunds each entry separately in the Stripe dashboard,
  // and the refund amount must equal the entry exactly.
  "operator.refundRegistration.hint":
    "A full refund is recorded as two entries: one for the job price, one for the service fee. Refund each entry separately in the Stripe dashboard (one refund per entry); the refund amount must equal the entry amount exactly.",
  "operator.refundRegistration.backToJob": "Back to job",
  "operator.refundRegistration.column.at": "Recorded at",
  // #2196：摘要列按分录来源显示本地化标签（Job price / Service Fee），
  // 列头不再叫 Memo。
  "operator.refundRegistration.column.source": "Source",
  "operator.refundRegistration.column.amount": "Amount",
  "operator.refundRegistration.column.actions": "Actions",
  "operator.refundRegistration.action": "Register refund",
  "operator.refundRegistration.empty": "No refund entries to register",
  "operator.refundRegistration.emptyDescription":
    "Every refund entry of this job already has a gateway record.",
  "operator.refundRegistration.form.title": "Register an external refund",
  "operator.refundRegistration.form.entryAmount": "Entry amount",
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
  "operator.refundRegistration.error.paymentNotOfJob":
    "This refund is not on the first payment of this job.",
  "operator.refundRegistration.error.amountMismatch":
    "The refund amount must equal the selected entry amount exactly.",
  "operator.refundRegistration.error.entryNotRegistrable":
    "This entry already has a gateway record or no longer exists. Refresh the list.",
  "operator.refundRegistration.error.duplicateRefundId":
    "This refund id has already been registered.",
  "operator.refundRegistration.error.alreadyRecorded":
    "This entry already has a gateway refund, shortfall or split record.",
  "operator.refundRegistration.error.gatewayUnavailable":
    "The payment gateway is unavailable. Try again later.",
};
