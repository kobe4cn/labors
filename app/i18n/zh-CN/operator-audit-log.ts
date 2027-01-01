// 简体中文字典，运营审计记录页的键（operator.auditLog.*，#3176，ADR 0027 /
// ADR 0026），与 en/operator-audit-log.ts 的键集合一致（Record<keyof
// typeof enOperatorAuditLog, string> 强制齐全）。译名按 app/i18n/terms.ts：
// Dispute、Credential、Recovery、Guarantee、No-show、Ban、Tier、Category、
// Auto-Grab Rule、Additional Bonus 保留英文，Operator 译「运营」，
// Assignment 按上下文译（这里用「履约」），不用「争议」「资质」「档位」。
import enOperatorAuditLog from "../en/operator-audit-log";

const zhCN: Record<keyof typeof enOperatorAuditLog, string> = {
  "common.nav.operator.auditLog": "审计记录",
  "operator.auditLog.metaTitle": "审计记录 · Worko",
  "operator.auditLog.title": "审计记录",
  "operator.auditLog.column.occurredAt": "时间",
  "operator.auditLog.column.actor": "操作人",
  "operator.auditLog.column.action": "动作",
  "operator.auditLog.column.subject": "数据主体",
  "operator.auditLog.column.object": "对象",
  "operator.auditLog.column.scope": "范围",
  "operator.auditLog.column.reason": "理由",
  // actor_kind=「system」的显示、平台范围（scope 为空）、空值占位
  "operator.auditLog.actor.system": "系统",
  "operator.auditLog.scope.platform": "平台",
  "operator.auditLog.none": "—",
  // 列表为空（#3177）：none 是单元格占位符，不能当空态提示用。
  "operator.auditLog.empty": "暂无审计记录",
  // 筛选（#3178）：GET 表单与可清除标签；removeAria 的 {label} 由
  // fillTemplate 换成标签文字。
  "operator.auditLog.filter.title": "筛选",
  "operator.auditLog.filter.action": "动作",
  "operator.auditLog.filter.allActions": "全部",
  "operator.auditLog.filter.from": "开始日期",
  "operator.auditLog.filter.to": "结束日期",
  "operator.auditLog.filter.submit": "应用筛选",
  "operator.auditLog.filter.actorPrefix": "操作人：",
  "operator.auditLog.filter.subjectPrefix": "数据主体：",
  "operator.auditLog.filter.actionPrefix": "动作：",
  "operator.auditLog.filter.fromPrefix": "起：",
  "operator.auditLog.filter.toPrefix": "止：",
  "operator.auditLog.filter.removeAria": "移除筛选：{label}",
  // 筛选后为空（区别于「暂无审计记录」）。
  "operator.auditLog.emptyFiltered": "没有符合筛选条件的审计记录",
  // 身份
  "operator.auditLog.action.identity.approve": "身份核验通过",
  "operator.auditLog.action.identity.reject": "身份核验驳回",
  "operator.auditLog.action.credential.approve": "Credential 审核通过",
  "operator.auditLog.action.credential.reject": "Credential 驳回",
  "operator.auditLog.action.retentionHold.set": "标记调查中，暂停删除",
  "operator.auditLog.action.retentionHold.clear": "解除调查中标记",
  // Ban / Dispute / Warranty
  "operator.auditLog.action.worker.ban": "下 Ban",
  "operator.auditLog.action.worker.unban": "解除 Ban",
  "operator.auditLog.action.badFaithFlag.revoke": "撤销恶意发起标记",
  "operator.auditLog.action.noShowAppeal.resolve": "裁定 No-show 申诉",
  "operator.auditLog.action.dispute.submitVerdict": "提交 Dispute 裁决",
  "operator.auditLog.action.dispute.confirmVerdict": "确认 Dispute 裁决",
  "operator.auditLog.action.dispute.rejectVerdict": "驳回 Dispute 裁决",
  "operator.auditLog.action.dispute.orderRework": "Dispute 裁定：要求返工",
  "operator.auditLog.action.warrantyDispute.submitVerdict":
    "提交质保期 Dispute 裁决",
  "operator.auditLog.action.warrantyDispute.confirmVerdict":
    "确认质保期 Dispute 裁决",
  "operator.auditLog.action.warrantyDispute.rejectVerdict":
    "驳回质保期 Dispute 裁决",
  "operator.auditLog.action.warrantyRepair.assign": "指派质保返修",
  "operator.auditLog.action.warrantyRepair.cancel": "取消质保返修",
  // 资金
  "operator.auditLog.action.payout.run": "执行打款",
  "operator.auditLog.action.additionalBonus.grant": "发放 Additional Bonus",
  "operator.auditLog.action.payoutLine.recordResult": "登记打款行结果",
  "operator.auditLog.action.payoutBatch.recordResult": "登记打款批次结果",
  "operator.auditLog.action.recovery.markCollecting": "标记 Recovery 催收中",
  "operator.auditLog.action.recovery.collect": "登记 Recovery 到账",
  "operator.auditLog.action.recovery.writeOff": "Recovery 核销",
  "operator.auditLog.action.gatewayRefund.void": "作废网关退款",
  "operator.auditLog.action.externalRefund.register": "登记网关外退款",
  "operator.auditLog.action.guaranteeOfflineTransfer.register":
    "登记 Guarantee 线下转账",
  // 配置
  "operator.auditLog.action.category.create": "新建 Category",
  "operator.auditLog.action.category.update": "更新 Category",
  "operator.auditLog.action.category.activate": "启用 Category",
  "operator.auditLog.action.category.deactivate": "停用 Category",
  "operator.auditLog.action.feeRate.schedule": "排期费率变更",
  "operator.auditLog.action.feeRate.revoke": "撤销费率排期",
  "operator.auditLog.action.credentialType.create": "新建 Credential 类型",
  "operator.auditLog.action.credentialType.update": "更新 Credential 类型",
  "operator.auditLog.action.openPhase.update": "更新开放阶段",
  "operator.auditLog.action.autoGrab.update": "更新 Auto-Grab Rule",
  "operator.auditLog.action.tierRules.update": "更新 Tier 规则",
  // 组织
  "operator.auditLog.action.organizationMember.add": "添加企业成员",
  "operator.auditLog.action.organizationMember.remove": "移除企业成员",
  "operator.auditLog.action.organizationMember.setLimit": "设置企业成员付款上限",
  "operator.auditLog.action.organizationMember.revokeLimit":
    "撤销企业成员付款上限",
  "operator.auditLog.action.assignment.reject": "打回履约",
  "operator.auditLog.action.worker.rate": "给工人评分",
  "operator.auditLog.action.noShow.reopen": "No-show 后重新放出",
  "operator.auditLog.action.dispute.escalate": "Dispute 升级",
  "operator.auditLog.action.warrantyClaim.raise": "提出返修申请",
  "operator.auditLog.action.warrantyDispute.raise": "提出质保期 Dispute",
  "operator.auditLog.action.requesterMark.set": "标记工人（收藏 / 拉黑）",
  "operator.auditLog.action.requesterMark.remove": "撤销工人标记",
  // 敏感读
  "operator.auditLog.action.identityPhoto.view": "查看证件照",
  "operator.auditLog.action.credentialPhoto.view": "查看 Credential 照片",
  "operator.auditLog.action.bankAccount.view": "查看银行账户",
  "operator.auditLog.action.payoutFile.export": "导出打款文件",
};

export default zhCN;
