// 简体中文字典，运营后台 Job 详情页的键（operator.jobDetail.*），与
// en/operator-job-detail.ts 的键集合一致（Record<keyof typeof
// enOperatorJobDetail, string> 强制齐全）。Job 译「工单」、
// Organization / Category 按术语表当专有词，与 zh-CN/operator-jobs.ts
// 的译名一致；Tier 四档译名沿用 zh-CN/operator.ts。
import enOperatorJobDetail from "../en/operator-job-detail";

const zhCN: Record<keyof typeof enOperatorJobDetail, string> = {
  "operator.jobDetail.metaTitle": "工单 · Worko",
  "operator.jobDetail.description": "只读的工单详情，供运营电话核对使用。",
  "operator.jobDetail.backToList": "返回工单列表",
  // 财务 Operator 专属入口，去网关外退款登记页（#2094）。
  "operator.jobDetail.registerExternalRefund": "登记网关外退款",
  // 财务 Operator 专属入口，去工单资金流水页（#2822）。
  "operator.jobDetail.viewLedger": "资金流水",
  "operator.jobDetail.section.job": "工单信息",
  "operator.jobDetail.section.requester": "下单人",
  "operator.jobDetail.section.worker": "当前接单工人",
  // No-show 区块（#2735）：有被判 No-show 的接单时显示。徽章与时间线
  // 节点文案沿用 Worker 端（worker.assignments.noShow* /
  // worker.assignment.noShow.timelineNode*）；No-show 按术语表保留英文。
  "operator.jobDetail.section.noShow": "No-show",
  "operator.jobDetail.noShow.badge": "No-show",
  "operator.jobDetail.noShow.badgeOverturned": "No-show 已撤销（申诉成立）",
  "operator.jobDetail.noShow.timelineNode": "已判定 No-show",
  "operator.jobDetail.noShow.timelineNode.appealUpheld": "申诉成立",
  "operator.jobDetail.field.description": "需求描述",
  "operator.jobDetail.field.address": "地址",
  "operator.jobDetail.field.dropoff": "送达地址",
  "operator.jobDetail.field.timeWindow": "时间窗",
  "operator.jobDetail.field.price": "工单价格",
  "operator.jobDetail.field.status": "状态",
  "operator.jobDetail.field.name": "名字",
  "operator.jobDetail.field.phone": "电话",
  "operator.jobDetail.field.organization": "Organization",
  "operator.jobDetail.field.tier": "Tier",
  "operator.jobDetail.field.assignmentStatus": "接单状态",
};

export default zhCN;
