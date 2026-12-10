// 简体中文字典，Operator 运营后台的键（operator.*），与 en/operator.ts 的
// 键集合一致（Record<keyof typeof enOperator, string> 强制齐全）。
// Call-out Fee、Service Fee 等术语按 GLOSSARY 译名约定处理；Category 按术语表当专有词。
import enOperator from "../en/operator";

const zhCN: Record<keyof typeof enOperator, string> = {
  "operator.shell.navLabel": "Operator 主导航",
  "operator.user.operator-2": "运营 2",
  "operator.categories.metaTitle": "Category · Labors",
  "operator.categories.title": "Category",
  "operator.categories.description": "平台维护的 Job Category，按列表顺序展示。",
  "operator.categories.column.name": "Category",
  "operator.categories.column.callOutFee": "Call-out Fee",
  "operator.categories.column.minPhotos": "最少照片",
  "operator.categories.column.warrantyDays": "质保期（天）",
  "operator.categories.column.serviceFee": "平台服务费",
  "operator.categories.column.evidenceType": "完工凭证",
  "operator.categories.column.priceGuide": "参考价",
  "operator.categories.column.status": "状态",
  "operator.categories.column.edit": "操作",
  "operator.categories.empty": "还没有 Category。",
  "operator.categories.edit": "编辑",
  // Category 编辑页（#180）
  "operator.categoryEdit.metaTitle": "编辑 Category · Labors",
  "operator.categoryEdit.description":
    "修改只影响之后发布的 Job；已发布的 Job 仍按发布时保存的参数计算。",
  "operator.categoryEdit.section.parameters": "参数",
  "operator.categoryEdit.field.callOutFee": "Call-out Fee",
  "operator.categoryEdit.field.minPhotos": "最少照片",
  "operator.categoryEdit.field.priceGuideMin": "参考价（下限）",
  "operator.categoryEdit.field.priceGuideMax": "参考价（上限）",
  "operator.categoryEdit.field.priceGuideHelp": "两端都留空表示该 Category 不设参考价。",
  "operator.categoryEdit.field.warrantyDays": "质保期（天）",
  "operator.categoryEdit.field.feePercent": "平台服务费（百分比）",
  "operator.categoryEdit.field.feeFixed": "平台服务费（固定额）",
  "operator.categoryEdit.field.evidenceType": "完工凭证",
  "operator.categoryEdit.save": "保存修改",
  "operator.categoryEdit.saving": "保存中…",
  // 停用 / 重新启用（#337）：停用后不能用于发布新 Job，已有 Job 不受影响。
  "operator.categoryEdit.section.status": "状态",
  "operator.categoryEdit.statusHelp":
    "停用后不能再选该 Category 发布新 Job；已发布的 Job 不受影响。",
  "operator.categoryEdit.deactivate": "停用",
  "operator.categoryEdit.activate": "启用",
  "operator.categoryEdit.error.invalid": "输入不合法。",
  "operator.categoryEdit.error.outOfRange": "超出允许的范围。",
  "operator.categoryEdit.error.priceGuideIncomplete": "区间要两端都填，或两端都留空。",
  "operator.categoryEdit.error.priceGuideOrder": "下限不能高于上限。",
  "operator.evidence.pickup-delivery": "取货 + 送达照片",
  "operator.evidence.before-after": "前后对比照片",
};

export default zhCN;
