// 简体中文字典，运营后台 Dispute 列表页的键（operator.disputes.*），与
// en/operator-disputes.ts 的键集合一致（Record<keyof typeof
// enOperatorDisputes, string> 强制齐全）。Dispute 按译名约定保留英文
//（#1115）、Rework 译「返工」；Acceptance 译「验收」（terms.ts）、质保期
// 按 GLOSSARY 译「质保期」；状态名复用 common.status.*。
import enOperatorDisputes from "../en/operator-disputes";

const zhCN: Record<keyof typeof enOperatorDisputes, string> = {
  "operator.disputes.metaTitle": "Dispute · Worko",
  "operator.disputes.title": "Dispute",
  "operator.disputes.description":
    "等待运营裁决的工单、返工还没走完的工单，以及未结案的质保期 Dispute。",
  "operator.disputes.column.phase": "阶段",
  "operator.disputes.phase.acceptance": "验收",
  // No-show 申诉行专属阶段名（#3319）：挂在验收阶段但 Stage 列不再显示
  // 「验收」；No-show 按 GLOSSARY 保留英文（同 origin.noShow）。
  "operator.disputes.phase.noShow": "No-show",
  "operator.disputes.phase.warranty": "质保期",
  "operator.disputes.column.job": "工单",
  "operator.disputes.column.status": "状态",
  "operator.disputes.column.origin": "来源",
  "operator.disputes.origin.escalated": "返工后交终裁",
  "operator.disputes.origin.twoRejections": "两次打回",
  // 一次打回后 48 小时无人重交、自动转 Dispute（#3327）：系统自动转入。
  "operator.disputes.origin.autoAfterRejection": "系统自动（打回 48 小时后）",
  // No-show 申诉（#2620）：Worker 对 No-show 判定的误判申诉；No-show
  // 按 GLOSSARY 保留英文（不译）。
  "operator.disputes.origin.noShow": "No-show 申诉",
  "operator.disputes.origin.other": "其他",
  "operator.disputes.empty": "没有待处理的 Dispute。",
};

export default zhCN;
