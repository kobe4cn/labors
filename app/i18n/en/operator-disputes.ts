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
  // No-show 申诉行专属阶段名（#3319）：它挂在验收阶段（phase 值仍是
  // acceptance），但 Stage 列不再显示 Acceptance；"No-show" 按词汇表
  // 不翻译（同 origin.noShow）。
  "operator.disputes.phase.noShow": "No-show",
  "operator.disputes.phase.warranty": "Warranty",
  "operator.disputes.column.job": "Job",
  "operator.disputes.column.status": "Status",
  // Origin column (#1351): how the dispute reached the Operator.
  "operator.disputes.column.origin": "Origin",
  "operator.disputes.origin.escalated": "Escalated after rework",
  "operator.disputes.origin.twoRejections": "Rejected twice",
  // One rejection, no resubmission within 48h — auto-transferred to a
  // Dispute by the expiry rule (#3327).
  "operator.disputes.origin.autoAfterRejection": "System (auto after 48h)",
  // No-show appeal (#2620): a Worker's misjudgment appeal against a
  // No-show ruling; "No-show" stays untranslated per the glossary.
  "operator.disputes.origin.noShow": "No-show appeal",
  "operator.disputes.origin.other": "Other",
  "operator.disputes.empty": "No disputes waiting for a decision.",
};
