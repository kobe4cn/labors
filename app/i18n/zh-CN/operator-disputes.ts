// 简体中文字典，运营后台 Dispute 列表页的键（operator.disputes.*），与
// en/operator-disputes.ts 的键集合一致（Record<keyof typeof
// enOperatorDisputes, string> 强制齐全）。Dispute 按译名约定保留英文
//（#1115）、Rework 译「返工」；状态名复用 common.status.*。
import enOperatorDisputes from "../en/operator-disputes";

const zhCN: Record<keyof typeof enOperatorDisputes, string> = {
  "operator.disputes.metaTitle": "Dispute · Labors",
  "operator.disputes.title": "Dispute",
  "operator.disputes.description":
    "等待运营裁决的工单，以及返工还没走完的工单。",
  "operator.disputes.column.job": "工单",
  "operator.disputes.column.status": "状态",
  "operator.disputes.empty": "没有待处理的 Dispute。",
};

export default zhCN;
