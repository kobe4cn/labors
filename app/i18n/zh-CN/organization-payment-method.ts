// 简体中文字典，/requester/organizations/:orgId/payment-method 的键
//（organizationPaymentMethod.*），与 en/organization-payment-method.ts 的键集合一致
//（Record<keyof typeof enOrganizationPaymentMethod, string> 强制齐全）。
import enOrganizationPaymentMethod from "../en/organization-payment-method";

const zhCN: Record<keyof typeof enOrganizationPaymentMethod, string> = {
  "organizationPaymentMethod.metaTitle": "付款方式 · Labors",
  "organizationPaymentMethod.title": "付款方式",
  "organizationPaymentMethod.description":
    "当前 Organization 已绑定的付款方式。",
  "organizationPaymentMethod.empty": "尚未绑定付款方式",
  "organizationPaymentMethod.cardTitle": "当前付款方式",
  "organizationPaymentMethod.field.type": "类型",
  "organizationPaymentMethod.field.brand": "品牌",
  "organizationPaymentMethod.field.last4": "后 4 位",
  "organizationPaymentMethod.type.card": "银行卡",
  "organizationPaymentMethod.type.nz_bank_account": "新西兰银行账户",
};

export default zhCN;
