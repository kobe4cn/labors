// 简体中文字典，运营后台 Job 详情页的键（operator.jobDetail.*），与
// en/operator-job-detail.ts 的键集合一致（Record<keyof typeof
// enOperatorJobDetail, string> 强制齐全）。Job 译「工单」、Organization 按
// 译名表译「企业」（#3032），Category 按术语表当专有词，与
// zh-CN/operator-jobs.ts 的译名一致；Tier 四档译名沿用 zh-CN/operator.ts。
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
  "operator.jobDetail.field.organization": "企业",
  "operator.jobDetail.field.tier": "Tier",
  "operator.jobDetail.field.assignmentStatus": "接单状态",
  // 事件记录区块（#2821，UAT R4 G2-b）：这张工单全部 Assignment 的事件
  // 按时间正序。行里不带坐标——详情列只显示取整后的距离档（ADR 0017）。
  "operator.jobDetail.section.events": "事件记录",
  "operator.jobDetail.events.col.event": "事件",
  "operator.jobDetail.events.col.time": "时间",
  "operator.jobDetail.events.col.person": "相关人",
  "operator.jobDetail.events.col.detail": "详情",
  "operator.jobDetail.events.empty": "暂无事件。",
  "operator.jobDetail.events.event.grab": "抢单",
  "operator.jobDetail.events.event.checkIn": "到场签到",
  "operator.jobDetail.events.event.evidence": "提交完工凭证",
  // 同一 Assignment 多次提交（打回后重交，#3422）：第 n 次带序号，只提交
  // 一次用上面不带序号的键。序号按 Assignment 编，不按整张工单编。
  "operator.jobDetail.events.event.evidenceNumbered": "提交完工凭证（第 {n} 次）",
  // 打回与验收事件（R5-03，#3023）：打回按术语表译「打回」（Rework 指返工
  // 那一轮施工）；手动 / 自动是验收行的详情标注，不另立一种事件。
  "operator.jobDetail.events.event.rejected": "打回",
  "operator.jobDetail.events.event.accepted": "验收",
  "operator.jobDetail.events.event.abandon": "放弃",
  "operator.jobDetail.events.event.noShow": "已判定 No-show",
  "operator.jobDetail.events.event.noShowOverturned":
    "No-show 已撤销（申诉成立）",
  // Dispute 事件（#3024，Dispute 按术语表保留英文）：记录上每个动作一行，
  // 相关人取留痕的操作人；资金类裁决按四眼原则须财务确认才生效。
  "operator.jobDetail.events.event.disputeRaised": "Dispute 提交",
  "operator.jobDetail.events.event.reworkOrdered": "返工指令",
  "operator.jobDetail.events.event.disputeEscalated": "交终裁",
  "operator.jobDetail.events.event.verdictSubmitted": "裁决提交",
  "operator.jobDetail.events.event.verdictConfirmed": "财务确认",
  "operator.jobDetail.events.event.disputeResolved": "裁决生效",
  // 返修申请事件（#3024，术语表：Warranty Claim 译「返修申请」）：提出 /
  // 响应 / 提交返修 / 关闭，申请上每个留痕动作一行。
  "operator.jobDetail.events.event.warrantyRaised": "提出返修申请",
  "operator.jobDetail.events.event.warrantyResponded": "响应返修申请",
  "operator.jobDetail.events.event.warrantyRepairSubmitted": "提交返修",
  // 另派返修事件（#3671）：返修单上每个留痕动作一行——财务另派、另派的
  // 工人提交（相关人是返修单上的 Worker，不是申请上的原 Worker）、财务
  // 取消；超时结束的返修单没有取消行。Worker 照译名表写「工人」。
  "operator.jobDetail.events.event.warrantyRepairAssigned": "另派返修",
  "operator.jobDetail.events.event.warrantyReassignedRepairSubmitted":
    "另派工人提交返修",
  "operator.jobDetail.events.event.warrantyRepairCancelled": "另派返修已取消",
  "operator.jobDetail.events.event.warrantyClosed": "关闭返修申请",
  // 没有操作人的系统行（打回到期自动转 disputed；返修申请超时关闭，含之后
  // 赔付、另派返修的申请，关闭行仍取超时时刻）的相关人。
  "operator.jobDetail.events.person.system": "系统",
  "operator.jobDetail.events.event.reopened": "重新放出",
  "operator.jobDetail.events.autoGrab": "自动抢单",
  // 自动验收（72 小时窗口）标注；相关人列沿用 events.person.system。
  "operator.jobDetail.events.acceptedAuto": "自动验收",
  // 放弃分档（app/core/reliability.ts abandonmentSeverity）。
  "operator.jobDetail.events.abandon.light": "开工前 ≥24 小时",
  "operator.jobDetail.events.abandon.heavy": "开工前 24 小时内",
  "operator.jobDetail.events.abandon.afterStart": "开工后",
  // 开始前放弃且已付 Variation 退给了发单方（#3048/#3050）：退回的三项
  // 与合计，拼在放弃行详情之后——三项分开列、不合并展示（ADR 0004）。
  // {amount} 由代码 split/join 填入，t() 没有插值。
  "operator.jobDetail.events.abandon.variationAmount":
    "Variation 金额退款 {amount}",
  "operator.jobDetail.events.abandon.variationServiceFee":
    "Variation 平台服务费退款 {amount}",
  "operator.jobDetail.events.abandon.variationPaymentFee":
    "Variation 支付手续费退款 {amount}",
  "operator.jobDetail.events.abandon.variationTotal": "合计退款 {amount}",
  // 定位档（LocationCheckView）：精确距离由 formatExactDistance 填入
  //（<1000 m 用 {m}，≥1000 m 用 {km}，#2847）。文案与 Dispute 证据页一致
  //（operator.disputeEvidence.location.*）。
  "operator.jobDetail.events.loc.exact": "距地址约 {m} 米",
  "operator.jobDetail.events.loc.mismatch": "偏离 {km} 公里，超出范围",
  "operator.jobDetail.events.loc.mismatchMeters": "偏离 {m} 米，超出范围",
  "operator.jobDetail.events.loc.exactKm": "距地址约 {km} 公里",
  "operator.jobDetail.events.loc.estimate": "距地址约 {km} 公里（按城区估算）",
  "operator.jobDetail.events.loc.none": "未提供定位",
  // 取消事件（#2824，UAT R4 G2-b 2/2）：从账本推导——谁取消、何时、
  // 退款与 Call-out 金额。{amount} 由代码 split/join 填入，t() 没有插值。
  "operator.jobDetail.events.event.cancel": "取消",
  "operator.jobDetail.events.cancel.bySystem": "系统自动取消（No-show）",
  "operator.jobDetail.events.cancel.byWorker": "工人退出",
  "operator.jobDetail.events.cancel.refund": "退款 {amount}",
  "operator.jobDetail.events.cancel.callOut": "Call-out {amount}",
  "operator.jobDetail.events.cancel.fullRefund": "全额退款",
  // 退款网关状态（#3327，LEDG-005）：取消行按实际状态显示，与资金流水
  // 同一口径；非「已退」不再接「全额退款」。部分失败时已退与失败分开
  // 写，还有处理中的再接处理中一段。
  "operator.jobDetail.events.cancel.refundFailed": "退款失败 {amount}",
  "operator.jobDetail.events.cancel.refundProcessing": "退款处理中 {amount}",
  // 混合状态里的已退段（#3422）：「已退 X · 处理中 Y」等组合把所有非零
  // 金额都列出来，语序同下面的 refundPartial。
  "operator.jobDetail.events.cancel.refundRefunded": "已退 {amount}",
  "operator.jobDetail.events.cancel.refundPartial":
    "已退 {refunded} · 退款失败 {failed}",
  "operator.jobDetail.events.cancel.refundPartialProcessing":
    "处理中 {processing}",
  "operator.jobDetail.events.cancel.timeUnknown": "已取消（时间未记录）",
  // 过期事件（#3795，CAN-025/CAN-042）：没人抢的工单到点过期，到期规则
  // 整单退款（ADR 0022，支付手续费一起退，ADR 0033）。两行都由系统执行、
  // 没有操作人；开工后放弃导致的过期（ADR 0004）不加这两行。
  "operator.jobDetail.events.event.expired": "已过期",
  "operator.jobDetail.events.event.expiredRefund": "过期退款",
  // 脏数据兜底：退款分录缺失、过期时刻推导不出来（措辞同取消行）。
  "operator.jobDetail.events.expired.timeUnknown": "已过期（时间未记录）",
};

export default zhCN;
