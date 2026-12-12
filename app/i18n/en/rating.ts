// 英文字典，Assignment 评分（#589 / #587 的展示侧）：Worker 在自己的
// Assignment 详情页给 Requester 打分的表单与「已评分 N」。键用
// worker.assignment.rating.*（页面在 Worker 端）；Requester 侧（#591）
// 的标题与 409 冲突文案是 requester.jobDetail.rating.*，中性的提交 /
// 已评分 / 分数无效直接复用 worker.assignment.rating.*。
const en = {
  "worker.assignment.rating.title": "Rate the requester",
  "worker.assignment.rating.submit": "Submit rating",
  "worker.assignment.rating.rated": "Rated",
  "worker.assignment.rating.error.invalid":
    "Choose a rating from 1 to 5.",
  // Requester 的 Job 详情页给 Worker 评分（#591）。
  "requester.jobDetail.rating.title": "Rate the worker",
  // 重复 / 未 accepted 的 409（不区分两种情况，一条文案）。
  "requester.jobDetail.rating.conflict":
    "This job can no longer be rated here. Refresh to see the latest status.",
};

export default en;
