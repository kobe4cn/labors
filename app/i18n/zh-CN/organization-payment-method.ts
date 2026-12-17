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
  "organizationPaymentMethod.action.bind": "绑定付款方式",
  "organizationPaymentMethod.action.replace": "替换付款方式",
  "organizationPaymentMethod.action.starting": "正在准备…",
  "organizationPaymentMethod.action.remove": "解绑",
  "organizationPaymentMethod.action.removing": "正在解绑…",
  // #1943：解绑是破坏性操作（解绑后这个 Organization 就没有付款方式了），
  // 先弹确认框，确认后才提交 intent=remove。
  "organizationPaymentMethod.confirmRemove.title": "确认解绑付款方式？",
  "organizationPaymentMethod.confirmRemove.body":
    "解绑后这个 Organization 就没有付款方式了。",
  "organizationPaymentMethod.confirmRemove.confirm": "解绑",
  "organizationPaymentMethod.setup.submit": "确认绑定",
  "organizationPaymentMethod.setup.submitting": "正在绑定…",
  "organizationPaymentMethod.setup.cancel": "取消",
  "organizationPaymentMethod.gatewayNotConfigured": "付款网关未配置。",
  "organizationPaymentMethod.paymentsUnavailable": "收款未开启。",
  "organizationPaymentMethod.bindSuccess": "绑定成功。",
  "organizationPaymentMethod.removeSuccess": "解绑成功。",
  // 提示文案按票的验收标准原文（#1390 的 sandcastle:decided 评论），不带句号。
  "organizationPaymentMethod.paymentMethodChanged":
    "付款方式已被更改，请刷新后重试",
  // #1923：绑定的幂等冲突（409）与命令层 / 网关拒绝（bindFailed）都留在
  // 本页提示，不再跳错误页。
  "organizationPaymentMethod.retryLater": "有另一个请求正在处理，请稍后重试",
  "organizationPaymentMethod.bindFailed": "绑定失败，请核对信息后重试。",
  // #1924：Stripe.js 没加载成功（网络中断、被浏览器插件拦截）时，提交才提示，
  // 渲染时不显示。
  "organizationPaymentMethod.stripeUnavailable": "付款服务暂时不可用，请稍后再试。",
};

export default zhCN;
