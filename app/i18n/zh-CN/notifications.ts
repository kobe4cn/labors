// 简体中文字典，通知列表页（#654，站内通知 4b）的键（notifications.*），
// 与 en/notifications.ts 的键集合一致（Record<keyof typeof enNotifications,
// string> 强制齐全）。术语照统一译名：Job → 工单、Grab → 抢单。
// 带 jobId 的事件插 Job 标题，标题用「」括住、标题两侧不加空格
//（#1184：引号写在模板里，取不到标题由服务端回落插编号时同样带引号），
// chatMessage 带标题的文案见 chatMessageWithTitle（#1785），旧行（没有
// jobId）与取不到标题时回落 chatMessage、只插 Assignment 编号（编号本身
// 可区分）；验收 / 完工凭证 / 聊天消息沿用 common.status / chat 的译法。
// notifications.bell.labelWithCount（#836）是 Worker 顶栏铃铛的 aria-label
//（括号用全角）；没有未读时复用 common.ui.notifications，不另写一份。
import enNotifications from "../en/notifications";

const zhCN: Record<keyof typeof enNotifications, string> = {
  "notifications.event.jobGrabbed": "你的工单「{title}」已被抢单。",
  "notifications.event.newJobAvailable": "新工单「{title}」可以抢单。",
  // #3314（NOTI-006）：新单类通知带城区（{suburb}，Worker 浏览开放 Job
  // 时可见的字段，ADR 0019）；查不到城区（未填地址、Job 已删除、查询
  // 失败）时回落上面不带城区的文案。
  "notifications.event.newJobAvailableWithSuburb":
    "{suburb} 的新工单「{title}」可以抢单。",
  "notifications.event.evidenceSubmitted": "工单「{title}」已提交完工凭证。",
  // 打回（#1117）：Rework 译「返工」，Dispute 保留英文、Operator 译
  // 「运营」（#990、#1115 译名表）。
  "notifications.event.evidenceRejected":
    "工单「{title}」的完工凭证已打回，请返工后再提交。",
  "notifications.event.evidenceRejectedDisputed":
    "工单「{title}」的完工凭证已打回并转为 Dispute，由运营裁决。",
  // #3314（NOTI-029）：带下一步提示（与详情页「publish a new job to
  // continue」同口径）；金额不进通知（#27 红线）。
  "notifications.event.jobPaymentFailed":
    "工单「{title}」支付失败，该工单不能继续，请重新发单。",
  "notifications.event.jobPaymentSucceeded": "工单「{title}」支付已成功。",
  // 退款已原路退回（#2885，#2826 拆 1/3）：不带金额，金额与状态在
  // 工单详情页看（#27 红线）。发出事件的退款派发规则由 #2826 的下一片
  // 接上，本票只做文案与跳转。网关退款记录含 Stripe pending，到卡上
  // 要几分钟到几个工作日，文案不说已到账，与详情页「退款处理中」说明同口径。
  "notifications.event.jobRefunded":
    "工单「{title}」的退款已原路退回，通常几分钟到几个工作日到账。",
  // No-show 自动取消（#2897，#2828 拆 1/3）：不带扣分与取消原因，状态与
  // 退款进度在工单详情页看（#27 红线）。发出事件的 No-show 自动取消规则
  // 由 #2828 的下一片接上，本票只做文案与跳转。Worker 照译名表写「工人」。
  // #3312（CAN-020）：自动取消和退款是两条通知（Job 上没有取消原因字段，
  // 退款派发规则分不清自动取消），末句明说退款到账后会再通知，两条有
  // 明确关联。
  "notifications.event.jobNoShowAutoCancelled":
    "工人未到场，工单「{title}」已自动取消，全额退款到账后会再通知你。",
  // 无人抢单过期（#3313）：发给发单方，只插工单标题，金额不进文案
  //（#27 红线）。过期时不另发普通 jobRefunded；网关退款到账时那条
  // jobRefunded 照旧另发（说「退款已到账」，与本条不重复）。末句给
  //「重新发单」入口（通知页跳发布页按这张单预填）。Service Fee 照
  // common.term.serviceFee 写「平台服务费」。
  "notifications.event.jobExpiredUnclaimed":
    "工单「{title}」到开始时间仍无人抢单，已自动过期，款项（含平台服务费）已发起原路退回。点开可按这张单重新发单。",
  // 过期前 24 小时的加价提醒（#3757，JOB-050）：发给发单方，与短信同一
  // 场景的站内渠道；只插工单标题，金额不进文案（#27 红线）。Job 照
  // 译名表写「工单」。
  "notifications.event.jobExpiringSoon":
    "工单「{title}」将在 24 小时内过期，还没有人抢单，可以加价吸引工人。",
  // Guarantee 线下转账已退款（#3195，#3056 拆 2/6 之二）：发给发单方，
  // 不带金额与银行流水号，金额与状态在工单详情页看（#27 红线）。Job
  // 照译名表写「工单」，Guarantee 保留英文。发出事件的登记命令由
  // #3196 接上，本票只做文案与跳转。
  "notifications.event.jobRefundedOffline":
    "工单「{title}」的 Guarantee 赔付已通过线下转账退回。",
  // 发单方取消已被抢的单（#3026，R5-05）：发给本单工人。金额不进通知
  //（#27 红线）；有 Call-out Fee 时另说一句已计入收入，具体金额在
  // Assignment 详情页看（#3027，「已计入收入」与那页同口径）。
  "notifications.event.jobCancelledByRequester": "工单「{title}」已被发单方取消。",
  "notifications.event.jobCancelledByRequesterWithCallOut":
    "工单「{title}」已被发单方取消，Call-out Fee 已计入收入。",
  // 离线扣卡需要验证（#1449，#1339 的决定）：单没发出去，管理员到付款
  // 方式页（页面标题「付款方式」）重新绑定后由 Member 重新发布。
  "notifications.event.paymentVerificationRequired":
    "工单「{title}」付款需要验证，未能发布。请到「付款方式」重新绑定，完成后重新发布工单。",
  "notifications.event.jobAccepted": "工单「{title}」已验收。",
  "notifications.event.chatMessage": "工单 {id} 有新的聊天消息。",
  // #1785：chatMessage 自 #1809 起带 jobId，查到标题时用这条文案；旧的
  // chatMessage 键留给没有 jobId 的旧行与取不到标题时的回落。
  "notifications.event.chatMessageWithTitle": "工单「{title}」有新的聊天消息。",
  // 站内通知基建（#1778，#1534 拆 1/9）：六类新事件。术语照译名表：
  // Variation / Dispute / Credential 保留英文（不用「争议」），Operator
  // 译「运营」。Credential 文案不带类型名、执照号和照片；已通过 / 被驳回
  // 沿用 worker.credentials 的说法。
  "notifications.event.variationProposed": "工单「{title}」有一项新的 Variation，请查看。",
  "notifications.event.variationRespondedApproved": "工单「{title}」的 Variation 已批准。",
  "notifications.event.variationRespondedRejected": "工单「{title}」的 Variation 已拒绝。",
  // Variation 到期未付款（VAR-009，#3688 拆 1）：已批准但未付款的
  // Variation 到期自动关闭后发给双方。金额一概不出现（#27 的红线，
  // ADR 0004）；到期发送由 #3762 接上，本票只加文案。
  "notifications.event.variationExpiredUnpaidRequester": "工单「{title}」的 Variation 因未付款已过期。",
  "notifications.event.variationExpiredUnpaidWorker": "工单「{title}」的 Variation 因未付款已过期，这部分追加工作不会付款，请勿继续。",
  "notifications.event.disputeOpened": "工单「{title}」已开 Dispute，由运营裁决。",
  "notifications.event.disputeResolved": "工单「{title}」的 Dispute 已裁决完毕。",
  "notifications.event.credentialReviewedVerified": "你的 Credential 已通过核验。",
  "notifications.event.credentialReviewedRejected": "你的 Credential 已被驳回，请更新后重新提交。",
  // #3034 1/2：被驳回的通知插运营填写的驳回理由（{reason}、{reasonEnd}
  // 由服务端 split/join 替换；{reasonEnd} 是理由末尾的句号——理由自带
  // 句末标点时为空串，不改原文标点，#3648 拆 4）；查不到理由时回落上
  // 一条不带理由的文案。
  "notifications.event.credentialReviewedRejectedWithReason":
    "你的 Credential 已被驳回，理由：{reason}{reasonEnd}请更新后重新提交。",
  "notifications.event.assignmentAbandoned": "工人已放弃承接的工单「{title}」，工单重新开放抢单。",
  // 退款去向一句按 #3348 补充：不写金额（#27），Job 价格退、平台服务费不退（ADR 0004）。
  "notifications.event.assignmentAbandonedExpired":
    "工人在时间窗口开始后放弃了工单「{title}」，工单已过期，不会重新开放抢单。工单价格将原路退回，平台服务费不退。",
  // No-show 的两条通知（#2611）。No-show、Reliability 照 GLOSSARY 保留英文，
  // Worker 照译名表写「工人」；{points} 由渲染时替换。
  "notifications.event.assignmentNoShowWorker": "你在工单「{title}」上被判定 No-show，Reliability 扣 {points} 分。",
  "notifications.event.assignmentNoShow": "工单「{title}」的工人未按时到场，请到工单详情处理。",
  // No-show 申诉裁定的三条文案（#2732）。No-show、Reliability 照 GLOSSARY
  // 保留英文，Worker 照译名表写「工人」；裁定理由不进通知（#27 的红线，
  // 在 Dispute 详情页看），不复用 disputeResolved 的文案。句首照票面原句，
  // 工单标题放句末括号里，方便区分多条通知。
  "notifications.event.noShowAppealResolved.overturned": "你的 No-show 申诉成立，扣掉的 Reliability 已恢复（工单「{title}」）。",
  "notifications.event.noShowAppealResolved.upheld": "你的 No-show 申诉未成立，No-show 维持（工单「{title}」）。",
  "notifications.event.noShowOverturnedRequester": "该工人的 No-show 已撤销，退款不受影响（工单「{title}」）。",
  // #3312（CAN-031）：申诉维持时发给发单方的结果通知，写法与上一条
  // 对齐（工单标题放句末括号里）。
  "notifications.event.noShowUpheldRequester": "该工人的 No-show 申诉未成立，No-show 维持（工单「{title}」）。",
  // 自动抢单的两个事件（#1951，#1114 拆 3/9）。术语照译名表：Auto-Grab
  // Rule、Reliability 保留英文，Grab → 抢单。autoGrabbed 插 Job 标题；
  // autoGrabPaused 不带业务数据、不写具体的 Reliability 分数（最后一句
  // 与设置页「已暂停」的说法一致：回到门槛后自动恢复生效）。
  "notifications.event.autoGrabbed": "你的 Auto-Grab Rule 已为你抢到工单「{title}」。",
  // #3314（NOTI-006）：同上，带城区；查不到城区时回落上面不带城区的文案。
  "notifications.event.autoGrabbedWithSuburb":
    "你的 Auto-Grab Rule 已为你抢到 {suburb} 的工单「{title}」。",
  "notifications.event.autoGrabPaused":
    "你的 Auto-Grab Rule 已暂停：Reliability 低于门槛。Reliability 回到门槛后会自动恢复生效。",
  // Ban 的两个事件（#2011，#1504 拆 4/5）。Grab → 抢单（译名表）。不带
  // 理由、到期日等业务数据（#27 的红线，那两样在「我的」页的暂停提示
  // 区块显示）；解除后提示区块消失，文案要能单独看懂。
  "notifications.event.workerBanned": "平台已暂停你抢新单，点开查看理由和到期时间。",
  // #3314：Ban 通知带到期日与理由（渲染时读取，不进事件——#27 的红线；
  // {date} 服务端按语言格式化）。理由原样保留，句末标点由 {reasonEnd}
  // 按需补（#3648 拆 4）。#3396：按这条通知对应的那次 Ban 取（已解除、
  // 已到期那次的通知照样显示当时的理由与到期日）；对不上 Ban 记录或查
  // 询失败时回落上面不带理由的原文案。
  "notifications.event.workerBannedWithReason":
    "平台已暂停你抢新单，到 {date}（含当天）为止。理由：{reason}{reasonEnd}到期后会自动恢复，详情见「我的」页。",
  "notifications.event.workerBannedIndefiniteWithReason":
    "平台已暂停你抢新单，直到平台解除。理由：{reason}{reasonEnd}",
  "notifications.event.workerUnbanned": "平台已解除暂停，你可以重新抢单。",
  // 工作权利到期（#2752，ADR 0023）。术语照 GLOSSARY：Work Rights
  // Verification → 工作权利核验，不写「工签认证」；{date} 是签证到期日
  // （新西兰当地日），服务端按语言格式化；不带签证号码、证件信息
  // （#27 的红线）。
  "notifications.event.workRightsExpired":
    "你的工作权利已于 {date} 到期，请重新提交签证信息后再抢单。",
  // 收入已转账（#2829 1/2，ADR 0015）：不带批次行 id、金额、银行账号、
  // 流水号（#27 的红线），收入页已有这些信息。术语照 GLOSSARY Payout，
  // 译法照收入页状态「已转账」，不写「提现」「结算」。到账时间：通常
  // 1～2 天，用「天」不写「工作日」（2026-12-29 用户确认，#2948）。
  "notifications.event.payoutTransferred":
    "你的一笔收入已转账到银行账户，通常 1～2 天到账。",
  // 打款失败（#2919，#2831 拆 1/2，ADR 0015）：金额插进句中（例外，
  // 票面明确要求）；批次行 id、银行账号、户名、失败原因一概不出现。
  // 「收款设置」指「我的」页的银行账户区块，术语照 GLOSSARY。
  "notifications.event.payoutFailed":
    "你有一笔 {amount} 的打款未成功，请到收款设置检查银行账户信息，核对后平台会重新打款。",
  // Warranty Claim 流程的四个事件（#2850，#2823 拆 1/3）。术语照
  // GLOSSARY：返修专指 Warranty Claim，与质保区块、运营后台一致译
  // 「返修申请」；Worker 照译名表写「工人」。文案只插 Job 标题，
  // Claim 描述原文、姓名、金额一概不出现（#27 的红线）；responded 按
  // accepted 分两条（拒绝的那条让发单方知道 Claim 已转运营处理）。
  "notifications.event.warrantyClaimRaised": "工单「{title}」有一张返修申请待你处理。",
  "notifications.event.warrantyClaimAccepted": "工人已接受工单「{title}」的返修申请。",
  "notifications.event.warrantyClaimRefused": "工人已拒绝工单「{title}」的返修申请，将由运营处理。",
  "notifications.event.warrantyRepairSubmitted": "工单「{title}」的返修已提交，请确认。",
  // 另派返修（WAR-046，#3663）：发给发单方，说明平台已安排其他工人
  // 返修。不能复用下面 Recovery 的 Guarantee 赔付文案；金额、退款
  // 一概不出现（#27 的红线）。
  "notifications.event.warrantyRepairReassigned": "平台已为工单「{title}」安排其他工人返修。",
  "notifications.event.warrantyClaimClosed": "工单「{title}」的返修已确认完成，返修申请已关闭。",
  // Recovery 已记录（WAR-038，#3328）：发给被记 Recovery 的原 Worker。
  // 金额不出现（#27 的红线），赔付与 Recovery 的明细在 Assignment 详情页看。
  "notifications.event.warrantyRecoveryRecorded": "工单「{title}」的质保赔付已由平台先行支付，并为你记了一笔 Recovery，之后会从你的打款中扣回。",
  // 72 小时自动验收（R5-02）：发给发单方一侧。术语照译名表 Job → 工单。
  // 带质保期的插质保到期日（{date}，新西兰当地日，服务端按语言格式化，
  // 写法同 workRightsExpired）；没有质保期的换不带日期的文案。金额、
  // 验收方式不出现（#27 的红线），状态在 Job 详情页看。
  "notifications.event.jobAutoAcceptedRequester": "工单「{title}」已自动验收，质保至 {date}。",
  "notifications.event.jobAutoAcceptedRequesterNoWarranty": "工单「{title}」已自动验收，本单没有质保期。",
  "notifications.unread": "未读：{count}",
  "notifications.bell.labelWithCount": "通知（{count} 条未读）",
  "notifications.empty.title": "暂无通知",
  "notifications.empty.description": "工单进展和聊天消息会显示在这里。",
  "notifications.ui.older": "更早的通知",
};

export default zhCN;
