// 简体中文字典，运营后台全局费率页的键（operator.feeRates.*，#2934，
// ADR 0033），与 en/operator-fee-rates.ts 的键集合一致（Record<keyof
// typeof enOperatorFeeRates, string> 强制齐全）。Service Fee 译「平台服务费」、
// Payment Fee 译「支付手续费」（GLOSSARY 与 terms.ts 译名表）。
import enOperatorFeeRates from "../en/operator-fee-rates";

const zhCN: Record<keyof typeof enOperatorFeeRates, string> = {
  "common.nav.operator.feeRates": "费率",
  "operator.feeRates.metaTitle": "费率 · Worko",
  "operator.feeRates.title": "费率",
  "operator.feeRates.description":
    "全平台统一的平台服务费与支付手续费。排期到生效时刻自动切换（新西兰时间）；同一生效时刻被更晚录入覆盖的排期标「已被替代」。本页只读。",
  "operator.feeRates.current.title": "当前生效",
  "operator.feeRates.pending.title": "待生效",
  "operator.feeRates.history.title": "历史排期",
  "operator.feeRates.column.effectiveFrom": "生效时刻",
  "operator.feeRates.column.serviceFee": "平台服务费",
  "operator.feeRates.column.paymentFee": "支付手续费",
  "operator.feeRates.column.enteredBy": "录入人",
  "operator.feeRates.column.enteredAt": "录入时间",
  // 两项都是 0 的费率（GLOSSARY「Payment Fee」：设为 0 时由平台承担）。
  "operator.feeRates.notCharged": "不收（平台承担）",
  // 迁移写入的初始排期行没有录入人，显示「系统」（#2934）。
  "operator.feeRates.enteredBy.system": "系统",
  "operator.feeRates.superseded": "已被替代",
  "operator.feeRates.pending.empty": "没有待生效的变更。",
  "operator.feeRates.history.empty": "没有历史排期。",
};

export default zhCN;
