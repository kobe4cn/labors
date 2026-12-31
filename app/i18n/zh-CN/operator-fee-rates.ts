// 简体中文字典，运营后台全局费率页的键（operator.feeRates.*，#2934 /
// #2936，ADR 0033），与 en/operator-fee-rates.ts 的键集合一致（Record<keyof
// typeof enOperatorFeeRates, string> 强制齐全）。Service Fee 译「平台服务费」、
// Payment Fee 译「支付手续费」（GLOSSARY 与 terms.ts 译名表）。
import enOperatorFeeRates from "../en/operator-fee-rates";

const zhCN: Record<keyof typeof enOperatorFeeRates, string> = {
  "common.nav.operator.feeRates": "费率",
  "operator.feeRates.metaTitle": "费率 · Worko",
  "operator.feeRates.title": "费率",
  "operator.feeRates.description":
    "全平台统一的平台服务费与支付手续费。排期到生效时刻自动切换（新西兰时间）；同一生效时刻被更晚录入覆盖的排期标「已被替代」。",
  "operator.feeRates.current.title": "当前生效",
  "operator.feeRates.pending.title": "待生效",
  "operator.feeRates.history.title": "历史排期",
  "operator.feeRates.column.effectiveFrom": "生效时刻",
  "operator.feeRates.column.serviceFee": "平台服务费",
  "operator.feeRates.column.paymentFee": "支付手续费",
  "operator.feeRates.column.enteredBy": "录入人",
  "operator.feeRates.column.enteredAt": "录入时间",
  // 支付手续费 0/0 的长叫法（GLOSSARY「Payment Fee」：设为 0 时由平台
  // 承担）；只用于支付手续费列——服务费 0/0 用短叫法，复用
  // operator.categoryEdit.feeMode.off（#3426/#3480，#3723）。
  "operator.feeRates.notCharged": "不收（平台承担）",
  // 迁移写入的初始排期行没有录入人，显示「系统」（#2934）。
  "operator.feeRates.enteredBy.system": "系统",
  "operator.feeRates.superseded": "已被替代",
  "operator.feeRates.pending.empty": "没有待生效的变更。",
  "operator.feeRates.history.empty": "没有历史排期。",
  // 排期表单（#2936）：生效时刻按新西兰时间，勾「立即生效」则忽略日期
  // 与时间；上限与 Category 单独费率一致（30% / NZ$10，ADR 0033）。
  "operator.feeRates.form.title": "排期新费率",
  "operator.feeRates.form.description":
    "填生效日期与时间（新西兰时间），或勾选「立即生效」。比例最高 30%，固定额最高 NZ$10。",
  "operator.feeRates.form.effectiveDate": "生效日期（新西兰时间）",
  "operator.feeRates.form.effectiveTime": "生效时间（新西兰时间）",
  "operator.feeRates.form.immediate": "立即生效",
  "operator.feeRates.form.serviceFeePercent": "平台服务费比例（%）",
  "operator.feeRates.form.serviceFeeFixed": "平台服务费固定额（NZ$）",
  "operator.feeRates.form.paymentFeePercent": "支付手续费比例（%）",
  "operator.feeRates.form.paymentFeeFixed": "支付手续费固定额（NZ$）",
  // 「不收」勾选框（#3041）：勾上那一项按 0% + NZ$0.00 排期、输入框禁用；
  // 两项各一个、互不影响（ADR 0033 §1）。文案带上费用名，两个勾选框的
  // 可访问名称才能区分（读屏 / 按名称定位）；叫法按列分开（#3723）——
  // 服务费短叫法（同 operator.categoryEdit.feeMode.off），支付手续费保留
  // 「（平台承担）」。
  "operator.feeRates.form.serviceFeeOff": "平台服务费不收",
  "operator.feeRates.form.paymentFeeOff": "支付手续费不收（平台承担）",
  "operator.feeRates.error.invalidDate": "请填写有效的新西兰时间日期与时间。",
  "operator.feeRates.error.invalidNumber": "请填写非负数字，最多两位小数。",
  "operator.feeRates.error.percentOutOfRange": "比例最高 30%。",
  "operator.feeRates.error.fixedOutOfRange": "固定额最高 NZ$10。",
  "operator.feeRates.error.inThePast": "生效时刻不能早于现在。",
  "operator.feeRates.error.tooFarFuture": "生效时刻最多排到 366 天以后。",
  // 撤销（ADR 0033 第 3 条）：只追加，不删行；已生效或已被替代的不能撤。
  "operator.feeRates.revoke": "撤销",
  "operator.feeRates.revokeError":
    "这条排期已不能撤销——已生效或已被替代。刷新页面后再试。",
  "operator.feeRates.saved": "已保存。排期到生效时刻自动切换。",
};

export default zhCN;
