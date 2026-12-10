// English dictionary, keys for Worker pages (worker.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "worker.shell.title": "Jobs",
  "worker.shell.navLabel": "Worker main navigation",
  // 可抢列表（#235）
  "worker.jobs.metaTitle": "Jobs · Labors",
  "worker.jobs.empty.title": "No open jobs right now",
  "worker.jobs.empty.description":
    "New jobs will appear here — check back soon.",
  // 工单详情（#235）：「抢单」是全站唯一的 accent 按钮
  "worker.jobDetail.metaTitle": "Job details · Labors",
  "worker.jobDetail.youReceive": "You receive",
  "worker.jobDetail.descriptionTitle": "Description",
  "worker.jobDetail.grab": "Grab this job",
  "worker.jobDetail.taken": "Already grabbed",
  "worker.jobDetail.backToList": "Back to jobs",
  // 质保期（#329）：抢单前显示 Category 快照的天数
  "worker.jobDetail.warranty": "Warranty",
  "worker.jobDetail.warrantyDaysUnit": "days",
  "worker.jobDetail.noWarranty": "No warranty",
  // Assignment 详情（#235 最小版：标题 + 状态 + 时间窗口）
  "worker.assignment.metaTitle": "Assignment · Labors",
  "worker.assignment.backToJobs": "Back to jobs",
  // Acceptance 之后显示质保到期日（#329）
  "worker.assignment.warrantyEndsAt": "Warranty ends",
  // 我的工单列表（#300）：进行中 / 已完成两个分段
  "worker.assignments.metaTitle": "My assignments · Labors",
  "worker.assignments.title": "My assignments",
  "worker.assignments.inProgress": "In progress",
  "worker.assignments.completed": "Completed",
  "worker.assignments.empty.inProgress": "No assignments in progress yet",
  "worker.assignments.empty.completed": "No completed assignments yet",
} as const;
