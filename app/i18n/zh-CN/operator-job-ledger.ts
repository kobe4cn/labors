// 简体中文字典，运营后台工单资金流水页的键（operator.jobLedger.*，
// #2822），与 en/operator-job-ledger.ts 的键集合一致（Record<keyof typeof
// enOperatorJobLedger, string> 强制齐全）。Job 译「工单」、Variation /
// Dispute / Recovery / Guarantee / Call-out Fee 按术语表保留英文；
// 打款批次与批次行状态沿用打款页文案（批次 / 待转账 / 已转账 / 失败）。
import enOperatorJobLedger from "../en/operator-job-ledger";

const zhCN: Record<keyof typeof enOperatorJobLedger, string> = {
  "operator.jobLedger.metaTitle": "工单资金流水 · Worko",
  "operator.jobLedger.title": "资金流水",
  "operator.jobLedger.description": "该工单的全部资金分录，按时间正序排列（只读）。",
  "operator.jobLedger.backToJob": "返回工单详情",
  "operator.jobLedger.column.time": "时间",
  "operator.jobLedger.column.type": "类型",
  "operator.jobLedger.column.amount": "金额",
  "operator.jobLedger.column.direction": "资金方向",
  "operator.jobLedger.column.status": "状态",
  // 分录类型（按 memo 映射，见 app/operator/job-ledger.ts）。
  "operator.jobLedger.type.securedAmount": "收款",
  "operator.jobLedger.type.serviceFee": "平台服务费",
  "operator.jobLedger.type.variation": "Variation",
  "operator.jobLedger.type.variationServiceFee": "Variation 平台服务费",
  "operator.jobLedger.type.variationPaymentFee": "Variation 支付手续费",
  "operator.jobLedger.type.paymentFee": "支付手续费",
  "operator.jobLedger.type.refund": "退款",
  // 开始前放弃退已付 Variation 的三条退款（#3048）有独立类型键，不再
  // 显示成通用的「退款」（#3660）；文案对齐运营 Job 详情的放弃事件。
  "operator.jobLedger.type.variationRefund": "Variation 退款",
  "operator.jobLedger.type.variationServiceFeeRefund":
    "Variation 平台服务费退款",
  "operator.jobLedger.type.variationPaymentFeeRefund":
    "Variation 支付手续费退款",
  "operator.jobLedger.type.callOutFee": "Call-out Fee",
  "operator.jobLedger.type.acceptance": "验收付工人",
  "operator.jobLedger.type.dispute": "Dispute 裁决",
  "operator.jobLedger.type.topUp": "补付",
  "operator.jobLedger.type.warrantyRepairFee": "质保维修费",
  "operator.jobLedger.type.warrantyGuarantee": "Guarantee 赔付",
  "operator.jobLedger.type.warrantyRecovery": "Recovery 追回",
  "operator.jobLedger.type.other": "其他",
  // 未知 memo 原样跟在「其他」后面（{memo} = memo 原文）。
  "operator.jobLedger.type.otherWithMemo": "其他（{memo}）",
  // 退款行统一显示「退款」，备注区分退的是哪一项（#3427）；{item} 是
  // 下面 operator.jobLedger.refundOf.* 之一，按退款分录的来源账户取。
  "operator.jobLedger.type.refundOf": "退款 · {item}",
  "operator.jobLedger.refundOf.jobPrice": "工单价格",
  "operator.jobLedger.refundOf.serviceFee": "平台服务费",
  "operator.jobLedger.refundOf.paymentFee": "支付手续费",
  // 价格补付行（#3499）：价格补付到账时写下的三笔收款分录 memo 与首付
  // 完全相同，类型列标成「补付」区分；{item} 是下面
  // operator.jobLedger.topUpOf.* 之一，按行的类型键取。
  "operator.jobLedger.topUpOf": "补付 · {item}",
  "operator.jobLedger.topUpOf.jobPrice": "工单价格",
  "operator.jobLedger.topUpOf.serviceFee": "平台服务费",
  "operator.jobLedger.topUpOf.paymentFee": "支付手续费",
  // 账户种类（只显示种类不显示 id，#2822 验收标准 2）。
  "operator.jobLedger.account.external": "外部（网关）",
  "operator.jobLedger.account.requester": "发单方",
  // Organization 名下的 Job（ADR 0007）Direction 的 Requester 一侧标明
  // 企业付款方（LEDG-013，#3799）；{name} = 企业名原文（用户内容，
  // 不翻译）。「企业」是现有译名（operator.jobDetail.field.organization）。
  "operator.jobLedger.account.organization": "企业（{name}）",
  "operator.jobLedger.account.secured": "托管",
  "operator.jobLedger.account.fee": "平台服务费",
  "operator.jobLedger.account.paymentFee": "支付手续费",
  "operator.jobLedger.account.payable": "应付工人",
  "operator.jobLedger.account.paidout": "已打款",
  "operator.jobLedger.account.payoutPending": "打款中",
  "operator.jobLedger.account.recovery": "Recovery",
  "operator.jobLedger.account.guarantee": "Guarantee",
  "operator.jobLedger.account.writeoff": "核销",
  "operator.jobLedger.account.other": "其他",
  // 退款分录附的网关退款状态。
  "operator.jobLedger.refund.refunded": "已退",
  "operator.jobLedger.refund.awaitingDispatch": "待派发",
  // 已派发到网关、等 Stripe 确认（REF-050）：pending / requires_action
  // 的钱已发出，不再是「待派发」（还没发过）。
  "operator.jobLedger.refund.dispatched": "已派发，等待 Stripe",
  "operator.jobLedger.refund.shortfall": "差额",
  "operator.jobLedger.refund.external": "网关外登记",
  // 线下转账登记（#3058）：失败金额经财务登记的线下银行转账退回。
  "operator.jobLedger.refund.offlineTransfer": "已线下转账退回",
  // 同上，状态格带登记金额。
  "operator.jobLedger.refund.offlineTransferDetail": "已线下转账退回 {offline}",
  "operator.jobLedger.refund.failed": "退款失败",
  "operator.jobLedger.refund.partialFailed": "已退 {refunded} · 退款失败 {failed}",
  // 拆分路径网关退了部分、失败部分登记线下转账（#3058）；{offline} =
  // 登记金额（= 登记时的失败合计）。
  "operator.jobLedger.refund.partialOfflineTransfer":
    "已退 {refunded} · 线下转账退回 {offline}",
  "operator.jobLedger.refund.partialFailedWithProcessing":
    "已退 {refunded} · 退款失败 {failed} · 待派发 {processing}",
  // 失败退款的处理中余额已派发到网关（REF-050）：已派发金额单独成段；
  // 没派发的余额仍是待派发（{processing} = 未派发余额）。
  "operator.jobLedger.refund.partialFailedWithDispatch":
    "已退 {refunded} · 退款失败 {failed} · 已派发，等待 Stripe {dispatched}",
  "operator.jobLedger.refund.partialFailedWithDispatchMixed":
    "已退 {refunded} · 退款失败 {failed} · 已派发，等待 Stripe {dispatched} · 待派发 {processing}",
  "operator.jobLedger.refund.partial": "已退 {refunded} · 待派发 {processing}",
  // 带已派发金额的部分退款（REF-050）：已派发态指处理中余额全部已发出；
  // 混合行（部分已派发、部分未派发）仍是待派发，已派发金额单列
  // （{processing} = 未派发余额）。
  "operator.jobLedger.refund.partialDispatched":
    "已退 {refunded} · 已派发，等待 Stripe {dispatched}",
  "operator.jobLedger.refund.partialMixedDispatch":
    "已退 {refunded} · 已派发，等待 Stripe {dispatched} · 待派发 {processing}",
  "operator.jobLedger.refund.dispatchMixed":
    "已派发，等待 Stripe {dispatched} · 待派发 {processing}",
  "operator.jobLedger.refund.shortfallDetail":
    "已退 {refunded} · 差额 {notAutoRefunded}",
  // 差额已被网关外退回事件全额抵扣（LEDG-022）：不再显示「差额」。
  "operator.jobLedger.refund.refundedOutsideGateway": "已在网关外退回",
  // 差额只被部分抵扣：三段——网关已退 · 网关外退回 · 剩余差额。
  "operator.jobLedger.refund.shortfallOffsetDetail":
    "已退 {refunded} · 已在网关外退回 {external} · 差额 {notAutoRefunded}",
  // 付工人分录附的 Payout 信息；{status} 复用
  // operator.payouts.lineStatus.* 的文案。
  "operator.jobLedger.payout.batch": "批次 #{seq} · {status}",
  "operator.jobLedger.payout.awaitingBatch": "待打款",
  // 底部合计。
  "operator.jobLedger.totals.title": "合计",
  // 合计是净额口径（#3660 已拍板）：已扣退款、冲回，与账户余额一致，
  // 不是毛流入。
  "operator.jobLedger.totals.net": "净额",
  "operator.jobLedger.totals.collected": "收款合计",
  "operator.jobLedger.totals.refunded": "退款合计",
  // 失败 / 取消的网关退款金额，已从上面的退款合计里扣除（LEDG-005）；
  // 为 0 时不显示。
  "operator.jobLedger.totals.refundFailed": "退款失败合计",
  // 未自动退回的差额（终态）与还没派发到网关的退款，都已从上面的退款
  // 合计里排除、单列展示（#3427）；为 0 时不显示。
  "operator.jobLedger.totals.refundShortfall": "未自动退回",
  // 差额里已在网关外退回的部分（#3716）：已从上面的未自动退回行里扣掉、
  // 单列展示；为 0 时不显示。
  "operator.jobLedger.totals.refundedOutsidePlatform": "网关外已退",
  "operator.jobLedger.totals.refundProcessing": "待派发",
  // 已派发到网关、等 Stripe 确认（REF-050）——上面待派发行里已派发的
  // 那部分，单列展示；为 0 时不显示。
  "operator.jobLedger.totals.refundDispatched": "已派发等待 Stripe",
  "operator.jobLedger.totals.paidToWorker": "付工人合计",
  // 净额（#3427）：fee / paymentFee 账户的进账减去退回发单方的部分，
  // 全额退回后净额为 0、不显示该行。
  "operator.jobLedger.totals.serviceFee": "平台服务费合计",
  "operator.jobLedger.totals.paymentFee": "支付手续费合计",
  "operator.jobLedger.empty": "该工单还没有资金分录。",
  "operator.jobLedger.emptyDescription": "开始收款后会在这里看到资金动向。",
};

export default zhCN;
