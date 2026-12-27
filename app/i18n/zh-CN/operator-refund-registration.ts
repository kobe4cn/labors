// 简体中文文案，key 与 en/operator-refund-registration.ts 一一对应（#2094）。
import type enOperatorRefundRegistration from "../en/operator-refund-registration";

// 约定：网关外退款是财务在支付网关后台手工退的款（ADR 0006）。整单退款
// 在账本里记两条分录（工单价格一条、平台服务费一条，#2139），文案里要把
// 「按分录逐条退款」讲清楚，避免整单金额一次退掉；金额口径分普通分录
// （等于分录）和拆分登记的分录（逐笔取较小值，#2309）两种。
const zhCN: Record<keyof typeof enOperatorRefundRegistration, string> = {
  "operator.refundRegistration.metaTitle": "网关外退款登记 · Worko",
  "operator.refundRegistration.title": "网关外退款登记",
  "operator.refundRegistration.description":
    "本工单账本里还没登记完的退款分录，请按 Stripe 退款号逐笔登记；分录金额全部登记后从列表消失。",
  // #2309：两种口径——普通分录一次退在首次付款上、金额等于分录；拆分登记
  // 的分录（退款前已有生效的补付，#2096）按付款逐笔退、逐笔登记，每笔
  // = min(该笔付款当时可退额, 分录剩余金额)，与 core 的
  // expectedSplitPartAmount 同一口径。
  "operator.refundRegistration.hint":
    "整单退款在账本里最多记三条分录：工单价格一条、平台服务费一条，收过支付手续费的再加支付手续费一条，请在 Stripe 后台按分录分别退款。普通分录一次退在首次付款上，退款金额不能超过分录金额；比分录少时须先确认差额才能登记，差额不会再自动退。拆分登记的分录（显示已登记 / 剩余金额，退款前工单有过补付）按付款逐笔退、逐笔登记：每笔应等于登记时该笔付款还能退的金额与分录剩余金额中较小的那个，所以先登哪一笔会影响后一笔的应登金额。",
  "operator.refundRegistration.backToJob": "返回工单",
  "operator.refundRegistration.column.at": "记账时间",
  // #2196：来源列按分录来源显示本地化标签（工单价格 / 平台服务费）。
  "operator.refundRegistration.column.source": "来源",
  "operator.refundRegistration.column.amount": "金额",
  "operator.refundRegistration.column.actions": "操作",
  "operator.refundRegistration.action": "登记退款",
  "operator.refundRegistration.empty": "没有待登记的退款分录",
  // #2309：原路径分录有网关记录就离开列表，拆分登记的分录要登满才离开，
  // 「已登记完」两种口径都成立。
  "operator.refundRegistration.emptyDescription":
    "本工单的每条退款分录都已登记完。",
  "operator.refundRegistration.form.title": "登记网关外退款",
  "operator.refundRegistration.form.entryAmount": "分录金额",
  "operator.refundRegistration.registered": "已登记",
  "operator.refundRegistration.remaining": "剩余",
  "operator.refundRegistration.form.refundId": "Stripe 退款号",
  "operator.refundRegistration.form.refundIdHelp":
    "Stripe 后台里的退款号，以 re_ 开头。",
  "operator.refundRegistration.form.refundIdPlaceholder": "re_…",
  "operator.refundRegistration.form.reason": "原因",
  "operator.refundRegistration.form.submit": "登记退款",
  "operator.refundRegistration.form.saving": "登记中…",
  "operator.refundRegistration.form.reasonRequired": "必须填写原因。",
  "operator.refundRegistration.form.reasonInvalidCharacters":
    "原因包含不允许的字符。",
  "operator.refundRegistration.form.reasonTooLong": "原因太长了。",
  "operator.refundRegistration.confirm.title": "确认登记",
  "operator.refundRegistration.confirm.entry": "分录",
  "operator.refundRegistration.confirm.refundId": "退款号",
  "operator.refundRegistration.confirm.reason": "原因",
  "operator.refundRegistration.confirm.button": "确认登记",
  // #2334（#2274）：首次付款上部分退款的差额确认第二步。金额按行显示
  // （Money 组件），文案里不写死金额。
  "operator.refundRegistration.confirm.shortfallTitle": "确认部分退款",
  "operator.refundRegistration.confirm.refundAmount": "退款金额",
  "operator.refundRegistration.confirm.shortfall": "差额",
  "operator.refundRegistration.confirm.shortfallWarning":
    "差额不会再自动退。",
  "operator.refundRegistration.confirm.shortfallButton": "确认并登记",
  "operator.refundRegistration.success": "登记成功",
  // 错误文案按 core 的错误码取固定话术：不回显用户输入和网关原文。
  "operator.refundRegistration.error.unconfirmed": "请先确认登记再提交。",
  "operator.refundRegistration.error.invalidInput":
    "请求不合法。请刷新后重试。",
  "operator.refundRegistration.error.invalidRefundId":
    "退款号必须是 re_ 开头，后面是字母、数字或下划线。",
  "operator.refundRegistration.error.refundNotFound":
    "支付网关上查无这笔退款号。",
  "operator.refundRegistration.error.refundNotSucceeded":
    "这笔退款在支付网关上还未完成。",
  // #2309：退款能登在哪笔收款上按分录路径分——普通分录登在首次付款上，
  // 拆分登记的分录还可登在已生效的补付上。
  "operator.refundRegistration.error.paymentNotOfJob":
    "这笔退款不在本分录可登记的收款上：普通分录登在本工单的首次付款上，拆分登记的分录登在首次付款或已生效的补付上。",
  "operator.refundRegistration.error.amountMismatch":
    "退款金额不能超过所选分录的金额。",
  "operator.refundRegistration.error.amountMismatchSplit":
    "拆分登记的分录，每笔退款应等于登记时该笔付款还能退的金额与分录剩余金额中较小的那个，请按这个金额核对。",
  // #2309：拆分登记的分录登满才离开列表，登满的分录也会走到这里。
  "operator.refundRegistration.error.entryNotRegistrable":
    "这条分录已有网关记录、已登记完或已不存在。请刷新列表。",
  "operator.refundRegistration.error.duplicateRefundId":
    "这个退款号已经登记过。",
  "operator.refundRegistration.error.alreadyRecorded":
    "这条分录已有网关退款、差额或拆分记录。",
  "operator.refundRegistration.error.gatewayUnavailable":
    "支付网关暂不可用。请稍后重试。",
  // #2371：「失败的退款」区块与作废 action。列的是最新网关事件为
  // failed / canceled 的退款（listVoidableGatewayRefunds）；退款发出满
  // 24 小时（voidableAt）才能作废，作废后分录回到待登记、下一轮派发
  // 重新退款。
  "operator.refundRegistration.failed.title": "失败的退款",
  "operator.refundRegistration.failed.column.refundId": "退款号",
  "operator.refundRegistration.failed.column.status": "状态",
  "operator.refundRegistration.failed.status.failed": "失败",
  "operator.refundRegistration.failed.status.canceled": "已取消",
  "operator.refundRegistration.failed.action": "作废并重新派发",
  "operator.refundRegistration.failed.voiding": "作废中…",
  "operator.refundRegistration.failed.empty": "没有失败的退款",
  "operator.refundRegistration.failed.voidableFrom":
    "退款发出还不到 24 小时，{time} 后可作废。",
  "operator.refundRegistration.failed.success": "已作废，下一轮派发会重新退款。",
  "operator.refundRegistration.failed.confirm.title": "确认作废",
  "operator.refundRegistration.failed.confirm.status": "网关状态",
  "operator.refundRegistration.failed.confirm.button": "确认作废",
  // 错误文案按作废错误码取固定话术：不回显用户输入和网关原文。原因校验
  // 的三条复用登记的 form.reason*；hasShortfall 必须讲明这条分录作废后
  // 不会重新退款、要按 runbook 人工处理。
  "operator.refundRegistration.voidError.unconfirmed": "请先确认作废再提交。",
  "operator.refundRegistration.voidError.invalidInput":
    "请求不合法。请刷新后重试。",
  "operator.refundRegistration.voidError.refundNotVoidable":
    "这笔退款现在不能作废了。请刷新列表。",
  "operator.refundRegistration.voidError.hasShortfall":
    "这条分录有未退差额记录，作废后不会重新退款，请按 runbook 人工处理。",
  "operator.refundRegistration.voidError.noRefundEvent":
    "查不到这笔退款的网关事件。请刷新列表。",
  "operator.refundRegistration.voidError.refundNotFailed":
    "这笔退款已不是失败或已取消状态。请刷新列表。",
  "operator.refundRegistration.voidError.tooEarly":
    "退款发出还不到 24 小时，满 24 小时后才能作废。",
  "operator.refundRegistration.voidError.alreadyVoided": "这笔退款已经作废过了。",
  // 「线下转账登记」区块与行内登记表单（#3057）：Guarantee 赔付的原路
  // 退款失败后，财务登记已通过银行线下转账退款。错误文案不回显用户输入
  //（参考号、备注不进错误文案）。
  "operator.refundRegistration.offlineTransfer.title": "线下转账登记",
  "operator.refundRegistration.offlineTransfer.success":
    "已登记线下转账，该笔赔付视为已退。",
  "operator.refundRegistration.offlineTransfer.empty": "没有线下转账登记",
  "operator.refundRegistration.offlineTransfer.action": "登记已线下转账",
  "operator.refundRegistration.offlineTransfer.transferDate": "转账日期",
  "operator.refundRegistration.offlineTransfer.bankReference": "银行流水号",
  "operator.refundRegistration.offlineTransfer.note": "备注",
  "operator.refundRegistration.offlineTransfer.noteHelp": "选填",
  "operator.refundRegistration.offlineTransfer.column.amount": "金额",
  "operator.refundRegistration.offlineTransfer.column.transferDate": "转账日期",
  "operator.refundRegistration.offlineTransfer.column.bankReference":
    "银行流水号",
  "operator.refundRegistration.offlineTransfer.column.note": "备注",
  "operator.refundRegistration.offlineTransfer.column.operator": "登记人",
  "operator.refundRegistration.offlineTransfer.column.at": "登记时间",
  // 错误文案按线下转账错误码取固定话术，invalidInput 按字段分文案。
  "operator.refundRegistration.offlineTransfer.error.transferDate":
    "转账日期必须是存在的日期，且不能晚于今天。",
  "operator.refundRegistration.offlineTransfer.error.bankReference":
    "请填写银行流水号。",
  "operator.refundRegistration.offlineTransfer.error.note":
    "备注包含不允许的字符或太长了。",
  "operator.refundRegistration.offlineTransfer.error.invalidInput":
    "请求不合法。请刷新后重试。",
  "operator.refundRegistration.offlineTransfer.error.notGuarantee":
    "这条分录不是本 Job 的 Guarantee 赔付分录。请刷新列表。",
  "operator.refundRegistration.offlineTransfer.error.notFailed":
    "这条分录没有可登记的失败退款。请刷新列表。",
  "operator.refundRegistration.offlineTransfer.error.pending":
    "这条分录还有退款没出结果，等它完成后再登记线下转账。",
  "operator.refundRegistration.offlineTransfer.error.alreadyRecorded":
    "这条分录已经登记过线下转账。",
};

export default zhCN;
