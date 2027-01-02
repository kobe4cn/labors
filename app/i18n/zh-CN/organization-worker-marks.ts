// 简体中文字典，企业「工人标记」管理页 /requester/organizations/:orgId/worker-marks
// 的键（organizationWorkerMarks.*，#3918，#3711 拆 1）与「我的企业」列表页的
// 入口链接。用词跟 Requester 自己的名单页一致（zh-CN/requester-workers.ts）：
// Favorite 译「收藏」，Block 译「拉黑」，Worker 译「工人」，Job 译「工单」；
// 企业名下的 Job 写「企业单」，标记人查不到写「未知成员」。撤销按钮与错误
// 文案给拆 2（#3919）用。与 en/organization-worker-marks.ts 的键集合一致
//（Record<keyof typeof enOrganizationWorkerMarks, string> 强制齐全）。
import enOrganizationWorkerMarks from "../en/organization-worker-marks";

const zhCN: Record<keyof typeof enOrganizationWorkerMarks, string> = {
  "organizationWorkerMarks.link": "工人标记",
  "organizationWorkerMarks.metaTitle": "工人标记 · Worko",
  "organizationWorkerMarks.title": "工人标记",
  "organizationWorkerMarks.description":
    "成员以本企业名义做的收藏与拉黑，连同标记人。",
  "organizationWorkerMarks.column.kind": "标记",
  "organizationWorkerMarks.column.markedBy": "标记人",
  "organizationWorkerMarks.column.markedAt": "标记时间",
  "organizationWorkerMarks.column.job": "企业单",
  "organizationWorkerMarks.kind.favorite": "收藏",
  "organizationWorkerMarks.kind.block": "拉黑",
  "organizationWorkerMarks.noJob": "没有可显示的企业单",
  "organizationWorkerMarks.markerUnknown": "未知成员",
  "organizationWorkerMarks.empty.title": "还没有工人标记",
  "organizationWorkerMarks.empty.description":
    "成员以本企业名义做的收藏与拉黑会显示在这里。",
  // 拆 2（#3919）：每行的撤销按钮与 action 回给页面的错误提示。
  "organizationWorkerMarks.revoke": "撤销",
  "organizationWorkerMarks.error.revokeInvalid": "请求无效，请刷新页面后重试。",
  "organizationWorkerMarks.error.revokeNotFound":
    "这一行已经对不上本企业工单上的工人，不能在这里撤销。",
  "organizationWorkerMarks.error.revokeConflict":
    "名单在你打开页面后有变化，请查看刷新后的名单再操作。",
};

export default zhCN;
