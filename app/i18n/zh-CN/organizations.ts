// 简体中文字典，/requester/organizations 与 Requester 导航「Organization」项的键
//（organizations.*，#2177）、注册页 /requester/organizations/new 的键
//（organizations.new.*，#2178）、组织工单页
// /requester/organizations/:orgId/jobs 的键（organizations.jobs.*，#2182）、
// 成员页 /requester/organizations/:orgId/members 的键
//（organizations.members.*，#2179），
// 与 en/organizations.ts 的键集合一致
//（Record<keyof typeof enOrganizations, string> 强制齐全）。
import enOrganizations from "../en/organizations";

const zhCN: Record<keyof typeof enOrganizations, string> = {
  "organizations.nav": "企业",
  "organizations.metaTitle": "我的企业 · Worko",
  "organizations.title": "我的企业",
  "organizations.description": "你所属的企业以及你在其中的角色。",
  "organizations.empty": "你还没有加入任何企业",
  "organizations.role.admin": "管理员",
  "organizations.role.member": "成员",
  "organizations.paymentMethodLink": "付款方式",
  "organizations.jobsLink": "工单",
  "organizations.membersLink": "成员",
  "organizations.jobs.metaTitle": "企业工单 · Worko",
  "organizations.jobs.title": "企业工单",
  "organizations.jobs.description":
    "这个企业名下发布的全部工单，最新的在最前面。",
  "organizations.jobs.empty": "这个企业还没有工单",
  "organizations.members.metaTitle": "企业成员 · Worko",
  "organizations.members.title": "企业成员",
  "organizations.members.description":
    "这个企业的全部成员，可按手机号把已注册的发单方加进来。",
  "organizations.members.column.member": "成员",
  "organizations.members.column.phone": "手机号",
  "organizations.members.column.role": "角色",
  "organizations.members.column.actions": "操作",
  "organizations.members.noDisplayName": "未设置名称",
  "organizations.members.empty": "这个企业还没有成员",
  "organizations.members.remove": "移除",
  "organizations.members.removing": "移除中…",
  "organizations.members.confirmRemove.title": "移除成员？",
  "organizations.members.confirmRemove.body": "将{name}从这个企业移除？",
  "organizations.members.confirmRemove.consequence":
    "移除后，对方将不能再以这个企业的名义发单、查看企业工单。",
  "organizations.members.confirmRemove.confirm": "移除成员",
  "organizations.members.add.heading": "添加成员",
  "organizations.members.field.phone": "手机号",
  "organizations.members.field.phoneHelp":
    "已注册发单方的号码，如 021 234 5678",
  "organizations.members.submit": "添加成员",
  "organizations.members.submitting": "添加中…",
  "organizations.members.added": "已添加成员",
  "organizations.members.removed": "已移除成员",
  "organizations.members.error.alreadyMember": "该手机号已是成员",
  "organizations.members.error.addFailed":
    "未能添加成员：请确认手机号已注册、对方是发单方，且还不是这个企业的成员。",
  "organizations.members.error.lastAdmin": "不能移除最后一个管理员",
  "organizations.members.error.removeFailed": "未能移除该成员。",
  "organizations.members.column.paymentLimit":
    "付款上限",
  "organizations.members.limit.admin":
    "不受限（管理员）",
  "organizations.members.limit.none":
    "未授权",
  "organizations.members.limit.field":
    "单张付款上限（NZD）",
  "organizations.members.limit.set":
    "设置上限",
  "organizations.members.limit.saving":
    "保存中…",
  "organizations.members.limit.revoke":
    "撤销",
  "organizations.members.limit.revoking":
    "撤销中…",
  "organizations.members.limit.updated":
    "已更新付款上限",
  "organizations.members.limit.revoked":
    "已撤销付款上限",
  "organizations.members.error.limitInvalid":
    "请输入 NZ$0.01 到 NZ$2,000,000.00 之间的 NZD 金额，最多两位小数",
  "organizations.members.error.limitAdmin":
    "管理员不受付款上限约束，不能设置或撤销",
  "organizations.members.error.limitFailed":
    "未能更新该成员的付款上限。",
  "organizations.new.metaTitle": "注册企业 · Worko",
  "organizations.new.title": "注册企业",
  "organizations.new.description":
    "注册后你将成为这个企业的管理员。",
  "organizations.new.field.name": "企业名称",
  "organizations.new.field.nzbn": "NZBN",
  "organizations.new.field.nzbnHelp": "13 位数字的新西兰商业编号（只校验格式）",
  "organizations.new.field.gstNumber": "GST 号（可空）",
  "organizations.new.field.gstNumberHelp": "8 或 9 位数字，已注册 GST 时填写",
  "organizations.new.error.name": "请输入合法的企业名称",
  "organizations.new.error.nzbn": "NZBN 必须是 13 位数字",
  "organizations.new.error.nzbnTaken": "该 NZBN 已被注册",
  "organizations.new.error.gstNumber": "GST 号必须是 8 或 9 位数字",
  "organizations.new.submit": "注册",
  "organizations.new.submitting": "注册中…",
};

export default zhCN;
