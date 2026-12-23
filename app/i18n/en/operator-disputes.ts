// English dictionary, keys for the Operator disputes list page
// (operator.disputes.*). Key sets across languages are kept identical via
// Record<keyof typeof en, string>. Status names reuse common.status.*.
export default {
  "operator.disputes.metaTitle": "Disputes · Worko",
  // Operator disputes list page (#1210, dispute 7a/10): read-only. Since
  // #2027 both phases live here: acceptance-stage rows and open
  // warranty-period disputes, told apart by the Stage column.
  "operator.disputes.title": "Disputes",
  "operator.disputes.description":
    "Assignments waiting for an Operator decision, those with rework still open, and open warranty-period disputes.",
  "operator.disputes.column.phase": "Stage",
  "operator.disputes.phase.acceptance": "Acceptance",
  "operator.disputes.phase.warranty": "Warranty",
  "operator.disputes.column.job": "Job",
  "operator.disputes.column.status": "Status",
  // Origin column (#1351): how the dispute reached the Operator.
  "operator.disputes.column.origin": "Origin",
  "operator.disputes.origin.escalated": "Escalated after rework",
  "operator.disputes.origin.twoRejections": "Rejected twice",
  // No-show appeal (#2620): a Worker's misjudgment appeal against a
  // No-show ruling; "No-show" stays untranslated per the glossary.
  "operator.disputes.origin.noShow": "No-show appeal",
  "operator.disputes.origin.other": "Other",
  "operator.disputes.empty": "No disputes waiting for a decision.",
};
