// English dictionary, keys for the Operator fee-rates page
// (operator.feeRates.*, #2934 / #2936, ADR 0033). The sidebar entry
// common.nav.operator.feeRates lives here too, so this ticket touches no
// shared dictionary file. Key sets across languages are kept identical via
// Record<keyof typeof en, string> in the zh-CN file. Terms follow
// GLOSSARY.md: Service Fee / Payment Fee, one global set scheduled by
// finance.
export default {
  "common.nav.operator.feeRates": "Fee rates",
  "operator.feeRates.metaTitle": "Fee rates · Worko",
  "operator.feeRates.title": "Fee rates",
  "operator.feeRates.description":
    "The global Service Fee and Payment Fee, one set for the whole platform. Scheduled changes take effect automatically at their effective time (New Zealand time); a row marked superseded was replaced by a later entry at the same effective time.",
  "operator.feeRates.current.title": "Currently effective",
  "operator.feeRates.pending.title": "Scheduled, not yet effective",
  "operator.feeRates.history.title": "History",
  "operator.feeRates.column.effectiveFrom": "Effective from",
  "operator.feeRates.column.serviceFee": "Service Fee",
  "operator.feeRates.column.paymentFee": "Payment Fee",
  "operator.feeRates.column.enteredBy": "Entered by",
  "operator.feeRates.column.enteredAt": "Entered at",
  // 支付手续费 0/0 的长叫法（GLOSSARY「Payment Fee」：设为 0 时由平台
  // 承担）；只用于支付手续费列——服务费 0/0 用短叫法，复用
  // operator.categoryEdit.feeMode.off（#3426/#3480，#3723）。
  "operator.feeRates.notCharged": "Not charged (covered by the platform)",
  // 迁移写入的初始排期行没有录入人，显示「系统」（#2934）。
  "operator.feeRates.enteredBy.system": "System",
  "operator.feeRates.superseded": "Superseded",
  "operator.feeRates.pending.empty": "No scheduled changes.",
  "operator.feeRates.history.empty": "No past schedules.",
  // 排期表单（#2936）：生效时刻按新西兰时间，勾「立即生效」则忽略日期
  // 与时间；上限与 Category 单独费率一致（30% / NZ$10，ADR 0033）。
  "operator.feeRates.form.title": "Schedule a change",
  "operator.feeRates.form.description":
    "Enter the effective date and time in New Zealand time, or tick “effective immediately”. The percentage is at most 30% and each fixed amount at most NZ$10.",
  "operator.feeRates.form.effectiveDate": "Effective date (New Zealand time)",
  "operator.feeRates.form.effectiveTime": "Effective time (New Zealand time)",
  "operator.feeRates.form.immediate": "Effective immediately",
  "operator.feeRates.form.serviceFeePercent": "Service Fee percent (%)",
  "operator.feeRates.form.serviceFeeFixed": "Service Fee fixed amount (NZ$)",
  "operator.feeRates.form.paymentFeePercent": "Payment Fee percent (%)",
  "operator.feeRates.form.paymentFeeFixed": "Payment Fee fixed amount (NZ$)",
  // 「不收」勾选框（#3041）：勾上那一项按 0% + NZ$0.00 排期、输入框禁用；
  // 两项各一个、互不影响（ADR 0033 §1）。文案带上费用名，两个勾选框的
  // 可访问名称才能区分（读屏 / 按名称定位）；叫法按列分开（#3723）——
  // 服务费短叫法（同 operator.categoryEdit.feeMode.off），支付手续费保留
  // 「（covered by the platform）」。
  "operator.feeRates.form.serviceFeeOff": "Don't charge Service Fee",
  "operator.feeRates.form.paymentFeeOff":
    "Don't charge Payment Fee (covered by the platform)",
  "operator.feeRates.error.invalidDate":
    "Enter a valid date and time in New Zealand time.",
  "operator.feeRates.error.invalidNumber":
    "Enter a non-negative number with at most two decimal places.",
  "operator.feeRates.error.percentOutOfRange":
    "The percentage can be at most 30%.",
  "operator.feeRates.error.fixedOutOfRange":
    "The fixed amount can be at most NZ$10.",
  "operator.feeRates.error.inThePast": "The effective time must not be in the past.",
  "operator.feeRates.error.tooFarFuture":
    "The effective time can be at most 366 days ahead.",
  // 撤销（ADR 0033 第 3 条）：只追加，不删行；已生效或已被替代的不能撤。
  "operator.feeRates.revoke": "Revoke",
  "operator.feeRates.revokeError":
    "This schedule can no longer be revoked — it is already effective or already replaced. Refresh the page and try again.",
  "operator.feeRates.saved":
    "Saved. The schedule takes effect automatically at its effective time.",
};
