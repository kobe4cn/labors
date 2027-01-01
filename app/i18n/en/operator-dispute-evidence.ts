// English dictionary, keys for the Operator dispute evidence page
// (operator.disputeEvidence.*). Key sets across languages are kept
// identical via Record<keyof typeof en, string>. Assignment status names
// reuse common.status.*; Variation status names are page-specific because
// common.status covers Job/Assignment states only. User content (evidence
// note, rejection reason, dispute statement, chat bodies) is shown as
// written — no page-level labels needed for it.
export default {
  "operator.disputeEvidence.metaTitle": "Dispute evidence · Worko",
  "operator.disputeEvidence.title": "Dispute evidence",
  "operator.disputeEvidence.description":
    "Read-only history of this assignment for the decision: evidence, Rework, variations, dispute and chat.",
  "operator.disputeEvidence.backToList": "Back to disputes",
  "operator.disputeEvidence.section.evidence": "Completion evidence",
  "operator.disputeEvidence.section.location": "Location",
  // Location rows (#1523): Check-in and completion coordinates with a link
  // that opens Google Maps in a new tab (same wording as the Worker page's
  // "Open in Maps"); "Location not provided" when no location was captured.
  "operator.disputeEvidence.location.checkIn": "Check-in",
  "operator.disputeEvidence.location.completion": "Completion",
  "operator.disputeEvidence.location.openInMaps": "Open in Maps",
  "operator.disputeEvidence.location.none": "Location not provided",
  // Location check (#1902): distance to the comparison point (Job address;
  // a delivery job's completion compares the dropoff) and the mismatch
  // badge. Wording matches the Requester acceptance rows (#1901): the row
  // never names the comparison point. {m} / {km} are filled by code with
  // split/join — t() has no interpolation.
  "operator.disputeEvidence.location.exactMeters": "{m} m away",
  "operator.disputeEvidence.location.exactKm": "{km} km away",
  "operator.disputeEvidence.location.estimate":
    "about {km} km (estimated by suburb)",
  "operator.disputeEvidence.location.mismatch": "Location Mismatch",
  "operator.disputeEvidence.section.ruling": "Ruling status",
  "operator.disputeEvidence.section.rework": "Rework",
  "operator.disputeEvidence.section.variations": "Variations",
  "operator.disputeEvidence.section.dispute": "Dispute statement",
  "operator.disputeEvidence.section.chat": "Chat history",
  "operator.disputeEvidence.empty.evidence":
    "No completion evidence submitted yet.",
  "operator.disputeEvidence.empty.rework":
    "No Rework has been ordered for this assignment.",
  "operator.disputeEvidence.empty.variations":
    "No variations on this assignment.",
  "operator.disputeEvidence.empty.dispute":
    "No dispute record or statement yet.",
  // #2805：两次打回发起、没有 Dispute 记录的单，「Dispute 说明」回落到
  // Requester 第二次打回（Open a Dispute）时填的原因，上方出这行标注。
  "operator.disputeEvidence.dispute.fromRequesterRejection":
    "Reason the Requester gave when opening the Dispute",
  "operator.disputeEvidence.empty.chat": "No messages in this assignment.",
  "operator.disputeEvidence.rework.evidencePhotos":
    "Completion photos at the time of this rejection",
  "operator.disputeEvidence.ruling.status.none": "Not ruled",
  "operator.disputeEvidence.ruling.status.pendingFinance":
    "Pending finance confirmation",
  "operator.disputeEvidence.ruling.status.resolved": "Resolved",
  "operator.disputeEvidence.ruling.status.reworkOrdered": "Rework ordered",
  "operator.disputeEvidence.ruling.submittedBy": "Submitted by",
  "operator.disputeEvidence.ruling.submittedAt": "Submitted at",
  "operator.disputeEvidence.ruling.confirmedBy": "Confirmed by",
  "operator.disputeEvidence.ruling.confirmedAt": "Confirmed at",
  // #1350：Requester 交终裁的留痕（#1349 写入），有值才渲染。
  "operator.disputeEvidence.ruling.escalatedBy": "Escalated by",
  "operator.disputeEvidence.ruling.escalatedAt": "Escalated at",
  "operator.disputeEvidence.ruling.empty": "—",
  // Ruling form (#1293 money kinds; #1294 adds Rework; #1295 adds finance
  // confirmation): both general and finance operators may submit; only
  // finance confirms money verdicts. Percent input is Worker's share, two
  // decimal places at most.
  "operator.disputeEvidence.ruling.verdict": "Ruling",
  "operator.disputeEvidence.ruling.workerShare": "Worker share",
  "operator.disputeEvidence.ruling.reworkHint":
    "A Rework was ordered for this dispute; the Requester escalated it back and it awaits a final ruling from an Operator.",
  // #2398: Rework past its 48-hour deadline auto-returns to disputed
  // without an escalation record; the page shows this hint instead.
  "operator.disputeEvidence.ruling.reworkExpiredHint":
    "The Rework deadline passed without resubmission; this dispute is back with an Operator for a final ruling.",
  "operator.disputeEvidence.form.kindLabel": "Ruling",
  "operator.disputeEvidence.form.kind.payWorker": "Pay worker in full",
  "operator.disputeEvidence.form.kind.refundRequester":
    "Refund requester in full",
  "operator.disputeEvidence.form.kind.split": "Split by percentage",
  "operator.disputeEvidence.form.kind.rework": "Order Rework",
  "operator.disputeEvidence.form.workerPercent": "Worker share (%)",
  "operator.disputeEvidence.form.workerPercentHelp":
    "More than 0 and less than 100, up to two decimal places. The remainder goes to the requester. To pay or refund in full, choose the full option instead.",
  "operator.disputeEvidence.form.preview.base": "Split base",
  "operator.disputeEvidence.form.preview.worker": "Worker receives",
  "operator.disputeEvidence.form.preview.requester": "Refunded to requester",
  // Bad-faith flag checkbox (#1323, GLOSSARY "Bad-faith Flag"): shown only
  // with a money verdict; the reason is audit-only and never shown to the
  // worker or the requester (#439 shows a neutral notice instead).
  "operator.disputeEvidence.form.badFaith.label":
    "Flag the requester for bad faith",
  "operator.disputeEvidence.form.badFaith.help":
    "Records a bad-faith flag against this requester. The reason is kept for audit and is never shown to the worker or the requester.",
  "operator.disputeEvidence.form.badFaith.reason":
    "Reason for the bad-faith flag",
  "operator.disputeEvidence.form.badFaith.reasonHelp":
    "Plain text, at most 500 characters, no tabs or line breaks.",
  // 理由的字段错误码（parseStrictText 的三种，#2175）：裁决表单与撤销
  // 理由表单（#1324 拆 3/3）共用这一组键。措辞中性（#1324 拆 3/3）：
  // 两个表单的主语不同（打标记的理由 / 撤销的理由），文案不带具体
  // 主语，共用才不串味；#2175 原措辞照
  // requester.jobDetail.reject.error.reason.*，已废弃。
  "operator.disputeEvidence.badFaithReason.error.required":
    "Enter a reason.",
  "operator.disputeEvidence.badFaithReason.error.invalidCharacters":
    "The reason can't contain control characters such as tabs or line breaks.",
  "operator.disputeEvidence.badFaithReason.error.tooLong":
    "The reason must be 500 characters or fewer.",
  // Bad-faith flag card (#2174, GLOSSARY "Bad-faith Flag"): history of
  // this requester's flag / revocation events and the current state. The
  // reason is audit-only and is never shown to the worker or the
  // requester (#439 shows a neutral notice instead). With no records the
  // card shows only the "Not flagged" badge and the empty text, no table;
  // while the flag is active the card also carries the revoke form
  // (#1324, part 3/3).
  "operator.disputeEvidence.section.badFaith": "Bad-faith flag",
  "operator.disputeEvidence.badFaith.status.flagged": "Flagged",
  "operator.disputeEvidence.badFaith.status.clear": "Not flagged",
  "operator.disputeEvidence.badFaith.column.action": "Action",
  "operator.disputeEvidence.badFaith.column.operator": "By",
  "operator.disputeEvidence.badFaith.column.at": "Time",
  "operator.disputeEvidence.badFaith.column.reason": "Reason",
  "operator.disputeEvidence.badFaith.action.flag": "Flag",
  "operator.disputeEvidence.badFaith.action.revoke": "Revoke",
  "operator.disputeEvidence.badFaith.empty": "No flag or revocation records.",
  // Verdict rejections card (#3670, DSP-012): every rejected finance
  // confirmation on this dispute, in the order they happened, with the
  // rejection reason as the sixth column (#3815); a record without a
  // reason shows the fixed "none" wording. The rejected ruling reuses the
  // verdict wording (kind and, for splits, the worker share). Header
  // wording avoids the bare "By" / "Time" of the Bad-faith table on
  // purpose: e2e locators and negative assertions must stay scoped to
  // the card ("Reason" is shared with that table, so scoping is the only
  // way to tell the two apart).
  "operator.disputeEvidence.section.verdictRejections": "Verdict rejections",
  "operator.disputeEvidence.verdictRejections.empty": "No verdict rejections.",
  "operator.disputeEvidence.verdictRejections.column.rejectedBy":
    "Rejected by",
  "operator.disputeEvidence.verdictRejections.column.rejectedAt":
    "Rejected at",
  "operator.disputeEvidence.verdictRejections.column.verdict":
    "Rejected ruling",
  "operator.disputeEvidence.verdictRejections.column.submittedBy":
    "Submitted by",
  "operator.disputeEvidence.verdictRejections.column.submittedAt":
    "Submitted at",
  "operator.disputeEvidence.verdictRejections.column.reason": "Reason",
  "operator.disputeEvidence.verdictRejections.reason.none":
    "— (no reason recorded)",
  // Revoke form (#1324, part 3/3): shown in the card while the flag is
  // active; reason help text is shared with the verdict form's reason
  // (form.badFaith.reasonHelp). The success notice is brought back via a
  // URL parameter after the redirect (no in-process flash).
  "operator.disputeEvidence.badFaith.revoke.title": "Revoke this flag",
  "operator.disputeEvidence.badFaith.revoke.reason":
    "Reason for revocation",
  "operator.disputeEvidence.badFaith.revoke.submit": "Revoke flag",
  "operator.disputeEvidence.badFaith.revoke.saving": "Revoking",
  "operator.disputeEvidence.badFaith.revoke.success":
    "Flag revoked. This requester is no longer flagged.",
  // No-show appeal ruling (#2694, GLOSSARY "No-show"): kind = noShow
  // records offer exactly these two options, submitted via
  // resolveNoShowAppeal; the ruling resolves the appeal in one step — no
  // finance confirmation, so the resolved section shows no confirmed-by
  // rows and the verdict label reads from noShowVerdict, not verdictKind.
  "operator.disputeEvidence.noShow.form.kindLabel": "No-show appeal ruling",
  "operator.disputeEvidence.noShow.kind.noShowOverturned":
    "Overturn the No-show (the appeal is upheld)",
  "operator.disputeEvidence.noShow.kind.noShowUpheld":
    "Keep the No-show (the appeal is rejected)",
  "operator.disputeEvidence.noShow.form.submit": "Submit No-show ruling",
  "operator.disputeEvidence.noShow.form.saving": "Submitting",
  "operator.disputeEvidence.noShow.verdict.noShowOverturned":
    "No-show overturned (appeal upheld)",
  "operator.disputeEvidence.noShow.verdict.noShowUpheld":
    "No-show upheld (appeal rejected)",
  "operator.disputeEvidence.form.submit": "Submit ruling",
  "operator.disputeEvidence.form.saving": "Submitting",
  "operator.disputeEvidence.form.error.invalid_kind":
    "Choose one of the ruling options.",
  "operator.disputeEvidence.form.error.invalid_percent":
    "Enter the worker share as a percentage more than 0 and less than 100, with at most two decimal places.",
  // 只留给 core 的兜底路径（#2175：理由的错误在路由层按错误码逐个报，
  // 这条走不到的路径保留笼统文案）。
  "operator.disputeEvidence.form.error.badFaithReasonInvalid":
    "The reason contains characters that are not allowed or is too long.",
  "operator.disputeEvidence.form.error.conflict":
    "This dispute has already been confirmed, the ruling was rejected or changed, or it is no longer disputed. Reload the page to see the current state.",
  // Revoke-specific conflict (#1324, part 3/3): separate from the ruling's
  // conflict — the two forms share the page, the notices must not mix.
  "operator.disputeEvidence.form.error.revokeConflict":
    "This requester is no longer flagged, so there is nothing to revoke. Reload the page to see the current state.",
  "operator.disputeEvidence.confirm.submit": "Confirm ruling",
  "operator.disputeEvidence.confirm.title": "Confirm ruling",
  "operator.disputeEvidence.confirm.verdict": "Ruling: ",
  "operator.disputeEvidence.confirm.saving": "Confirming",
  "operator.disputeEvidence.confirm.button": "Confirm and resolve",
  "operator.disputeEvidence.confirm.object": "Job: ",
  "operator.disputeEvidence.confirm.hint":
    "Confirming writes this ruling to the ledger and resolves the dispute. It cannot be undone.",
  "operator.disputeEvidence.confirm.selfSubmitted":
    "A ruling you submitted must be confirmed by another finance operator.",
  "operator.disputeEvidence.confirm.reject": "Reject ruling",
  "operator.disputeEvidence.confirm.rejecting": "Rejecting",
  "operator.disputeEvidence.confirm.rejectHint":
    "Rejecting returns the dispute to unruled so the operator can submit a new ruling. It does not move money.",
  "operator.disputeEvidence.confirm.invalidSubmittedAt":
    "This request did not include the submitted time recorded when the page loaded. Reload the page and try again.",
  // Rejection reason (#3814): required before "Reject ruling" can be
  // submitted. The reason is single-line text — the server rejects line
  // breaks and other control characters, so the help text says so up front
  // (a textarea invites Enter). {count} / {max} are filled by code.
  "operator.disputeEvidence.confirm.rejectReason": "Rejection reason",
  "operator.disputeEvidence.confirm.rejectReasonHelp":
    "Required. Single line only — line breaks are not allowed.",
  "operator.disputeEvidence.confirm.rejectReasonCount":
    "{count}/{max} characters",
  "operator.disputeEvidence.confirm.rejectReasonTooLongHint":
    "Over {max} characters. Shorten the reason before rejecting.",
  "operator.disputeEvidence.confirm.rejectReason.error.required":
    "Enter a rejection reason.",
  "operator.disputeEvidence.confirm.rejectReason.error.invalidCharacters":
    "The rejection reason contains characters that are not allowed. Write it on a single line, without line breaks, tabs or invisible characters.",
  "operator.disputeEvidence.confirm.rejectReason.error.tooLong":
    "The rejection reason must be {max} characters or fewer.",
  "operator.disputeEvidence.variationStatus.pending": "Pending approval",
  "operator.disputeEvidence.variationStatus.approved": "Approved",
  "operator.disputeEvidence.variationStatus.rejected": "Rejected",
  // #3760: approved but unpaid within the response window, auto-closed;
  // business handling same as rejected (see ADR 0018).
  "operator.disputeEvidence.variationStatus.expiredUnpaid":
    "Expired (unpaid)",
};
