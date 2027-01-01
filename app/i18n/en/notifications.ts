// 英文字典，通知列表页（#654，站内通知 4b）：/requester/notifications 与
// /worker/notifications 共用。带 jobId 的事件文案插 Job 标题，标题用双引号
// 括住（#1184：引号写在模板里，取不到标题由服务端回落插编号时同样带引号），
// chatMessage 带标题的文案见 chatMessageWithTitle（#1785），旧行（没有
// jobId）与取不到标题时回落 chatMessage（插 Assignment 编号）；不含电话、
// 地址、聊天正文（#27 的红线）。
// notifications.bell.labelWithCount（#836）是 Worker 顶栏铃铛的 aria-label；
// 没有未读时复用 common.ui.notifications，不另写一份。
const en = {
  "notifications.event.jobGrabbed": 'Your job "{title}" has been grabbed.',
  "notifications.event.newJobAvailable":
    'New job "{title}" is available to grab.',
  // #3314（NOTI-006）：新单类通知带城区（{suburb}，Worker 浏览开放 Job
  // 时可见的字段，ADR 0019）；查不到城区（未填地址、Job 已删除、查询
  // 失败）时回落上面不带城区的文案。
  "notifications.event.newJobAvailableWithSuburb":
    'New job "{title}" in {suburb} is available to grab.',
  "notifications.event.evidenceSubmitted":
    'Completion evidence has been submitted for job "{title}".',
  "notifications.event.evidenceRejected":
    'Completion evidence for job "{title}" was rejected. Please rework the job.',
  "notifications.event.evidenceRejectedDisputed":
    'Completion evidence for job "{title}" was rejected and opened as a Dispute; an Operator will decide.',
  // #3314（NOTI-029）：带下一步提示（与详情页「publish a new job to
  // continue」同口径）；金额不进通知（#27 红线）。
  "notifications.event.jobPaymentFailed":
    'Payment for job "{title}" failed. This job can\'t continue — publish a new job to try again.',
  "notifications.event.jobPaymentSucceeded":
    'Payment for job "{title}" succeeded.',
  // 退款已原路退回（#2885，#2826 拆 1/3）：不带金额，金额与状态在
  // Job 详情页看（#27 红线）。发出事件的退款派发规则由 #2826 的下一片
  // 接上，本票只做文案与跳转。
  "notifications.event.jobRefunded":
    'Refund for job "{title}" has been issued to your original payment method and usually arrives within a few minutes to a few business days.',
  // No-show 自动取消（#2897，#2828 拆 1/3）：不带扣分与取消原因，状态与
  // 退款进度在 Job 详情页看（#27 红线）。发出事件的 No-show 自动取消规则
  // 由 #2828 的下一片接上，本票只做文案与跳转。Worker 照译名表写 worker。
  // #3312（CAN-020）：自动取消和退款是两条通知（Job 上没有取消原因字段，
  // 退款派发规则分不清自动取消），末句明说退款到账后会再通知，两条有
  // 明确关联。
  "notifications.event.jobNoShowAutoCancelled":
    'The worker didn\'t show up, so job "{title}" has been cancelled automatically. We\'ll notify you again once the full refund has been sent.',
  // 无人抢单过期（#3313）：发给 Requester，只插 Job 标题，金额不进
  // 文案（#27 红线）。过期时不另发普通 jobRefunded；网关退款到账时
  // 那条 jobRefunded 照旧另发（说「退款已到账」，与本条不重复）。末句
  // 给「重新发单」入口（通知页跳发布页按这张单预填）。
  "notifications.event.jobExpiredUnclaimed":
    'No worker grabbed job "{title}" before it started, so it has expired and a full refund (including the Service Fee) has been started. Open to publish it again.',
  // 过期前 24 小时的加价提醒（#3757，JOB-050）：发给 Requester，与短信
  // 同一场景的站内渠道；只插 Job 标题，金额不进文案（#27 红线），加价
  // 入口在 Job 详情页。短信不带标题（隐私红线），站内带标题方便定位。
  "notifications.event.jobExpiringSoon":
    'No worker has grabbed job "{title}" yet. It expires within 24 hours; you can raise the price to attract workers.',
  // Guarantee 线下转账已退款（#3195，#3056 拆 2/6 之二）：发给
  // Requester，不带金额与银行流水号，金额与状态在 Job 详情页看（#27
  // 红线）。发出事件的登记命令由 #3196 接上，本票只做文案与跳转。
  "notifications.event.jobRefundedOffline":
    'The Guarantee payout for job "{title}" has been refunded to you by offline bank transfer.',
  // 发单方取消已被抢的单（#3026，R5-05）：发给本单 Worker。金额不进
  // 通知（#27 红线）；有 Call-out Fee 时另说一句已计入收入，具体金额在
  // Assignment 详情页看（#3027，与那页「credited to your earnings」同口径）。
  "notifications.event.jobCancelledByRequester":
    'Job "{title}" has been cancelled by the requester.',
  "notifications.event.jobCancelledByRequesterWithCallOut":
    'Job "{title}" has been cancelled by the requester. Your Call-out Fee has been credited to your earnings.',
  // 离线扣卡需要验证（#1449，#1339 的决定）：单没发出去，管理员到付款
  // 方式页（页面标题 "Payment method"）重新绑卡后由 Member 重新发布。
  "notifications.event.paymentVerificationRequired":
    'Payment for job "{title}" needs verification and the job was not published. Re-add your card under Payment method, then republish the job.',
  "notifications.event.jobAccepted": 'Job "{title}" has been accepted.',
  "notifications.event.chatMessage":
    "New chat message on assignment {id}.",
  // #1785：chatMessage 自 #1809 起带 jobId，查到标题时用这条文案；旧的
  // chatMessage 键留给没有 jobId 的旧行与取不到标题时的回落。
  "notifications.event.chatMessageWithTitle":
    'New chat message on job "{title}".',
  // 站内通知基建（#1778，#1534 拆 1/9）：六类新事件。Variation /
  // Dispute / Credential 按译名表保留英文；Credential 文案不带类型名、
  // 执照号和照片，所有文案不带电话、地址、聊天正文和金额（#27 红线）。
  "notifications.event.variationProposed":
    'A Variation has been proposed for job "{title}". Please review it.',
  "notifications.event.variationRespondedApproved":
    'The Variation for job "{title}" was approved.',
  "notifications.event.variationRespondedRejected":
    'The Variation for job "{title}" was rejected.',
  // Variation 到期未付款（VAR-009，#3688 拆 1）：已批准但未付款的
  // Variation 到期自动关闭后发给双方。金额一概不出现（#27 的红线，
  // ADR 0004）；到期发送由 #3762 接上，本票只加文案。
  "notifications.event.variationExpiredUnpaidRequester":
    'The Variation for job "{title}" has expired without payment.',
  "notifications.event.variationExpiredUnpaidWorker":
    'The Variation for job "{title}" has expired without payment; do not continue this additional work.',
  "notifications.event.disputeOpened":
    'A Dispute has been opened for job "{title}"; an Operator will decide.',
  "notifications.event.disputeResolved":
    'The Dispute for job "{title}" has been resolved.',
  "notifications.event.credentialReviewedVerified":
    "Your Credential has been verified.",
  "notifications.event.credentialReviewedRejected":
    "Your Credential was rejected. Please update it and submit it again.",
  // #3034 1/2：被驳回的通知插运营填写的驳回理由（{reason}、{reasonEnd}
  // 由服务端 split/join 替换；{reasonEnd} 是理由末尾的句号——理由自带
  // 句末标点时为空串，不改原文标点，#3648 拆 4。理由渲染时批量读取，
  // 不进事件——#27 的红线）。查不到理由时回落上一条不带理由的文案
  //（notifications-page.server.ts）。
  "notifications.event.credentialReviewedRejectedWithReason":
    "Your Credential was rejected: {reason}{reasonEnd} Please update it and resubmit.",
  "notifications.event.assignmentAbandoned":
    'The assignment for job "{title}" was abandoned and the job is open to grab again.',
  // Refund sentence added per #3348: no amounts (#27); Job price refunded, Service Fee not (ADR 0004).
  "notifications.event.assignmentAbandonedExpired":
    'The Worker abandoned job "{title}" after the Time Window started. The job has expired and will not reopen for grabbing. The Job price will be refunded to your original payment method; the Service Fee is not refunded.',
  // No-show 的两条通知（#2611，#2549 拆 7a）：扣分数不进事件 params
  //（params 只放 id / 布尔值），{points} 由渲染时替换。
  "notifications.event.assignmentNoShowWorker":
    'You were marked as a No-show on job "{title}". {points} points were deducted from your Reliability.',
  "notifications.event.assignmentNoShow":
    'The Worker did not arrive on time for job "{title}". Please go to the job details to decide what to do.',
  // No-show 申诉裁定的三条文案（#2732）：裁定理由不进通知（#27 的红线，
  // 在 Dispute 详情页看），不复用 disputeResolved 的文案。overturned /
  // upheld 是同一事件按裁定结果分出的两条；Requester 一侧一条。
  "notifications.event.noShowAppealResolved.overturned":
    'Your No-show appeal for job "{title}" was accepted; the deducted Reliability has been restored.',
  "notifications.event.noShowAppealResolved.upheld":
    'Your No-show appeal for job "{title}" was rejected; the No-show stands.',
  "notifications.event.noShowOverturnedRequester":
    'The Worker\'s No-show for job "{title}" has been overturned; the refund is not affected.',
  // #3312（CAN-031）：申诉维持时发给发单方的结果通知，写法与上一条对齐。
  "notifications.event.noShowUpheldRequester":
    'The Worker\'s No-show appeal was not upheld; the No-show stands (job "{title}").',
  // 自动抢单的两个事件（#1951，#1114 拆 3/9）：autoGrabbed 插 Job 标题；
  // autoGrabPaused 不带业务数据，不写具体的 Reliability 分数（与设置页
  // 「已暂停」的说法一致：Reliability 回到门槛后自动恢复生效）。
  "notifications.event.autoGrabbed":
    'Your Auto-Grab Rule grabbed job "{title}" for you.',
  // #3314（NOTI-006）：同上，带城区；查不到城区时回落上面不带城区的文案。
  "notifications.event.autoGrabbedWithSuburb":
    'Your Auto-Grab Rule grabbed job "{title}" in {suburb} for you.',
  "notifications.event.autoGrabPaused":
    "Your Auto-Grab Rule has been paused because your Reliability fell below the threshold. It takes effect again automatically once your Reliability recovers.",
  // Ban 的两个事件（#2011，#1504 拆 4/5）：不带理由、到期日等业务数据
  // （#27 的红线，那两样在「我的」页的暂停提示区块显示）；unbanned 之后
  // 提示区块消失，文案要能单独看懂。
  "notifications.event.workerBanned":
    "The platform has paused you from grabbing new jobs. Open to see the reason and end date.",
  // #3314：Ban 通知带到期日与理由（渲染时读取，不进事件——#27 的红线；
  // {date} 服务端按语言格式化）。理由原样保留，句末标点由 {reasonEnd}
  // 按需补（#3648 拆 4）。#3396：按这条通知对应的那次 Ban 取（已解除、
  // 已到期那次的通知照样显示当时的理由与到期日）；对不上 Ban 记录或查
  // 询失败时回落上面不带理由的原文案。
  "notifications.event.workerBannedWithReason":
    "The platform has paused you from grabbing new jobs until {date} (inclusive). Reason: {reason}{reasonEnd} You can grab again automatically after that date; see Me for details.",
  "notifications.event.workerBannedIndefiniteWithReason":
    "The platform has paused you from grabbing new jobs until it lifts the pause. Reason: {reason}{reasonEnd}",
  "notifications.event.workerUnbanned":
    "You can grab new jobs again. The platform has lifted the pause.",
  // 工作权利到期（#2752，ADR 0023）：{date} 是签证到期日（新西兰当地
  // 日），服务端按语言格式化；不带签证号码、证件信息（#27 的红线）。
  "notifications.event.workRightsExpired":
    "Your work rights expired on {date}. Please resubmit your visa details to keep grabbing jobs.",
  // 收入已转账（#2829 1/2，ADR 0015）：不带批次行 id、金额、银行账号、
  // 流水号（#27 的红线），收入页已有这些信息。译法照收入页状态
  // Transferred → transferred（不写 withdrawal / settlement）。到账
  // 时间：usually within 1–2 days，用 days 不写 business days
  // （2026-12-29 用户确认，#2948）。
  "notifications.event.payoutTransferred":
    "One of your earnings has been transferred to your bank account and usually arrives within 1–2 days.",
  // 打款失败（#2919，#2831 拆 1/2，ADR 0015）：金额插进句中（例外，
  // 票面明确要求）；payout line id、bank account number、reason
  // 一概不出现。
  "notifications.event.payoutFailed":
    "A payout of {amount} to you didn't go through. Please check your bank account details in payout settings; we'll retry once they're confirmed.",
  // Warranty Claim 流程的四个事件（#2850，#2823 拆 1/3）：文案只插
  // Job 标题，Claim 描述原文、姓名、金额一概不出现（#27 的红线）。
  // responded 按 accepted 分两条（refused 的那条让 Requester 知道
  // Claim 已转 Operator 处理）。
  "notifications.event.warrantyClaimRaised":
    'A warranty claim has been raised for job "{title}". Please review it.',
  "notifications.event.warrantyClaimAccepted":
    'The Worker accepted the warranty claim for job "{title}".',
  "notifications.event.warrantyClaimRefused":
    'The Worker refused the warranty claim for job "{title}"; an Operator will decide.',
  "notifications.event.warrantyRepairSubmitted":
    'The repair for job "{title}" has been submitted. Please review it.',
  // 另派返修（WAR-046，#3663）：发给发单方，说明平台已安排其他工人
  // 返修。不能复用上面 Recovery 的 Guarantee 赔付文案；金额、退款
  // 一概不出现（#27 的红线）。
  "notifications.event.warrantyRepairReassigned":
    'The platform has arranged another worker to carry out the warranty repair for "{title}".',
  "notifications.event.warrantyClaimClosed":
    'The repair for job "{title}" is confirmed done and the warranty claim is closed.',
  // Recovery 已记录（WAR-038，#3328）：发给被记 Recovery 的原 Worker。
  // 金额不出现（#27 的红线），赔付与 Recovery 的明细在 Assignment 详情页看。
  "notifications.event.warrantyRecoveryRecorded":
    'The platform paid a warranty refund for job "{title}" and recorded a Recovery against you; it will be deducted from your future payouts.',
  // 72 小时自动验收（R5-02）：发给发单方一侧。带质保期的插质保到期日
  //（{date}，新西兰当地日，服务端按语言格式化）；没有质保期的换不带
  // 日期的文案。金额、验收方式不出现（#27 的红线），状态在 Job 详情页看。
  "notifications.event.jobAutoAcceptedRequester":
    'Job "{title}" was accepted automatically. Warranty ends on {date}.',
  "notifications.event.jobAutoAcceptedRequesterNoWarranty":
    'Job "{title}" was accepted automatically. This job has no warranty period.',
  "notifications.unread": "Unread: {count}",
  "notifications.bell.labelWithCount": "Notifications ({count} unread)",
  "notifications.empty.title": "No notifications",
  "notifications.empty.description":
    "Job updates and chat messages will appear here.",
  "notifications.ui.older": "Older notifications",
};

export default en;
