// English dictionary, keys for the Operator audit-log page
// (operator.auditLog.*, #3176, ADR 0027 / ADR 0026). Every code in
// AUDIT_ACTIONS gets a label here; the page ticket (#3177) renders them and
// passes excludeActions: FINANCE_AUDIT_ACTIONS for general operators, so
// finance labels are part of the same dictionary. The sidebar entry
// common.nav.operator.auditLog lives here too, so this ticket touches no
// shared dictionary file. Key sets across languages are kept identical via
// Record<keyof typeof en, string> in the zh-CN file. Terms follow
// GLOSSARY.md and app/i18n/terms.ts.
export default {
  "common.nav.operator.auditLog": "Audit log",
  "operator.auditLog.metaTitle": "Audit log · Worko",
  "operator.auditLog.title": "Audit log",
  "operator.auditLog.column.occurredAt": "Time",
  "operator.auditLog.column.actor": "Actor",
  "operator.auditLog.column.action": "Action",
  "operator.auditLog.column.subject": "Data subject",
  "operator.auditLog.column.object": "Object",
  "operator.auditLog.column.scope": "Scope",
  "operator.auditLog.column.reason": "Reason",
  // actor_kind=「system」的显示、平台范围（scope 为空）、空值占位
  "operator.auditLog.actor.system": "System",
  "operator.auditLog.scope.platform": "Platform",
  "operator.auditLog.none": "—",
  // 列表为空（#3177）：none 是单元格占位符，不能当空态提示用。
  "operator.auditLog.empty": "No audit records",
  // 筛选（#3178）：GET 表单与可清除标签；removeAria 的 {label} 由
  // fillTemplate 换成标签文字。
  "operator.auditLog.filter.title": "Filter",
  "operator.auditLog.filter.action": "Action",
  "operator.auditLog.filter.allActions": "All actions",
  "operator.auditLog.filter.from": "From",
  "operator.auditLog.filter.to": "To",
  "operator.auditLog.filter.submit": "Apply",
  "operator.auditLog.filter.actorPrefix": "Actor: ",
  "operator.auditLog.filter.subjectPrefix": "Data subject: ",
  "operator.auditLog.filter.actionPrefix": "Action: ",
  "operator.auditLog.filter.fromPrefix": "From: ",
  "operator.auditLog.filter.toPrefix": "To: ",
  "operator.auditLog.filter.removeAria": "Remove filter: {label}",
  // 筛选后为空（区别于「没有记录」）。
  "operator.auditLog.emptyFiltered": "No records match the filters",
  // 身份
  "operator.auditLog.action.identity.approve": "Identity verification approved",
  "operator.auditLog.action.identity.reject": "Identity verification rejected",
  "operator.auditLog.action.credential.approve": "Credential approved",
  "operator.auditLog.action.credential.reject": "Credential rejected",
  "operator.auditLog.action.retentionHold.set":
    "Retention hold set (under investigation)",
  "operator.auditLog.action.retentionHold.clear": "Retention hold cleared",
  // Ban / Dispute / Warranty
  "operator.auditLog.action.worker.ban": "Worker banned",
  "operator.auditLog.action.worker.unban": "Worker ban lifted",
  "operator.auditLog.action.badFaithFlag.revoke": "Bad-faith flag revoked",
  "operator.auditLog.action.noShowAppeal.resolve": "No-show appeal resolved",
  "operator.auditLog.action.dispute.submitVerdict": "Dispute verdict submitted",
  "operator.auditLog.action.dispute.confirmVerdict": "Dispute verdict confirmed",
  "operator.auditLog.action.dispute.rejectVerdict": "Dispute verdict rejected",
  "operator.auditLog.action.dispute.orderRework":
    "Dispute verdict: rework ordered",
  "operator.auditLog.action.warrantyDispute.submitVerdict":
    "Warranty Dispute verdict submitted",
  "operator.auditLog.action.warrantyDispute.confirmVerdict":
    "Warranty Dispute verdict confirmed",
  "operator.auditLog.action.warrantyDispute.rejectVerdict":
    "Warranty Dispute verdict rejected",
  "operator.auditLog.action.warrantyRepair.assign": "Warranty repair assigned",
  "operator.auditLog.action.warrantyRepair.cancel": "Warranty repair cancelled",
  // 资金
  "operator.auditLog.action.payout.run": "Payout run",
  "operator.auditLog.action.additionalBonus.grant": "Additional Bonus granted",
  "operator.auditLog.action.payoutLine.recordResult":
    "Payout line result recorded",
  "operator.auditLog.action.payoutBatch.recordResult":
    "Payout batch result recorded",
  "operator.auditLog.action.recovery.markCollecting":
    "Recovery marked as collecting",
  "operator.auditLog.action.recovery.collect": "Recovery repayment registered",
  "operator.auditLog.action.recovery.writeOff": "Recovery written off",
  "operator.auditLog.action.gatewayRefund.void": "Gateway refund voided",
  "operator.auditLog.action.externalRefund.register":
    "External refund registered",
  "operator.auditLog.action.guaranteeOfflineTransfer.register":
    "Guarantee offline transfer registered",
  // 配置
  "operator.auditLog.action.category.create": "Category created",
  "operator.auditLog.action.category.update": "Category updated",
  "operator.auditLog.action.category.activate": "Category activated",
  "operator.auditLog.action.category.deactivate": "Category deactivated",
  "operator.auditLog.action.feeRate.schedule": "Fee rate change scheduled",
  "operator.auditLog.action.feeRate.revoke": "Fee rate schedule revoked",
  "operator.auditLog.action.credentialType.create": "Credential type created",
  "operator.auditLog.action.credentialType.update": "Credential type updated",
  "operator.auditLog.action.openPhase.update": "Open phase updated",
  "operator.auditLog.action.autoGrab.update": "Auto-Grab Rule updated",
  "operator.auditLog.action.tierRules.update": "Tier rules updated",
  // 组织
  "operator.auditLog.action.organizationMember.add": "Organization member added",
  "operator.auditLog.action.organizationMember.remove":
    "Organization member removed",
  "operator.auditLog.action.organizationMember.setLimit": "Payment limit set",
  "operator.auditLog.action.organizationMember.revokeLimit":
    "Payment limit revoked",
  "operator.auditLog.action.assignment.reject": "Assignment rejected",
  "operator.auditLog.action.worker.rate": "Worker rated",
  "operator.auditLog.action.noShow.reopen": "Re-released after No-show",
  "operator.auditLog.action.dispute.escalate": "Dispute escalated",
  "operator.auditLog.action.warrantyClaim.raise": "Warranty claim raised",
  "operator.auditLog.action.warrantyDispute.raise": "Warranty Dispute raised",
  "operator.auditLog.action.requesterMark.set": "Worker mark set",
  "operator.auditLog.action.requesterMark.remove": "Worker mark removed",
  // 敏感读
  "operator.auditLog.action.identityPhoto.view": "Identity photo viewed",
  "operator.auditLog.action.credentialPhoto.view": "Credential photo viewed",
  "operator.auditLog.action.bankAccount.view": "Bank account viewed",
  "operator.auditLog.action.payoutFile.export": "Payout file exported",
};
