// English dictionary, keys for the Operator dispute evidence page
// (operator.disputeEvidence.*). Key sets across languages are kept
// identical via Record<keyof typeof en, string>. Assignment status names
// reuse common.status.*; Variation status names are page-specific because
// common.status covers Job/Assignment states only. User content (evidence
// note, rejection reason, dispute statement, chat bodies) is shown as
// written — no page-level labels needed for it.
export default {
  "operator.disputeEvidence.metaTitle": "Dispute evidence · Labors",
  "operator.disputeEvidence.title": "Dispute evidence",
  "operator.disputeEvidence.description":
    "Read-only history of this assignment for the decision: evidence, rework, variations, dispute and chat.",
  "operator.disputeEvidence.backToList": "Back to disputes",
  "operator.disputeEvidence.section.evidence": "Completion evidence",
  "operator.disputeEvidence.section.ruling": "Ruling status",
  "operator.disputeEvidence.section.rework": "Rework",
  "operator.disputeEvidence.section.variations": "Variations",
  "operator.disputeEvidence.section.dispute": "Dispute statement",
  "operator.disputeEvidence.section.chat": "Chat history",
  "operator.disputeEvidence.empty.evidence":
    "No completion evidence submitted yet.",
  "operator.disputeEvidence.empty.rework":
    "This assignment has never been sent back.",
  "operator.disputeEvidence.empty.variations":
    "No variations on this assignment.",
  "operator.disputeEvidence.empty.dispute":
    "No dispute record or statement yet.",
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
  "operator.disputeEvidence.ruling.empty": "—",
  "operator.disputeEvidence.variationStatus.pending": "Pending approval",
  "operator.disputeEvidence.variationStatus.approved": "Approved",
  "operator.disputeEvidence.variationStatus.rejected": "Rejected",
};
