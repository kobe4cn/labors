// 简体中文字典，运营后台 Warranty Claim 队列与详情页的键
//（operator.warranty.*）加侧栏标签键 common.nav.operator.warranty，与
// en/operator-warranty.ts 的键集合一致（Record<keyof typeof
// enOperatorWarranty, string> 强制齐全）。GLOSSARY：「返修」专指 Warranty
// Claim，另一名 Worker 返修的记录称「返修单」；Warranty Claim 与发单方
// 质保区块（#1542）一致译作「返修申请」（不在术语表的保留英文清单里）。Claim 与返修单的状态用本文件自己的键，不复用
// common.status.*（那里的 open / accepted 是 Job 与 Assignment 的状态）。
import enOperatorWarranty from "../en/operator-warranty";

const zhCN: Record<keyof typeof enOperatorWarranty, string> = {
  "common.nav.operator.warranty": "返修申请",
  "operator.warranty.metaTitle": "返修申请 · Labors",
  "operator.warranty.title": "返修申请",
  "operator.warranty.description":
    "等待运营处理的质保返修请求：原工人拒绝、超时未响应，或已另派工人返修。",
  "operator.warranty.column.job": "工单",
  "operator.warranty.column.requester": "发单方",
  "operator.warranty.column.worker": "原工人",
  "operator.warranty.column.status": "状态",
  "operator.warranty.column.raisedAt": "提出时间",
  "operator.warranty.empty": "没有等待运营处理的返修申请。",
  "operator.warranty.claimStatus.refused": "已拒绝",
  "operator.warranty.claimStatus.timedOut": "超时",
  "operator.warranty.claimStatus.reassigned": "已另派",
  "operator.warranty.detail.metaTitle": "返修申请 · Labors",
  "operator.warranty.detail.title": "返修申请",
  "operator.warranty.detail.back": "返回返修申请队列",
  "operator.warranty.detail.claim": "申请",
  "operator.warranty.detail.description": "说明",
  "operator.warranty.detail.descriptionLang": "原文语言",
  "operator.warranty.repair.title": "返修单",
  "operator.warranty.repair.worker": "工人",
  "operator.warranty.repair.fee": "返修费",
  "operator.warranty.repair.status": "状态",
  "operator.warranty.repair.assignedAt": "指派时间",
  "operator.warranty.repair.status.assigned": "已指派",
  "operator.warranty.repair.status.submitted": "已提交",
  "operator.warranty.repair.status.completed": "已完成",
  "operator.warranty.repair.status.timedOut": "超时",
  "operator.warranty.repair.status.cancelled": "已取消",
};

export default zhCN;
