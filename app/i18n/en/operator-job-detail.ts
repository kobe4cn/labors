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
  // Rejection and acceptance events (#3023, UAT R5-03): GLOSSARY uses
  // "Rework" for 打回; the manual/auto split is a detail on the Accepted
  // row, not a separate kind.
  "operator.jobDetail.events.event.rejected": "Rework requested",
  "operator.jobDetail.events.event.accepted": "Accepted",
  "operator.jobDetail.events.event.abandon": "Abandoned",
  "operator.jobDetail.events.event.noShow": "No-show",
  "operator.jobDetail.events.event.noShowOverturned":
    "No-show overturned (appeal upheld)",
  "operator.jobDetail.events.event.reopened": "Reopened for grabbing",
  "operator.jobDetail.events.autoGrab": "Auto grab",
  // Auto-acceptance marker (72-hour window) and the person shown for it.
  "operator.jobDetail.events.acceptedAuto": "Auto-accepted",
  "operator.jobDetail.events.bySystem": "System",
  // Abandonment severity tiers (app/core/reliability.ts abandonmentSeverity).
  "operator.jobDetail.events.abandon.light":
    "24+ hours before the time window",
  "operator.jobDetail.events.abandon.heavy":
    "Less than 24 hours before the time window",
  "operator.jobDetail.events.abandon.afterStart":
    "After the time window started",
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
  "operator.jobDetail.events.cancel.timeUnknown":
    "Cancelled (time not recorded)",
};
