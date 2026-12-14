// English dictionary, keys for the Operator disputes list page
// (operator.disputes.*). Key sets across languages are kept identical via
// Record<keyof typeof en, string>. Status names reuse common.status.*.
export default {
  "operator.disputes.metaTitle": "Disputes · Labors",
  // Operator disputes list page (#1210, dispute 7a/10): read-only; the
  // evidence page per row comes in a later sub-ticket.
  "operator.disputes.title": "Disputes",
  "operator.disputes.description":
    "Assignments waiting for an Operator decision, and those with rework still open.",
  "operator.disputes.column.job": "Job",
  "operator.disputes.column.status": "Status",
  "operator.disputes.empty": "No disputes waiting for a decision.",
};
