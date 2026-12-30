// English dictionary, keys for the Operator warranty claim pages
// (operator.warranty.*: the queue list, the detail page, and the detail
// page's reassign / cancel forms, #1544 and #1546) plus the sidebar label
// common.nav.operator.warranty. The sidebar entry itself is wired in #1545;
// its key lives here so that ticket does not need to touch the i18n files.
// operator.warranty.dispute.* is the warranty-dispute evidence page
// (/operator/disputes/warranty/:claimId, #2025) plus its ruling form
// (#2107); detail.viewDispute is the Claim detail page's link to it,
// wired in the next ticket (#2026).
// Key sets across languages are kept identical via Record<keyof typeof en,
// string>. Claim and repair statuses use their own keys here: common.status.*
// names Job / Assignment statuses, where open / accepted mean something else.
export default {
  "common.nav.operator.warranty": "Warranty claims",
  "operator.warranty.metaTitle": "Warranty claims · Worko",
  // Queue list page: read-only.
  "operator.warranty.title": "Warranty claims",
  "operator.warranty.description":
    "Warranty claims waiting for an Operator: refused by the original Worker, timed out, reassigned to another Worker, or with the Recovery of the refund escalated.",
  "operator.warranty.column.job": "Job",
  "operator.warranty.column.requester": "Requester",
  "operator.warranty.column.worker": "Original Worker",
  "operator.warranty.column.status": "Status",
  "operator.warranty.column.raisedAt": "Raised",
  "operator.warranty.empty": "No warranty claims waiting for an Operator.",
  "operator.warranty.emptyAll": "No warranty claims yet.",
  // All view's page header (#2983): the queue page's description follows
  // the view; the default queue keeps the description above.
  "operator.warranty.descriptionAll":
    "All warranty claims, including redone and closed ones.",
  // View filter (#2950): the default queue keeps its #1544 meaning; ?view=all
  // is a read-only browsing view listing claims in every status.
  "operator.warranty.viewLabel": "Filter warranty claims",
  "operator.warranty.view.queue": "Pending",
  "operator.warranty.view.all": "All",
  // All nine claim statuses (wording follows the Requester's
  // requester.jobDetail.warranty.status.*, phrased neutrally for the
  // Operator; guaranteed matches the dispute evidence page's key).
  "operator.warranty.claimStatus.open": "Waiting for Worker response",
  "operator.warranty.claimStatus.accepted": "Worker accepted the repair",
  "operator.warranty.claimStatus.repairSubmitted":
    "Repair submitted, awaiting Requester review",
  "operator.warranty.claimStatus.closed": "Closed",
  "operator.warranty.claimStatus.refused": "Refused",
  "operator.warranty.claimStatus.timedOut": "Timed out",
  "operator.warranty.claimStatus.guaranteed": "Refunded under the Guarantee",
  "operator.warranty.claimStatus.recoveryEscalated":
    "Recovery of the refund escalated",
  "operator.warranty.claimStatus.reassigned": "Reassigned",
  // Detail page: the claim and its latest reassigned repair.
  "operator.warranty.detail.metaTitle": "Warranty claim · Worko",
  "operator.warranty.detail.title": "Warranty claim",
  "operator.warranty.detail.back": "Back to warranty claims",
  "operator.warranty.detail.claim": "Claim",
  "operator.warranty.detail.description": "Description",
  "operator.warranty.detail.descriptionLang": "Original language",
  // Repair evidence on the claim card (#2804): shown only when the original
  // Worker has submitted a repair. The note is user content: original text
  // only (no translation), labelled with its original language.
  "operator.warranty.detail.repairSubmittedAt": "Repair submitted at",
  "operator.warranty.detail.repairPhotos": "Repair photos",
  "operator.warranty.detail.repairNote": "Repair note",
  "operator.warranty.detail.repairPhotoAlt": "Repair photo",
  // Link to the other claim that blocks reassigning (#1698).
  "operator.warranty.detail.blockingClaimLink": "Open that claim",
  "operator.warranty.repair.title": "Reassigned repair",
  "operator.warranty.repair.worker": "Worker",
  "operator.warranty.repair.fee": "Repair fee",
  "operator.warranty.repair.status": "Status",
  "operator.warranty.repair.assignedAt": "Assigned at",
  "operator.warranty.repair.status.assigned": "Assigned",
  "operator.warranty.repair.status.submitted": "Submitted",
  "operator.warranty.repair.status.completed": "Completed",
  "operator.warranty.repair.status.timedOut": "Timed out",
  "operator.warranty.repair.status.cancelled": "Cancelled",
  // Detail page forms (#1546): reassigning and cancelling are finance only (ADR 0006).
  "operator.warranty.assign.title": "Reassign repair",
  "operator.warranty.assign.description": "Assign another Worker to redo the work.",
  "operator.warranty.assign.workerId": "Worker id",
  "operator.warranty.assign.workerIdHelp":
    "The account id of another Worker, e.g. worker-2. It cannot be the original Worker.",
  "operator.warranty.assign.fee": "Repair fee (NZD)",
  "operator.warranty.assign.feeHelp":
    "Paid by the platform when the Requester confirms the repair. More than NZ$0 and no more than what is still available for this Job.",
  "operator.warranty.assign.submit": "Reassign",
  "operator.warranty.assign.submitting": "Reassigning…",
  "operator.warranty.cancel.submit": "Cancel reassignment",
  "operator.warranty.cancel.submitting": "Cancelling…",
  "operator.warranty.cancel.title": "Cancel reassignment",
  "operator.warranty.cancel.body":
    "The reassigned Worker is released and the claim goes back to the queue. Nothing is paid.",
  "operator.warranty.cancel.button": "Cancel reassignment",
  "operator.warranty.form.error.workerId":
    "This Worker cannot be assigned. Enter the account id of another Worker; it cannot be the original Worker.",
  // The reassigned Worker is currently banned (#3329): its own key so the
  // operator sees why, without revealing the ban reason.
  "operator.warranty.form.error.workerBanned":
    "This Worker is currently banned and cannot be assigned.",
  "operator.warranty.form.error.fee":
    "Enter a repair fee above NZ$0 that is no more than what is still available for this Job.",
  // Assign rejected because the fee exceeds the Job's remaining Guarantee
  // allowance (#3447): {amount} is the remaining allowance from the store's
  // over-cap branch, filled by code with split/join — t() has no
  // interpolation. Same wording family as dispute.verdict.form.error.amountOverCap.
  "operator.warranty.form.error.feeOverCap":
    "The repair fee exceeds the remaining Guarantee allowance of {amount} for this job. Enter a smaller fee and submit again.",
  "operator.warranty.form.error.conflict":
    "This claim has changed since you opened the page. Refresh it to see the current state.",
  // Another claim on the same assignment is still in progress (#1698): shown
  // instead of the reassign form and as the 409 alert after a blocked POST.
  "operator.warranty.form.error.blocked":
    "Another warranty claim on this job is still in progress. Finish it before reassigning the repair.",
  "operator.warranty.form.error.invalid_intent":
    "The form wasn't submitted correctly. Refresh the page and try again.",
  // Warranty-dispute evidence page (#2025): read-only, keyed by claimId.
  "operator.warranty.dispute.metaTitle": "Warranty dispute · Worko",
  "operator.warranty.dispute.title": "Warranty dispute",
  "operator.warranty.dispute.description": "Claim description",
  "operator.warranty.dispute.worker": "Original Worker",
  "operator.warranty.dispute.status": "Claim status",
  // Shown once a confirmed refund ruling has moved the Claim to guaranteed
  // (#2109); same wording as requester.jobDetail.warranty.status.guaranteed.
  "operator.warranty.dispute.claimStatus.guaranteed":
    "Refunded under the Guarantee",
  // Since #2950 claimStatusLabelKey covers every status, so the evidence
  // page's statusLabel is never null in practice; this fallback stays for
  // a null label instead of showing nothing.
  "operator.warranty.dispute.statusFallback": "Other status",
  "operator.warranty.dispute.statement": "Dispute statement",
  "operator.warranty.dispute.photos": "Photos",
  "operator.warranty.dispute.raisedAt": "Raised",
  // Read-only ruling block on the evidence page (#2106); wording follows
  // operator.disputeEvidence.ruling.*.
  "operator.warranty.dispute.verdict.title": "Ruling status",
  "operator.warranty.dispute.verdict.status": "Status",
  "operator.warranty.dispute.verdict.status.pending": "Not ruled",
  "operator.warranty.dispute.verdict.status.awaitingConfirmation":
    "Pending finance confirmation",
  "operator.warranty.dispute.verdict.status.resolved": "Resolved",
  "operator.warranty.dispute.verdict.kind": "Ruling",
  "operator.warranty.dispute.verdict.kind.refund": "Refund",
  "operator.warranty.dispute.verdict.kind.reject": "Reject",
  "operator.warranty.dispute.verdict.amount": "Refund amount",
  // Ruling form on the evidence page (#2107): both general and finance
  // operators may submit; only refunds carry an amount. Wording follows
  // operator.disputeEvidence.form.*.
  "operator.warranty.dispute.verdict.form.title": "Submit ruling",
  "operator.warranty.dispute.verdict.form.kindLabel": "Ruling",
  "operator.warranty.dispute.verdict.form.kind.refund": "Refund",
  "operator.warranty.dispute.verdict.form.kind.reject": "Reject",
  "operator.warranty.dispute.verdict.form.amount": "Refund amount (NZD)",
  "operator.warranty.dispute.verdict.form.amountHelp":
    "More than NZ$0 and no more than the remaining Guarantee allowance for this job (refunds already paid and repair fees are deducted). Rejections carry no amount.",
  "operator.warranty.dispute.verdict.form.submit": "Submit ruling",
  "operator.warranty.dispute.verdict.form.saving": "Submitting",
  "operator.warranty.dispute.verdict.form.error.amount":
    "Enter a refund amount above NZ$0 and no more than the remaining Guarantee allowance for this job (refunds already paid and repair fees are deducted).",
  "operator.warranty.dispute.verdict.form.error.amountOverCap":
    "The refund amount exceeds the remaining Guarantee allowance of {amount} for this job. Enter a smaller amount and submit again.",
  "operator.warranty.dispute.verdict.form.error.kind":
    "Choose one of the ruling options.",
  "operator.warranty.dispute.verdict.form.error.conflict":
    "This dispute has already been ruled on or resolved. Reload the page to see the current state.",
  // Finance confirmation on the evidence page (#2138): only a finance
  // operator other than the submitter sees the button. Wording follows
  // operator.disputeEvidence.confirm.*.
  "operator.warranty.dispute.verdict.confirm.button": "Confirm ruling",
  "operator.warranty.dispute.verdict.confirm.saving": "Confirming",
  // Confirm rejected because the refund exceeds the Job's remaining
  // Guarantee allowance (#3186): {amount} is filled by code with
  // split/join — t() has no interpolation.
  "operator.warranty.dispute.verdict.confirm.error.overCap":
    "Amount exceeds the Job's remaining Guarantee of {amount}. Return it for resubmission.",
  // Return-for-resubmission button beside the awaiting verdict (#3186):
  // same four-eyes rule as confirm (finance, not the submitter). #3308:
  // "reject" is reserved for the Operator's verdict option, so the button
  // no longer says "Reject".
  "operator.warranty.dispute.verdict.reject.button":
    "Return for resubmission",
  "operator.warranty.dispute.verdict.reject.saving": "Returning…",
  "operator.warranty.dispute.verdict.confirm.selfSubmitted":
    "A ruling you submitted must be confirmed by another finance operator.",
  // Refund verdict whose claim has moved past refused/timedOut can never
  // be confirmed (core rejects with 409) — say so instead of showing a
  // dead-end button (#2145).
  "operator.warranty.dispute.verdict.confirm.claimNotRefundable":
    "This refund verdict can't be confirmed: the claim is no longer refused or timed out (e.g. already guaranteed or reassigned).",
  // Link from the Claim detail page to this evidence page (#2026).
  "operator.warranty.detail.viewDispute": "View dispute",
};
