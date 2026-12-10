// 简体中文字典，Operator 运营后台的键（operator.*），与 en/operator.ts 的
// 键集合一致（Record<keyof typeof enOperator, string> 强制齐全）。
// Call-out Fee、Service Fee 等术语按 GLOSSARY 译名约定处理。
import enOperator from "../en/operator";

const zhCN: Record<keyof typeof enOperator, string> = {
  "operator.shell.navLabel": "Operator 主导航",
  "operator.user.operator-2": "运营 2",
  "operator.categories.metaTitle": "服务类目 · Labors",
  "operator.categories.title": "服务类目",
  "operator.categories.description": "平台维护的工单类目，按列表顺序展示；编辑功能后续提供。",
  "operator.categories.column.name": "类目",
  "operator.categories.column.callOutFee": "Call-out Fee",
  "operator.categories.column.minPhotos": "最少照片",
  "operator.categories.column.warrantyDays": "质保期（天）",
  "operator.categories.column.serviceFee": "平台服务费",
  "operator.categories.column.evidenceType": "完工凭证",
  "operator.categories.column.priceGuide": "参考价",
  "operator.categories.column.status": "状态",
  "operator.categories.empty": "还没有类目。",
  "operator.evidence.pickup-delivery": "取货 + 送达照片",
  "operator.evidence.before-after": "前后对比照片",
};

export default zhCN;
