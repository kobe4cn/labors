// 简体中文字典，Requester 页面的键（requester.*），与 en/requester.ts 的键集合
// 一致（Record<keyof typeof enRequester, string> 强制齐全；全量键在 index.ts 合并处校验）。
import enRequester from "../en/requester";

const zhCN: Record<keyof typeof enRequester, string> = {
  "requester.shell.navLabel": "Requester 主导航",
  "requester.shell.mobileNavLabel": "Requester 手机导航",
  "requester.jobs.metaTitle": "我的工单 · Labors",
  "requester.jobs.title": "我的工单",
  "requester.jobs.description": "你发布的所有工单，最新的在最前面。",
  "requester.jobs.column.title": "标题",
  "requester.jobs.column.status": "状态",
  "requester.jobs.empty.title": "还没有工单",
  "requester.jobs.empty.description": "发布第一单，工人就可以抢单。",
  "requester.jobDetail.metaTitle": "工单详情 · Labors",
  "requester.jobDetail.descriptionTitle": "工单描述",
  "requester.jobDetail.backToList": "返回我的工单",
};

export default zhCN;
