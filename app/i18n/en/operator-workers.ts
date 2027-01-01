// English dictionary, keys for the Operator worker-ban pages
// (operator.workers.*): the read-only worker list (#2013), the ban / unban
// forms on that same list (#2014), and the per-worker ban history detail
// page (#2015). All keys the three tickets need are added in #2013 so the
// later tickets do not touch the i18n files; the sidebar entry is wired in
// #1940 (common.nav.operator.workers is not part of this file yet).
// The term is "Ban" everywhere — never "suspension" (GLOSSARY). Key sets
// across languages are kept identical via Record<keyof typeof en, string>.
export default {
  // List page (#2013): read-only table of every worker.
  "operator.workers.metaTitle": "Workers · Worko",
  "operator.workers.title": "Workers",
  "operator.workers.description":
    "Every worker on the platform with their current ban status.",
  "operator.workers.column.worker": "Worker",
  "operator.workers.column.status": "Status",
  "operator.workers.column.expires": "Expiry",
  "operator.workers.status.banned": "Banned",
  "operator.workers.status.notBanned": "Not banned",
  "operator.workers.noExpiry": "No expiry",
  "operator.workers.empty": "No workers yet.",
  // Search box on the list page (#3806, #3736 part 3/3): the ?q= query
  // matches a display name substring or the last digits of a phone number
  // (the number itself is never shown — ADR 0013).
  "operator.workers.search.label": "Search workers",
  "operator.workers.search.placeholder": "Name or last digits of phone",
  "operator.workers.search.submit": "Search",
  "operator.workers.search.empty": "No matching workers",
  // Ban / unban forms on the list page (#2014); the unban form reuses the
  // reason label and help from the ban form.
  "operator.workers.ban.title": "Ban worker",
  "operator.workers.ban.reason": "Reason",
  "operator.workers.ban.reasonHelp": "The worker will see this reason.",
  "operator.workers.ban.expires": "Expiry date (optional)",
  "operator.workers.ban.expiresHelp":
    "The ban lasts through this day (inclusive) in NZ time. Leave empty for a ban without an expiry.",
  "operator.workers.ban.submit": "Ban",
  "operator.workers.ban.submitting": "Banning…",
  "operator.workers.unban.submit": "Unban",
  "operator.workers.unban.submitting": "Unbanning…",
  // Form errors (#2014), keyed by the core error code (WorkerBanErrorCode).
  "operator.workers.form.error.invalid_reason":
    "The reason is invalid. Enter text that is not empty and contains no control characters.",
  "operator.workers.form.error.invalid_expires_at":
    "The expiry date is invalid. Enter a date after today in NZ time, or leave it empty.",
  "operator.workers.form.error.invalid_worker": "This worker does not exist.",
  "operator.workers.form.error.already_banned":
    "This worker is already banned.",
  "operator.workers.form.error.not_banned":
    "This worker is not currently banned.",
  // Worker detail page (#2015, title per #2699): h1 is the worker's name.
  "operator.workers.detail.metaTitle": "Ban history · Worko",
  "operator.workers.detail.fallbackTitle": "Worker details",
  "operator.workers.detail.history.title": "Ban history",
  "operator.workers.detail.back": "Back to workers",
  "operator.workers.detail.column.action": "Action",
  "operator.workers.detail.column.operator": "Operator",
  "operator.workers.detail.column.at": "Time",
  "operator.workers.detail.column.reason": "Reason",
  "operator.workers.detail.column.expires": "Expiry",
  "operator.workers.detail.action.ban": "Ban",
  "operator.workers.detail.action.unban": "Unban",
  "operator.workers.detail.empty": "No ban history.",
  // Read-only identity verification section (#2649, 15b/15; #2683 merged in).
  // Legal name and ID number are not shown on this page (decided
  // 2026-12-23, ADR 0021). The status and document type values reuse the
  // existing identity.status.* / identity.documentType.* keys; the photo
  // captions and alt texts reuse identity.review.*.
  "operator.workers.detail.identity.title": "Identity verification",
  "operator.workers.detail.identity.documentType": "Document type",
  "operator.workers.detail.identity.expiresOn": "Expiry date",
  "operator.workers.detail.identity.reviewedAt": "Last reviewed",
  "operator.workers.detail.identity.notReviewed": "Not reviewed yet",
  "operator.workers.detail.identity.rejectReason": "Latest rejection reason",
  "operator.workers.detail.identity.idPhotoDeleted": "ID photo deleted",
  // Work rights (#2760, ADR 0023): the type value reuses identity.workRights
  // .type.*; the visa number is not shown on this page.
  "operator.workers.detail.identity.workRightsType": "Work rights type",
  "operator.workers.detail.identity.visaExpiresOn": "Visa expiry date",
  // Work rights proof file (#2825, UAT R4 Q2): same /photos/:ref access
  // control as the ID photo (Operator only, everyone else gets a 404).
  // Deleted by the retention rule shows the deleted text; not submitted or
  // a malformed ref renders no row at all.
  "operator.workers.detail.identity.workRightsProof": "Work rights proof",
  "operator.workers.detail.identity.workRightsProofAlt":
    "Work rights proof submitted by the Worker",
  "operator.workers.detail.identity.workRightsProofDeleted":
    "Work rights proof deleted",
  // Retention hold “under investigation” (#2650, 15c/15): marking form
  // (reason required) and the hold display (who, when, why). The reason
  // may contain personal information (ADR 0021) — it is only echoed on
  // this page, never logged.
  "operator.workers.detail.identity.hold.set": "Mark under investigation",
  "operator.workers.detail.identity.hold.setSubmitting": "Marking…",
  "operator.workers.detail.identity.hold.clear": "Remove hold",
  "operator.workers.detail.identity.hold.clearSubmitting": "Removing…",
  "operator.workers.detail.identity.hold.reasonLabel": "Reason",
  "operator.workers.detail.identity.hold.banner":
    "Under investigation: photo deletion paused",
  "operator.workers.detail.identity.hold.setBy": "Set by",
  "operator.workers.detail.identity.hold.at": "Set at",
  "operator.workers.detail.identity.hold.reason": "Reason",
  "operator.workers.detail.identity.hold.error.reasonMissing":
    "Enter a reason to mark this worker.",
  "operator.workers.detail.identity.hold.error.reasonTooLong":
    "The reason must not exceed 500 characters.",
  "operator.workers.detail.identity.hold.error.invalidCharacters":
    "The reason is invalid. Enter text that is not empty and contains no control characters.",
  // Bank account card (#2825, UAT R4 Q2): masked number only (ADR 0015 —
  // the full account number appears only on the finance Payout pages).
  // Shown to both general and finance operators; nothing filled in yet
  // shows the empty text.
  "operator.workers.detail.bank.title": "Bank account",
  "operator.workers.detail.bank.accountName": "Account name",
  "operator.workers.detail.bank.accountNumber": "Account number",
  "operator.workers.detail.bank.updatedAt": "Last updated",
  "operator.workers.detail.bank.empty": "No bank account on file",
  // Credential section (#2827, UAT R4 Q2): read-only list of all the
  // worker's credentials — type, state and expiry. State labels reuse the
  // worker's own keys (worker.credentials.state.*) so the two pages always
  // match (decided on this issue). Photos and licence numbers stay on
  // /operator/credentials.
  "operator.workers.detail.credentials.title": "Credentials",
  "operator.workers.detail.credentials.column.type": "Credential",
  "operator.workers.detail.credentials.column.state": "Status",
  "operator.workers.detail.credentials.column.expiresOn": "Expires on",
  "operator.workers.detail.credentials.empty": "No credentials submitted yet.",
  // Reliability section (#2820, UAT R4 G2-a): read-only, same read-path as
  // the worker's own page (/worker/me, worker.me.reliability.*) — terms are
  // kept identical. The overturned No-show row is new on this page: the
  // worker's own page skips it entirely (#2692), here it is listed with the
  // refunded points. Scores, the grab threshold and the refund amount come
  // from RELIABILITY_CONFIG via the loader — nothing is hardcoded here.
  "operator.workers.detail.reliability.section": "Reliability",
  "operator.workers.detail.reliability.score": "Reliability score",
  "operator.workers.detail.reliability.threshold": "Minimum score to grab",
  "operator.workers.detail.reliability.statusOk": "Normal",
  "operator.workers.detail.reliability.statusLow":
    "Score too low to grab new jobs",
  "operator.workers.detail.reliability.statusSuspendedBefore":
    "Can't grab new jobs until",
  "operator.workers.detail.reliability.column.kind": "Type",
  "operator.workers.detail.reliability.column.day": "Date",
  "operator.workers.detail.reliability.column.points": "Points",
  "operator.workers.detail.reliability.light": "Light abandonment",
  "operator.workers.detail.reliability.heavy": "Heavy abandonment",
  "operator.workers.detail.reliability.afterStart": "Abandonment after the start",
  "operator.workers.detail.reliability.noShow": "No-show",
  "operator.workers.detail.reliability.disputeLoss": "Dispute lost",
  "operator.workers.detail.reliability.recoveryRefused": "Warranty repair refused",
  "operator.workers.detail.reliability.recoveryTimedOut": "Warranty repair timed out",
  "operator.workers.detail.reliability.overturned":
    "Overturned, {n} points refunded",
  "operator.workers.detail.reliability.overturnedBadge": "Overturned",
  "operator.workers.detail.reliability.empty": "No deductions yet.",
  "operator.workers.detail.reliability.lookback":
    "Only events in the last 90 days count.",
};
