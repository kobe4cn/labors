// 简体中文字典，Worker 页面的键（worker.*），与 en/worker.ts 的键集合一致
//（Record<keyof typeof enWorker, string> 强制齐全；全量键在 index.ts 合并处校验）。
import enWorker from "../en/worker";

const zhCN: Record<keyof typeof enWorker, string> = {
  "worker.shell.title": "可抢工单",
  "worker.shell.navLabel": "Worker 主导航",
  // 可抢列表（#235）
  "worker.jobs.metaTitle": "抢单 · Labors",
  "worker.jobs.empty.title": "现在没有可抢的工单",
  "worker.jobs.empty.description": "新工单会出现在这里，记得常回来看看。",
  // 工单详情（#235）：「抢单」是全站唯一的 accent 按钮
  "worker.jobDetail.metaTitle": "工单详情 · Labors",
  "worker.jobDetail.youReceive": "到手金额",
  "worker.jobDetail.descriptionTitle": "工作内容",
  "worker.jobDetail.grab": "抢单",
  "worker.jobDetail.taken": "已被抢走",
  "worker.jobDetail.backToList": "返回抢单",
  // 质保期（#329）：抢单前显示 Category 快照的天数
  "worker.jobDetail.warranty": "质保",
  "worker.jobDetail.warrantyDaysUnit": "天",
  "worker.jobDetail.noWarranty": "无质保",
  // Assignment 详情（#235 最小版：标题 + 状态 + 时间窗口）
  "worker.assignment.metaTitle": "我的工单 · Labors",
  "worker.assignment.backToJobs": "返回抢单",
  // Acceptance 之后显示质保到期日（#329）
  "worker.assignment.warrantyEndsAt": "质保到期日",
  // 我的工单列表（#300）：进行中 / 已完成两个分段
  "worker.assignments.metaTitle": "我的工单 · Labors",
  "worker.assignments.title": "我的工单",
  "worker.assignments.inProgress": "进行中",
  "worker.assignments.completed": "已完成",
  "worker.assignments.empty.inProgress": "还没有进行中的工单",
  "worker.assignments.empty.completed": "还没有已完成的工单",
};

export default zhCN;
