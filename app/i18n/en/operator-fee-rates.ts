// English dictionary, keys for the Operator fee-rates page
// (operator.feeRates.*, #2934, ADR 0033). The sidebar entry
// common.nav.operator.feeRates lives here too, so this ticket touches no
// shared dictionary file. Key sets across languages are kept identical via
// Record<keyof typeof en, string> in the zh-CN file. Terms follow
// GLOSSARY.md: Service Fee / Payment Fee, one global set scheduled by
// finance (this page is read-only; the form lands with #2936).
export default {
  "common.nav.operator.feeRates": "Fee rates",
  "operator.feeRates.metaTitle": "Fee rates · Worko",
  "operator.feeRates.title": "Fee rates",
  "operator.feeRates.description":
    "The global Service Fee and payment fee, one set for the whole platform. Scheduled changes take effect automatically at their effective time (New Zealand time); a row marked superseded was replaced by a later entry at the same effective time.",
  "operator.feeRates.current.title": "Currently effective",
  "operator.feeRates.pending.title": "Scheduled, not yet effective",
  "operator.feeRates.history.title": "History",
  "operator.feeRates.column.effectiveFrom": "Effective from",
  "operator.feeRates.column.serviceFee": "Service Fee",
  "operator.feeRates.column.paymentFee": "Payment fee",
  "operator.feeRates.column.enteredBy": "Entered by",
  "operator.feeRates.column.enteredAt": "Entered at",
  // 两项都是 0 的费率（GLOSSARY「Payment Fee」：设为 0 时由平台承担）。
  "operator.feeRates.notCharged": "Not charged (covered by the platform)",
  // 迁移写入的初始排期行没有录入人，显示「系统」（#2934）。
  "operator.feeRates.enteredBy.system": "System",
  "operator.feeRates.superseded": "Superseded",
  "operator.feeRates.pending.empty": "No scheduled changes.",
  "operator.feeRates.history.empty": "No past schedules.",
};
