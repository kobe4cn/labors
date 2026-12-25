// 简体中文字典，运营后台 Bonus 候选名单页的键（operator.bonusCandidates.*，
// #2871），与 en/operator-bonus-candidates.ts 的键集合一致（Record<keyof
// typeof enOperatorBonusCandidates, string> 强制齐全）。Tier、Reliability
// 保留英文（terms.ts 译名表与代码注释同一种写法），Service Fee 按译名表
// 译作「平台服务费」。
import enOperatorBonusCandidates from "../en/operator-bonus-candidates";

const zhCN: Record<keyof typeof enOperatorBonusCandidates, string> = {
  "operator.bonusCandidates.metaTitle": "Bonus 候选名单 · Worko",
  "operator.bonusCandidates.title": "Bonus 候选名单",
  // 打款页页头进名单页的链接文字（#2871）。
  "operator.bonusCandidates.link": "Bonus 候选名单",
  "operator.bonusCandidates.description":
    "{month} 满足默认条件的工人。名单只是参考——金额由财务决定，不按单计算。",
  "operator.bonusCandidates.month": "月份",
  "operator.bonusCandidates.monthView": "查看",
  "operator.bonusCandidates.exportCsv": "导出 CSV",
  "operator.bonusCandidates.summary.workers": "入选人数",
  "operator.bonusCandidates.summary.completed": "完成单数",
  "operator.bonusCandidates.summary.jobPriceTotal": "工单价格合计",
  "operator.bonusCandidates.summary.serviceFeeTotal":
    "平台服务费合计（奖金池参考）",
  "operator.bonusCandidates.column.worker": "工人",
  "operator.bonusCandidates.column.tier": "Tier",
  "operator.bonusCandidates.column.reliability": "Reliability",
  "operator.bonusCandidates.column.completed": "完成单数",
  "operator.bonusCandidates.column.jobPriceTotal": "工单价格合计",
  "operator.bonusCandidates.column.serviceFeeTotal":
    "平台服务费合计（奖金池参考）",
  "operator.bonusCandidates.column.actions": "操作",
  "operator.bonusCandidates.empty": "{month} 没有符合条件的工人。",
  "operator.bonusCandidates.grant": "发放 Bonus",
  "operator.bonusCandidates.reason": "{month} 月度履约奖励",
};

export default zhCN;
