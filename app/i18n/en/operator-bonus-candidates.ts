// English dictionary, keys for the Operator Bonus candidates page
// (operator.bonusCandidates.*, #2871, UAT round 4 Q5). Key sets across
// languages are kept identical via Record<keyof typeof en, string> in the
// zh-CN file. {month} placeholders are replaced at the call site (same
// pattern as notifications.unread). Tier names reuse the
// operator.tiers.tier.* keys. The list is a reference only: amounts are
// decided by finance, not computed per assignment (ADR 0004, boundary 2).
export default {
  "operator.bonusCandidates.metaTitle": "Bonus candidates · Worko",
  "operator.bonusCandidates.title": "Bonus candidates",
  // 打款页页头进名单页的链接文字（#2871）。
  "operator.bonusCandidates.link": "Bonus candidates",
  "operator.bonusCandidates.description":
    "Workers who met the default conditions in {month}. The list is a reference only — amounts are decided by finance and are not calculated per assignment.",
  "operator.bonusCandidates.month": "Month",
  "operator.bonusCandidates.monthView": "View",
  "operator.bonusCandidates.exportCsv": "Export CSV",
  "operator.bonusCandidates.summary.workers": "Workers on the list",
  "operator.bonusCandidates.summary.completed": "Completed assignments",
  "operator.bonusCandidates.summary.jobPriceTotal": "Job price total",
  "operator.bonusCandidates.summary.serviceFeeTotal":
    "Service Fee total (bonus pool reference)",
  "operator.bonusCandidates.column.worker": "Worker",
  "operator.bonusCandidates.column.tier": "Tier",
  "operator.bonusCandidates.column.reliability": "Reliability",
  "operator.bonusCandidates.column.completed": "Completed assignments",
  "operator.bonusCandidates.column.jobPriceTotal": "Job price total",
  "operator.bonusCandidates.column.serviceFeeTotal":
    "Service Fee total (bonus pool reference)",
  "operator.bonusCandidates.column.actions": "Actions",
  "operator.bonusCandidates.empty":
    "No Workers meet the conditions for {month}.",
  // #2872 接入口（每行的发放链接与打款页预填）先占好字典键。
  "operator.bonusCandidates.grant": "Grant Bonus",
  "operator.bonusCandidates.reason": "{month} monthly performance bonus",
};
