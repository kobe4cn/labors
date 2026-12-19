// 简体中文字典，/requester/organizations 与 Requester 导航「Organization」项的键
//（organizations.*，#2177）、注册页 /requester/organizations/new 的键
//（organizations.new.*，#2178）、组织工单页
// /requester/organizations/:orgId/jobs 的键（organizations.jobs.*，#2182），
// 与 en/organizations.ts 的键集合一致
//（Record<keyof typeof enOrganizations, string> 强制齐全）。
import enOrganizations from "../en/organizations";

const zhCN: Record<keyof typeof enOrganizations, string> = {
  "organizations.nav": "Organization",
  "organizations.metaTitle": "我的 Organization · Labors",
  "organizations.title": "我的 Organization",
  "organizations.description": "你所属的 Organization 以及你在其中的角色。",
  "organizations.empty": "你还没有加入任何 Organization",
  "organizations.role.admin": "管理员",
  "organizations.role.member": "Member",
  "organizations.paymentMethodLink": "付款方式",
  "organizations.jobsLink": "工单",
  "organizations.jobs.metaTitle": "Organization 工单 · Labors",
  "organizations.jobs.title": "Organization 工单",
  "organizations.jobs.description":
    "这个 Organization 名下发布的全部工单，最新的在最前面。",
  "organizations.jobs.empty": "这个 Organization 还没有工单",
  "organizations.new.metaTitle": "注册 Organization · Labors",
  "organizations.new.title": "注册 Organization",
  "organizations.new.description":
    "注册后你将成为这个 Organization 的管理员。",
  "organizations.new.field.name": "Organization 名称",
  "organizations.new.field.nzbn": "NZBN",
  "organizations.new.field.nzbnHelp": "13 位数字的新西兰商业编号（只校验格式）",
  "organizations.new.field.gstNumber": "GST 号（可空）",
  "organizations.new.field.gstNumberHelp": "8 或 9 位数字，已注册 GST 时填写",
  "organizations.new.error.name": "请输入合法的 Organization 名称",
  "organizations.new.error.nzbn": "NZBN 必须是 13 位数字",
  "organizations.new.error.gstNumber": "GST 号必须是 8 或 9 位数字",
  "organizations.new.submit": "注册",
  "organizations.new.submitting": "注册中…",
};

export default zhCN;
