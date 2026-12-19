// 简体中文字典，/requester/organizations 与 Requester 导航「Organization」项的键
//（organizations.*，#2177），与 en/organizations.ts 的键集合一致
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
};

export default zhCN;
