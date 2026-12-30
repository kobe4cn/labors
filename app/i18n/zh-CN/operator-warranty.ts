// 简体中文字典，运营后台 Warranty Claim 队列、详情页与详情页另派 / 取消
// 表单的键（operator.warranty.*）加侧栏标签键 common.nav.operator.warranty，与
// en/operator-warranty.ts 的键集合一致（Record<keyof typeof
// enOperatorWarranty, string> 强制齐全）。GLOSSARY：「返修」专指 Warranty
// Claim，另一名 Worker 返修的记录称「返修单」；Warranty Claim 与发单方
// 质保区块（#1542）一致译作「返修申请」（不在术语表的保留英文清单里）。Claim 与返修单的状态用本文件自己的键，不复用
// common.status.*（那里的 open / accepted 是 Job 与 Assignment 的状态）。
// operator.warranty.dispute.* 是质保期 Dispute 证据页
//（/operator/disputes/warranty/:claimId，#2025）与其裁决表单（#2107）
// 的键；detail.viewDispute 是 Claim 详情页通向它的链接，下一张子票
//（#2026）接线。
import enOperatorWarranty from "../en/operator-warranty";

const zhCN: Record<keyof typeof enOperatorWarranty, string> = {
  "common.nav.operator.warranty": "质保",
  "operator.warranty.metaTitle": "返修申请 · Worko",
  "operator.warranty.title": "返修申请",
  "operator.warranty.description":
    "等待运营处理的返修申请：原工人拒绝、超时未响应、已另派工人返修，或 Recovery 追偿已升级。",
  "operator.warranty.column.job": "工单",
  "operator.warranty.column.requester": "发单方",
  "operator.warranty.column.worker": "原工人",
  "operator.warranty.column.status": "状态",
  "operator.warranty.column.raisedAt": "提出时间",
  "operator.warranty.empty": "没有等待运营处理的返修申请。",
  "operator.warranty.emptyAll": "还没有返修申请。",
  // 全部视图的页头说明（#2983）：队列页的说明跟随视图；默认队列仍用上面的说明。
  "operator.warranty.descriptionAll": "全部返修申请，含已返修、已关闭。",
  // 视图筛选（#2950）：默认队列仍是 #1544 的待处理含义；?view=all 是只读
  // 的全部视图，列出所有状态的返修申请。
  "operator.warranty.viewLabel": "筛选返修申请",
  "operator.warranty.view.queue": "待处理",
  "operator.warranty.view.all": "全部",
  // 九种状态全覆盖（措辞对齐 Requester 侧的同名状态，改成 Operator 视角的
  // 中性说法；guaranteed 与证据页的同名键一致）。
  "operator.warranty.claimStatus.open": "等待工人回应",
  "operator.warranty.claimStatus.accepted": "工人已接受返修",
  "operator.warranty.claimStatus.repairSubmitted": "已提交返修，等待发单方确认",
  "operator.warranty.claimStatus.closed": "已关闭",
  "operator.warranty.claimStatus.refused": "已拒绝",
  "operator.warranty.claimStatus.timedOut": "超时",
  "operator.warranty.claimStatus.guaranteed": "已由 Guarantee 赔付",
  "operator.warranty.claimStatus.recoveryEscalated": "Recovery 追偿已升级",
  "operator.warranty.claimStatus.reassigned": "已另派",
  "operator.warranty.detail.metaTitle": "返修申请 · Worko",
  "operator.warranty.detail.title": "返修申请",
  "operator.warranty.detail.back": "返回返修申请队列",
  "operator.warranty.detail.claim": "申请",
  "operator.warranty.detail.description": "说明",
  "operator.warranty.detail.descriptionLang": "原文语言",
  // 返修凭证（#2804）：原 Worker 已提交返修时 Claim 卡片显示提交时间、
  // 照片与说明。说明是用户内容：只显示原文（不翻译），标原文语言。
  "operator.warranty.detail.repairSubmittedAt": "返修提交时间",
  "operator.warranty.detail.repairPhotos": "返修照片",
  "operator.warranty.detail.repairNote": "返修说明",
  "operator.warranty.detail.repairPhotoAlt": "返修照片",
  // 指向挡住另派的那张 Claim 的链接（#1698）。
  "operator.warranty.detail.blockingClaimLink": "查看那张申请",
  "operator.warranty.repair.title": "返修单",
  "operator.warranty.repair.worker": "工人",
  "operator.warranty.repair.fee": "返修费",
  "operator.warranty.repair.status": "状态",
  "operator.warranty.repair.assignedAt": "指派时间",
  "operator.warranty.repair.status.assigned": "已指派",
  "operator.warranty.repair.status.submitted": "已提交",
  "operator.warranty.repair.status.completed": "已完成",
  "operator.warranty.repair.status.timedOut": "超时",
  "operator.warranty.repair.status.cancelled": "已取消",
  // 详情页的两个表单（#1546）：另派与取消只归财务（ADR 0006）。
  "operator.warranty.assign.title": "另派返修",
  "operator.warranty.assign.description": "指派另一名工人返修。",
  "operator.warranty.assign.workerId": "工人 id",
  "operator.warranty.assign.workerIdHelp":
    "另一名工人的账号 id，例如 worker-2，不能是原工人。",
  "operator.warranty.assign.fee": "返修费（NZD）",
  "operator.warranty.assign.feeHelp":
    "由平台出资，发单方确认返修后支付。须大于 NZ$0，且不超过本单剩余可用的额度。",
  "operator.warranty.assign.submit": "另派",
  "operator.warranty.assign.submitting": "另派中…",
  "operator.warranty.cancel.submit": "取消另派",
  "operator.warranty.cancel.submitting": "取消中…",
  "operator.warranty.cancel.title": "取消另派",
  "operator.warranty.cancel.body":
    "被另派的工人不再需要返修，这张返修申请回到待处理队列；不产生任何付款。",
  "operator.warranty.cancel.button": "取消另派",
  "operator.warranty.form.error.workerId":
    "这名工人不能被指派。请填写另一名工人的账号 id，不能是原工人。",
  // 另派对象当前被 Ban（#3329）：单独的键让运营看得出原因，但不透露 Ban 理由。
  "operator.warranty.form.error.workerBanned":
    "该工人当前被禁用，不能另派。",
  "operator.warranty.form.error.fee":
    "请输入大于 NZ$0、且不超过本单剩余可用额度的返修费。",
  // 另派因返修费超过本单剩余 Guarantee 额度被拒（#3447）：{amount} 是
  // store 超额分支带出的剩余额度，由代码 split/join 填充 —— t() 不支持
  // 插值。口径同 dispute.verdict.form.error.amountOverCap。
  "operator.warranty.form.error.feeOverCap":
    "返修费超过本单剩余 Guarantee 额度 {amount}，请改小后重新提交。",
  "operator.warranty.form.error.conflict":
    "这张返修申请的状态已经变化，请刷新页面查看最新状态。",
  // 同一单上另一张进行中的 Claim 挡住另派（#1698）：替代另派表单显示，
  // 被挡的 POST 返回 409 时也在 Alert 里显示同一段文案。
  "operator.warranty.form.error.blocked":
    "这张单上已有另一张进行中的返修申请，处理完才能另派。",
  "operator.warranty.form.error.invalid_intent":
    "表单提交不正确，请刷新页面后重试。",
  // 质保期 Dispute 证据页（#2025）：只读，以 claimId 为键。
  "operator.warranty.dispute.metaTitle": "质保期 Dispute · Worko",
  "operator.warranty.dispute.title": "质保期 Dispute",
  "operator.warranty.dispute.description": "返修申请说明",
  "operator.warranty.dispute.worker": "原工人",
  "operator.warranty.dispute.status": "返修申请状态",
  // 退款裁决经财务确认后 Claim 变成 guaranteed（#2109），措辞同
  // requester.jobDetail.warranty.status.guaranteed。
  "operator.warranty.dispute.claimStatus.guaranteed": "已由 Guarantee 赔付",
  // #2950 起 claimStatusLabelKey 九种状态都有键，证据页的 statusLabel 实际
  // 不会再是 null；这段兜底留着（null 时不空着），不在本票范围删。
  "operator.warranty.dispute.statusFallback": "其他状态",
  "operator.warranty.dispute.statement": "Dispute 说明",
  "operator.warranty.dispute.photos": "照片",
  "operator.warranty.dispute.raisedAt": "发起时间",
  // 证据页的只读裁决区块（#2106），措辞照 operator.disputeEvidence.ruling.*。
  "operator.warranty.dispute.verdict.title": "裁决状态",
  "operator.warranty.dispute.verdict.status": "状态",
  "operator.warranty.dispute.verdict.status.pending": "未裁决",
  "operator.warranty.dispute.verdict.status.awaitingConfirmation": "待财务确认",
  "operator.warranty.dispute.verdict.status.resolved": "已结案",
  "operator.warranty.dispute.verdict.kind": "裁决内容",
  "operator.warranty.dispute.verdict.kind.refund": "退款",
  "operator.warranty.dispute.verdict.kind.reject": "驳回",
  "operator.warranty.dispute.verdict.amount": "退款金额",
  // 证据页的裁决表单（#2107）：普通运营与财务都能提交，只有退款带金额；
  // 措辞照 operator.disputeEvidence.form.*。
  "operator.warranty.dispute.verdict.form.title": "提交裁决",
  "operator.warranty.dispute.verdict.form.kindLabel": "裁决",
  "operator.warranty.dispute.verdict.form.kind.refund": "退款",
  "operator.warranty.dispute.verdict.form.kind.reject": "驳回",
  "operator.warranty.dispute.verdict.form.amount": "退款金额（NZD）",
  "operator.warranty.dispute.verdict.form.amountHelp":
    "大于 NZ$0，且不超过本单剩余的 Guarantee 额度（已扣除已赔付与返修费）。驳回不带金额。",
  "operator.warranty.dispute.verdict.form.submit": "提交裁决",
  "operator.warranty.dispute.verdict.form.saving": "提交中",
  "operator.warranty.dispute.verdict.form.error.amount":
    "退款金额请填大于 NZ$0、且不超过本单剩余 Guarantee 额度（已扣除已赔付与返修费）的数字。",
  "operator.warranty.dispute.verdict.form.error.amountOverCap":
    "退款金额超过本单剩余 Guarantee 额度 {amount}，请改小后重新提交。",
  "operator.warranty.dispute.verdict.form.error.kind": "请选择一种裁决。",
  "operator.warranty.dispute.verdict.form.error.conflict":
    "这条 Dispute 的裁决已变化（已被提交、退回重填后重新提交或已结案），请刷新页面核对最新裁决。",
  // 证据页的财务确认（#2138）：只有提交人以外的财务看到按钮；措辞照
  // operator.disputeEvidence.confirm.*。
  "operator.warranty.dispute.verdict.confirm.button": "确认裁决",
  "operator.warranty.dispute.verdict.confirm.saving": "确认中",
  // 确认因累计 Guarantee 额度不足被拒（#3186）：{amount} 由代码用
  // split/join 填充 —— t() 不支持插值。
  "operator.warranty.dispute.verdict.confirm.error.overCap":
    "金额超过本单剩余 Guarantee 额度 {amount}，请退回重填",
  // 待确认裁决旁的退回重填按钮（#3186）：与确认同一四眼规则（财务、非
  // 提交人）。#3308：不再带「驳回」——「驳回」只用于运营裁决选项。
  "operator.warranty.dispute.verdict.reject.button": "退回重填",
  "operator.warranty.dispute.verdict.reject.saving": "退回中…",
  "operator.warranty.dispute.verdict.confirm.selfSubmitted":
    "你提交的裁决须由另一位财务确认。",
  // 退款裁决的 Claim 已不在可赔付状态时永远确认不了（core 返回 409），
  // 给出原因而不是没有出路的按钮（#2145）。
  "operator.warranty.dispute.verdict.confirm.claimNotRefundable":
    "这张退款裁决无法确认：返修申请已不在拒绝或超时状态（例如已由 Guarantee 赔付或已另派）。",
  // Claim 详情页通向证据页的链接（#2026）。
  "operator.warranty.detail.viewDispute": "查看 Dispute",
};

export default zhCN;
