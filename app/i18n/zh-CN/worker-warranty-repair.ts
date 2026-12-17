// 简体中文字典，Worker 返修单页的键（worker.warrantyRepair.*），与
// en/worker-warranty-repair.ts 的键集合一致（Record<keyof typeof
// enWorkerWarrantyRepair, string> 强制齐全）。用词照 zh-CN/operator-warranty.ts
// 与 GLOSSARY：被另派的 Worker 的返修记录称「返修单」，费用是「返修费」，
// Requester 译「发单方」，Job 译「工单」；状态名与运营后台的返修单一致。
// #1594 用 list.title / list.open 两个键在「我的工单」页接上入口，键放在这里，
// 那张票不用再改 i18n 文件。
import enWorkerWarrantyRepair from "../en/worker-warranty-repair";

const zhCN: Record<keyof typeof enWorkerWarrantyRepair, string> = {
  "worker.warrantyRepair.metaTitle": "返修单 · Labors",
  "worker.warrantyRepair.title": "返修单",
  "worker.warrantyRepair.job": "工单",
  "worker.warrantyRepair.suburb": "所在城区",
  "worker.warrantyRepair.address": "地址",
  "worker.warrantyRepair.addressPurged": "地址已按保留期清除，请联系运营。",
  "worker.warrantyRepair.dropoffAddress": "送达地址",
  "worker.warrantyRepair.fee": "返修费",
  "worker.warrantyRepair.feeHelp": "由平台出资，发单方确认返修后支付。",
  "worker.warrantyRepair.status": "状态",
  "worker.warrantyRepair.status.assigned": "已指派",
  "worker.warrantyRepair.status.submitted": "已提交",
  "worker.warrantyRepair.status.completed": "已完成",
  "worker.warrantyRepair.status.timedOut": "超时",
  "worker.warrantyRepair.status.cancelled": "已取消",
  "worker.warrantyRepair.description": "需要返修的问题",
  "worker.warrantyRepair.submit": "提交返修",
  "worker.warrantyRepair.submitting": "提交中…",
  "worker.warrantyRepair.submittedHint": "已提交，等待发单方确认返修。",
  "worker.warrantyRepair.error.conflict": "这张返修单的状态已经变化，请刷新页面查看最新状态。",
  "worker.warrantyRepair.error.invalid_intent": "表单提交不正确，请刷新页面后重试。",
  "worker.warrantyRepair.list.title": "返修",
  "worker.warrantyRepair.list.open": "打开返修单",
};

export default zhCN;
