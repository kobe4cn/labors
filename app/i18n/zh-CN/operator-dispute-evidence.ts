// 简体中文字典，运营后台 Dispute 证据页的键（operator.disputeEvidence.*），
// 与 en/operator-dispute-evidence.ts 的键集合一致（Record<keyof typeof
// enOperatorDisputeEvidence, string> 强制齐全）。术语按译名约定：Dispute、
// Variation 保留英文；「打回 / 返工」同 requester.jobDetail.reject.* 的
// 译名（#1115）；「完工凭证」同 worker.assignment.evidence.*（说明文字
// 叫「完工说明」）。Assignment 状态名复用 common.status.*。
import enOperatorDisputeEvidence from "../en/operator-dispute-evidence";

const zhCN: Record<keyof typeof enOperatorDisputeEvidence, string> = {
  "operator.disputeEvidence.metaTitle": "Dispute 证据 · Labors",
  "operator.disputeEvidence.title": "Dispute 证据",
  "operator.disputeEvidence.description":
    "这单工单裁决所需的只读历史：完工凭证、打回、Variation、Dispute 说明与聊天。",
  "operator.disputeEvidence.backToList": "返回 Dispute 列表",
  "operator.disputeEvidence.section.evidence": "完工凭证",
  "operator.disputeEvidence.section.ruling": "裁决状态",
  "operator.disputeEvidence.section.rework": "打回",
  "operator.disputeEvidence.section.variations": "Variation",
  "operator.disputeEvidence.section.dispute": "Dispute 说明",
  "operator.disputeEvidence.section.chat": "聊天记录",
  "operator.disputeEvidence.empty.evidence": "还没有提交完工凭证。",
  "operator.disputeEvidence.empty.rework": "这单没有被打回过。",
  "operator.disputeEvidence.empty.variations": "这单没有提出过 Variation。",
  "operator.disputeEvidence.empty.dispute": "还没有 Dispute 记录或说明。",
  "operator.disputeEvidence.empty.chat": "这单还没有聊天消息。",
  "operator.disputeEvidence.rework.evidencePhotos": "打回时的完工照片",
  "operator.disputeEvidence.ruling.status.none": "未裁决",
  "operator.disputeEvidence.ruling.status.pendingFinance": "待财务确认",
  "operator.disputeEvidence.ruling.status.resolved": "已结案",
  "operator.disputeEvidence.ruling.status.reworkOrdered": "已要求返工",
  "operator.disputeEvidence.ruling.submittedBy": "提交人",
  "operator.disputeEvidence.ruling.submittedAt": "提交时间",
  "operator.disputeEvidence.ruling.confirmedBy": "确认人",
  "operator.disputeEvidence.ruling.confirmedAt": "确认时间",
  "operator.disputeEvidence.ruling.empty": "—",
  // 资金类裁决表单（#1293）：普通运营与财务都能提交，财务确认在后续
  // 子票。百分比是 Worker 份额，最多两位小数。
  "operator.disputeEvidence.ruling.verdict": "裁决内容",
  "operator.disputeEvidence.ruling.workerShare": "Worker 份额",
  "operator.disputeEvidence.ruling.reworkHint":
    "这单 Dispute 曾被要求返工，现重新回到 disputed，仍待最终裁决。",
  "operator.disputeEvidence.form.kindLabel": "资金类裁决",
  "operator.disputeEvidence.form.kind.payWorker": "全付 Worker",
  "operator.disputeEvidence.form.kind.refundRequester": "全退 Requester",
  "operator.disputeEvidence.form.kind.split": "按比例拆分",
  "operator.disputeEvidence.form.workerPercent": "Worker 份额（%）",
  "operator.disputeEvidence.form.workerPercentHelp":
    "0 到 100，最多两位小数，余下的部分退给 Requester。",
  "operator.disputeEvidence.form.preview.base": "拆分基数",
  "operator.disputeEvidence.form.preview.worker": "Worker 得到",
  "operator.disputeEvidence.form.preview.requester": "退给 Requester",
  "operator.disputeEvidence.form.submit": "提交裁决",
  "operator.disputeEvidence.form.saving": "提交中",
  "operator.disputeEvidence.form.error.invalid_kind": "请选择三种资金类裁决之一。",
  "operator.disputeEvidence.form.error.invalid_percent":
    "Worker 份额请填 0 到 100 之间的百分比，最多两位小数。",
  "operator.disputeEvidence.form.error.conflict":
    "这单 Dispute 已有裁决、或已不在 disputed 状态，请刷新页面查看最新状态。",
  "operator.disputeEvidence.variationStatus.pending": "待批准",
  "operator.disputeEvidence.variationStatus.approved": "已批准",
  "operator.disputeEvidence.variationStatus.rejected": "已拒绝",
};

export default zhCN;
