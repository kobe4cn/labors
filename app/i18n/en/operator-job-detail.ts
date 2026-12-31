// English dictionary, keys for the Operator job detail page (operator.jobDetail.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "operator.jobDetail.metaTitle": "Job · Worko",
  // Job detail page (#706, manual ops review 2/3): read-only, for phone checks.
  "operator.jobDetail.description":
    "Read-only job details for manual phone checks.",
  "operator.jobDetail.backToList": "Back to jobs",
  // Finance-only entry to the external refund registration page (#2094).
  "operator.jobDetail.registerExternalRefund": "Register external refunds",
  // Finance-only entry to the funds ledger page (#2822).
  "operator.jobDetail.viewLedger": "Funds ledger",
  "operator.jobDetail.section.job": "Job",
  "operator.jobDetail.section.requester": "Requester",
  "operator.jobDetail.section.worker": "Current worker",
  // No-show block (#2735): shown when the job has an assignment judged
  // No-show; badge and timeline labels follow the worker-side wording.
  "operator.jobDetail.section.noShow": "No-show",
  "operator.jobDetail.noShow.badge": "No-show",
  "operator.jobDetail.noShow.badgeOverturned":
    "No-show overturned (appeal upheld)",
  "operator.jobDetail.noShow.timelineNode": "No-show",
  "operator.jobDetail.noShow.timelineNode.appealUpheld": "Appeal upheld",
  "operator.jobDetail.field.description": "Description",
  "operator.jobDetail.field.address": "Address",
  "operator.jobDetail.field.dropoff": "Drop-off address",
  "operator.jobDetail.field.timeWindow": "Time window",
  "operator.jobDetail.field.price": "Job price",
  "operator.jobDetail.field.status": "Status",
  "operator.jobDetail.field.name": "Name",
  "operator.jobDetail.field.phone": "Phone",
  "operator.jobDetail.field.organization": "Organization",
  "operator.jobDetail.field.tier": "Tier",
  "operator.jobDetail.field.assignmentStatus": "Assignment status",
  // Event log section (#2821, UAT R4 G2-b): every Assignment of this Job in
  // chronological order. Rows never carry coordinates — the detail column
  // shows the rounded distance tier only (ADR 0017).
  "operator.jobDetail.section.events": "Events",
  "operator.jobDetail.events.col.event": "Event",
  "operator.jobDetail.events.col.time": "Time",
  "operator.jobDetail.events.col.person": "Person",
  "operator.jobDetail.events.col.detail": "Detail",
  "operator.jobDetail.events.empty": "No events yet.",
  "operator.jobDetail.events.event.grab": "Grab",
  "operator.jobDetail.events.event.checkIn": "Checked in",
  "operator.jobDetail.events.event.evidence": "Completion evidence submitted",
  // Same Assignment submitted more than once (resubmission after rework,
  // #3422): the nth submission is numbered; a single submission uses the
  // unnumbered key above. Numbered per Assignment, not per Job.
  "operator.jobDetail.events.event.evidenceNumbered":
    "Completion evidence submitted (#{n})",
  // Rejection and acceptance events (#3023, UAT R5-03): GLOSSARY uses
  // "Rework" for 打回; the manual/auto split is a detail on the Accepted
  // row, not a separate kind.
  "operator.jobDetail.events.event.rejected": "Rework requested",
  "operator.jobDetail.events.event.accepted": "Accepted",
  "operator.jobDetail.events.event.abandon": "Abandoned",
  "operator.jobDetail.events.event.noShow": "No-show",
  "operator.jobDetail.events.event.noShowOverturned":
    "No-show overturned (appeal upheld)",
  // Dispute events (#3024): one row per recorded action on the DisputeRecord,
  // person = the recorded actor (Glossary: Dispute; four-eyes for money
  // verdicts — finance confirms before the ruling takes effect).
  "operator.jobDetail.events.event.disputeRaised": "Dispute raised",
  "operator.jobDetail.events.event.reworkOrdered": "Rework ordered",
  "operator.jobDetail.events.event.disputeEscalated": "Escalated for ruling",
  "operator.jobDetail.events.event.verdictSubmitted": "Verdict submitted",
  "operator.jobDetail.events.event.verdictConfirmed": "Verdict confirmed",
  "operator.jobDetail.events.event.disputeResolved": "Dispute resolved",
  // Warranty Claim events (#3024, Glossary: Warranty Claim = repair at the
  // requester's expense): raise / respond / repair submitted / close, one row
  // per recorded action on the WarrantyClaim.
  "operator.jobDetail.events.event.warrantyRaised": "Warranty claim raised",
  "operator.jobDetail.events.event.warrantyResponded": "Warranty claim responded",
  "operator.jobDetail.events.event.warrantyRepairSubmitted": "Repair submitted",
  // Reassigned repair events (#3671): one row per recorded action on the
  // WarrantyRepair — assigned by the finance operator, submitted by the
  // reassigned Worker (not the claim's original Worker), cancelled by
  // finance. Timeout-ended repairs have no cancellation row.
  "operator.jobDetail.events.event.warrantyRepairAssigned": "Repair reassigned",
  "operator.jobDetail.events.event.warrantyReassignedRepairSubmitted":
    "Reassigned repair submitted",
  "operator.jobDetail.events.event.warrantyRepairCancelled":
    "Reassigned repair cancelled",
  "operator.jobDetail.events.event.warrantyClosed": "Warranty claim closed",
  // Person for system rows without an actor (rework-expiry auto-disputes,
  // warranty claims closed by the timeout rule — including claims later
  // guaranteed or reassigned, whose close time is still the timeout).
  "operator.jobDetail.events.person.system": "System",
  "operator.jobDetail.events.event.reopened": "Reopened for grabbing",
  "operator.jobDetail.events.autoGrab": "Auto grab",
  // Auto-acceptance marker (72-hour window); the person column reuses
  // events.person.system.
  "operator.jobDetail.events.acceptedAuto": "Auto-accepted",
  // Abandonment severity tiers (app/core/reliability.ts abandonmentSeverity).
  "operator.jobDetail.events.abandon.light":
    "24+ hours before the time window",
  "operator.jobDetail.events.abandon.heavy":
    "Less than 24 hours before the time window",
  "operator.jobDetail.events.abandon.afterStart":
    "After the time window started",
  // Pre-start abandonment with a paid Variation refunded to the requester
  // (#3048/#3050): the three amounts and their total, appended to the
  // abandonment row — listed separately, not merged into one figure
  // (ADR 0004). {amount} filled by code with split/join — t() has no
  // interpolation.
  "operator.jobDetail.events.abandon.variationAmount":
    "Variation amount refund {amount}",
  "operator.jobDetail.events.abandon.variationServiceFee":
    "Variation Service Fee refund {amount}",
  "operator.jobDetail.events.abandon.variationPaymentFee":
    "Variation Payment Fee refund {amount}",
  "operator.jobDetail.events.abandon.variationTotal": "Total refund {amount}",
  // Location tiers (LocationCheckView): exact distances are filled by
  // formatExactDistance (<1000 m → {m}, ≥1000 m → {km}, #2847). Wording aligns with the Dispute
  // evidence page (operator.disputeEvidence.location.*).
  "operator.jobDetail.events.loc.exact": "About {m} m from the address",
  "operator.jobDetail.events.loc.mismatch": "Off by {km} km, out of range",
  "operator.jobDetail.events.loc.mismatchMeters": "Off by {m} m, out of range",
  "operator.jobDetail.events.loc.exactKm": "About {km} km from the address",
  "operator.jobDetail.events.loc.estimate":
    "About {km} km from the address (estimated by suburb)",
  "operator.jobDetail.events.loc.none": "Location not provided",
  // Cancel event (#2824, UAT R4 G2-b 2/2): derived from the ledger — who
  // cancelled, when, refund and Call-out amounts. {amount} filled by code
  // with split/join — t() has no interpolation.
  "operator.jobDetail.events.event.cancel": "Cancelled",
  "operator.jobDetail.events.cancel.bySystem": "System auto-cancel (No-show)",
  "operator.jobDetail.events.cancel.byWorker": "Worker exited",
  "operator.jobDetail.events.cancel.refund": "Refund {amount}",
  "operator.jobDetail.events.cancel.callOut": "Call-out {amount}",
  "operator.jobDetail.events.cancel.fullRefund": "Full refund",
  // Gateway refund status (#3327, LEDG-005): the cancel row shows the
  // actual refund state, same source as the ledger page; non-refunded
  // states no longer append "Full refund". Partial failure lists refunded
  // and failed separately, plus a processing segment when any.
  "operator.jobDetail.events.cancel.refundFailed": "Refund failed {amount}",
  "operator.jobDetail.events.cancel.refundProcessing":
    "Refund processing {amount}",
  // Refunded segment for mixed states (#3422): "Refunded X · processing Y"
  // etc. — every non-zero amount stays visible, same word order as
  // refundPartial below.
  "operator.jobDetail.events.cancel.refundRefunded": "{amount} refunded",
  "operator.jobDetail.events.cancel.refundPartial":
    "{refunded} refunded · {failed} refund failed",
  "operator.jobDetail.events.cancel.refundPartialProcessing":
    "{processing} processing",
  "operator.jobDetail.events.cancel.timeUnknown":
    "Cancelled (time not recorded)",
  // Expiry events (#3795, CAN-025/CAN-042): a job nobody grabbed expires at
  // the end of its time window; the timeout rule refunds the full secured
  // amount (ADR 0022) plus the payment fee (ADR 0033). Both rows are
  // executed by the system (no actor). Abandonment-expired jobs (ADR 0004)
  // get neither row.
  "operator.jobDetail.events.event.expired": "Expired",
  "operator.jobDetail.events.event.expiredRefund": "Expired refund",
  // Dirty-data fallback: refund entries missing so the expiry time cannot
  // be derived from the ledger (same pattern as the cancel row).
  "operator.jobDetail.events.expired.timeUnknown":
    "Expired (time not recorded)",
};
