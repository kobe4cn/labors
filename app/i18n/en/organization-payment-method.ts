// English dictionary, keys for /requester/organizations/:orgId/payment-method
// (organizationPaymentMethod.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "organizationPaymentMethod.metaTitle": "Payment method · Labors",
  "organizationPaymentMethod.title": "Payment method",
  "organizationPaymentMethod.description":
    "Saved payment method for this Organization.",
  "organizationPaymentMethod.empty": "No payment method saved yet",
  "organizationPaymentMethod.cardTitle": "Saved payment method",
  "organizationPaymentMethod.field.type": "Type",
  "organizationPaymentMethod.field.brand": "Brand",
  "organizationPaymentMethod.field.last4": "Last 4 digits",
  "organizationPaymentMethod.type.card": "Card",
  "organizationPaymentMethod.type.nz_bank_account": "NZ bank account",
  "organizationPaymentMethod.action.bind": "Add payment method",
  "organizationPaymentMethod.action.replace": "Replace payment method",
  "organizationPaymentMethod.action.starting": "Preparing…",
  "organizationPaymentMethod.action.remove": "Remove",
  "organizationPaymentMethod.action.removing": "Removing…",
  // #1943：解绑是破坏性操作（解绑后这个 Organization 就没有付款方式了），
  // 先弹确认框，确认后才提交 intent=remove。
  "organizationPaymentMethod.confirmRemove.title": "Remove payment method?",
  "organizationPaymentMethod.confirmRemove.body":
    "After removing, this Organization will have no payment method.",
  "organizationPaymentMethod.confirmRemove.confirm": "Remove",
  "organizationPaymentMethod.setup.submit": "Save payment method",
  "organizationPaymentMethod.setup.submitting": "Saving payment method…",
  "organizationPaymentMethod.setup.cancel": "Cancel",
  "organizationPaymentMethod.gatewayNotConfigured":
    "Payment gateway is not configured.",
  "organizationPaymentMethod.paymentsUnavailable":
    "Payment collection is not enabled.",
  "organizationPaymentMethod.bindSuccess": "Payment method saved.",
  "organizationPaymentMethod.removeSuccess": "Payment method removed.",
  "organizationPaymentMethod.paymentMethodChanged":
    "Payment method was changed. Please refresh and try again.",
  // #1923：绑定的幂等冲突（409）与命令层 / 网关拒绝（bindFailed）都留在
  // 本页提示，不再跳错误页。
  "organizationPaymentMethod.retryLater":
    "Another request is in progress. Please try again later.",
  "organizationPaymentMethod.bindFailed":
    "Could not save payment method. Please check your details and try again.",
  // #1924：Stripe.js 没加载成功（网络中断、被浏览器插件拦截）时，提交才提示，
  // 渲染时不显示。
  "organizationPaymentMethod.stripeUnavailable":
    "Payment service is temporarily unavailable. Please try again later.",
} as const;
