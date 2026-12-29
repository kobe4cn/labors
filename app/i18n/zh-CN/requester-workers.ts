// 简体中文字典，Requester 的 Favorite / Block 名单页（requester.workers.*，
// #2260，#1479 拆）。用词跟工单详情页的标记按钮一致（zh-CN/requester.ts 的
// requester.jobDetail.workerMark.*）：Favorite 译「收藏」，Block 译「拉黑」，
// Worker 译「工人」，Job 译「工单」。与 en/requester-workers.ts 的键集合一致
//（Record<keyof typeof enRequesterWorkers, string> 强制齐全）。
import enRequesterWorkers from "../en/requester-workers";

const zhCN: Record<keyof typeof enRequesterWorkers, string> = {
  "requester.workers.metaTitle": "收藏与拉黑 · Worko",
  "requester.workers.title": "收藏与拉黑",
  "requester.workers.description":
    "你标记过的工人，按他们给你做过的最近一张工单列出。",
  "requester.workers.column.kind": "标记",
  "requester.workers.column.markedAt": "标记时间",
  "requester.workers.column.job": "最近的工单",
  "requester.workers.kind.favorite": "收藏",
  "requester.workers.kind.block": "拉黑",
  "requester.workers.noJob": "没有可显示的工单",
  "requester.workers.empty": "你还没有标记过工人。",
  "requester.workers.column.actions": "操作",
  "requester.workers.unmark": "撤销",
  // 收藏行的拉黑操作（#3311）：用词同工单详情页的标记按钮（Block 译
  // 「拉黑」，见文件头注释）。
  "requester.workers.block": "拉黑",
  "requester.workers.unmarkConflict":
    "名单在你打开页面后有变化，请查看刷新后的名单再操作。",
};

export default zhCN;
