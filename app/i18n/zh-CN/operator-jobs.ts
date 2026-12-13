// 简体中文字典，运营后台 Job 列表页的键（operator.jobs.*），与
// en/operator-jobs.ts 的键集合一致（Record<keyof typeof enOperatorJobs,
// string> 强制齐全）。Job 译「工单」、Category 按术语表当专有词，
// 与 zh-CN/requester.ts、zh-CN/operator.ts 的译名一致。
import enOperatorJobs from "../en/operator-jobs";

const zhCN: Record<keyof typeof enOperatorJobs, string> = {
  "operator.jobs.metaTitle": "工单 · Labors",
  "operator.jobs.title": "工单",
  "operator.jobs.description": "平台全部工单，最新的在最前面，供人工核对。",
  "operator.jobs.filterLabel": "按状态筛选",
  "operator.jobs.filter.all": "全部",
  // open 筛选按钮与状态徽章（common.status.open）同词「可抢」（#1057）。
  "operator.jobs.filter.open": "可抢",
  "operator.jobs.filter.inProgress": "进行中",
  "operator.jobs.column.title": "标题",
  "operator.jobs.column.category": "Category",
  "operator.jobs.column.location": "地点",
  "operator.jobs.column.timeWindow": "时间窗",
  "operator.jobs.column.price": "Job 价格",
  "operator.jobs.column.status": "状态",
  // Worker 是术语表专有词，列表头不与中文拼接（同 credentials 列，#1057）。
  "operator.jobs.column.worker": "Worker",
  "operator.jobs.worker.assigned": "已接单",
  "operator.jobs.worker.none": "未接单",
  "operator.jobs.noCategory": "无 Category",
  "operator.jobs.empty": "没有符合筛选的工单。",
};

export default zhCN;
