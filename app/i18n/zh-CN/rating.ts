// 简体中文字典，Assignment 评分（#589）的键（worker.assignment.rating.*），
// 与 en/rating.ts 的键集合一致（Record<keyof typeof enRating, string>
// 强制齐全；全量键在 index.ts 合并处校验）。「发单方」是 Requester 的
// 统一译名（GLOSSARY / common.role.requester）。
import enRating from "../en/rating";

const zhCN: Record<keyof typeof enRating, string> = {
  "worker.assignment.rating.title": "给发单方评分",
  "worker.assignment.rating.submit": "提交评分",
  "worker.assignment.rating.rated": "已评分",
  "worker.assignment.rating.error.invalid": "请选择 1–5 的分数。",
  // Requester 的 Job 详情页给 Worker 评分（#591）。
  "requester.jobDetail.rating.title": "给 Worker 评分",
  "requester.jobDetail.rating.conflict":
    "这一单当前无法在这里评分，刷新后查看最新状态。",
};

export default zhCN;
