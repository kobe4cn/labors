// 通知事件的跳转地址与文案键（#654，站内通知 4b）：两个通知页
// （/requester/notifications、/worker/notifications）共用的纯函数，
// 不碰数据库——地址只凭事件自带的 id 拼，调用方不需要为它查库
// （#1530：chatMessage 两个角色都直达聊天页，不再查 jobId）。
import type { NotificationEvent } from "../core/ports";
import type { MessageKey } from "../i18n";

/** 通知页支持的两个角色（Operator 没有通知页，#539）。 */
export type NotificationRole = "requester" | "worker";

/**
 * 点一条通知后跳到哪（#539 票面的跳转表）：null 表示跳回本通知页
 * （表里是「—」的格子、不在表里的事件如 newJobAvailable）。跳转地址
 * 只由服务端按事件算出，不接受用户传入的地址。
 */
export function notificationHref(
  role: NotificationRole,
  event: NotificationEvent,
): string | null {
  switch (event.kind) {
    case "jobGrabbed":
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "evidenceSubmitted":
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "jobAccepted":
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "chatMessage":
      // 两个角色都直达聊天页（#1530）：聊天页自己按登录人校验是不是
      // 本单当事人，这里只凭事件里的 assignmentId 拼地址。
      return `/assignments/${event.assignmentId}/chat`;
    case "newJobAvailable":
      // Worker 直达 Job 详情去 Grab（#1534 的决定，作废 #539 的「先回
      // 本页」）；详情页自己处理单已被抢、看不到或不存在的情形。单还在
      // 推送窗口内时可能已被抢走，所以这里只凭事件里的 jobId 拼地址、
      // 不查库。Requester 收不到，保底回本页。
      return role === "worker" ? `/worker/jobs/${event.jobId}` : null;
    case "variationProposed":
      // Variation 提议（#1778）只发给 Requester：直达 Job 详情的
      // Variation 区块；Worker 一侧收不到，保底回本页。
      return role === "requester"
        ? `/requester/jobs/${event.jobId}#variation`
        : null;
    case "variationResponded":
      // 回复结果只发给 Worker：直达 Assignment 详情。
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "variationExpiredUnpaidRequester":
      // 到期未付款（VAR-009，#3688 拆 1）发给 Requester：回 Job 详情的
      // Variation 区块（与提议入口一致）；Worker 一侧收不到，保底回
      // 本页。
      return role === "requester"
        ? `/requester/jobs/${event.jobId}#variation`
        : null;
    case "variationExpiredUnpaidWorker":
      // 到期未付款发给本单 Worker：直达 Assignment 详情（与回复结果
      // 一致），提醒勿再继续这部分追加工作；Requester 一侧收不到，
      // 保底回本页。
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "disputeOpened":
    case "disputeResolved":
      // Dispute 开庭与裁决（#1778）双方都收：各跳各的本单详情页。
      return role === "requester"
        ? `/requester/jobs/${event.jobId}`
        : `/worker/assignments/${event.assignmentId}`;
    case "credentialReviewed":
      // 核验结果只发给 Worker：直达列表里对应的那一条（#3034 子议题 2/2，
      // 推翻 #1778 的「credentialId 不进地址」）。id 是 UUID、只给本人看，
      // 不算隐私数据；地址用 encodeURIComponent 编码防锚点被拆。Requester
      // 收不到，保底回本页。
      return role === "worker"
        ? `/worker/credentials#cred-${encodeURIComponent(event.credentialId)}`
        : null;
    case "identityVerificationReviewed":
      // 身份核验结果（#2516）只发给 Worker：回核验页看状态；驳回理由
      // 不进通知也不进地址（#27 的红线，核验页自己展示），verificationId
      // 不进地址。Requester 收不到，保底回本页。
      return role === "worker" ? "/worker/identity" : null;
    case "workRightsExpired":
      // 工作权利到期（#2752）只发给该 Worker：回核验页重新提交签证
      // 信息（身份与工作权利同一次提交，页面同一个）。到期日已在文案
      // 里显示，不进地址。Requester 收不到，保底回本页。
      return role === "worker" ? "/worker/identity" : null;
    case "payoutTransferred":
      // 收入已转账（#2829 1/2，ADR 0015）只发给该 Worker：回收入页看
      // 打款明细。批次行 id 不进地址（金额、账号等信息收入页已有）。
      // Requester 收不到，保底回本页。
      return role === "worker" ? "/worker/earnings" : null;
    case "payoutFailed":
      // 打款失败（#2919，#2831 拆 1/2）只发给该 Worker：回「我的」页的
      // 银行账户区块检查账户信息（写法同上面 workerBanned 的 #ban 锚点；
      // 锚点 id="bank-account" 已在 worker.me.tsx 的银行账户表单上补，
      // #2831 的第 2 片）。批次行 id 与金额不进地址。Requester 收不到，
      // 保底回本页。
      return role === "worker" ? "/worker/me#bank-account" : null;
    case "assignmentAbandoned":
      // 放弃（Abandonment，#1778）只发给 Requester：Job 重新回到可抢
      // 状态，回 Job 详情。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "assignmentAbandonedExpired":
      // 开始后放弃（#1825）只发给 Requester：Job 已过期、不会重新开放，
      // 回 Job 详情看状态；Worker 一侧收不到，保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "assignmentNoShowWorker":
      // No-show（#2612）发给本单 Worker：直达 Assignment 详情看扣分
      // 与状态。Requester 一侧收不到，保底回本页。
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "assignmentNoShow":
      // No-show（#2612）发给 Requester：回 Job 详情看状态；Worker 一侧
      // 收不到，保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "noShowAppealResolved":
      // 申诉裁定结果（#2732）发给本单 Worker：直达 Assignment 详情看
      // No-show 状态；成立与否只影响文案，跳转目标相同。Requester 一侧
      // 收不到，保底回本页。
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "noShowOverturnedRequester":
      // No-show 撤销（#2732）发给 Requester：回 Job 详情看状态；Worker
      // 一侧收不到，保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "noShowUpheldRequester":
      // No-show 维持（#3312，CAN-031）发给 Requester：回 Job 详情看
      // 状态（与撤销同一目的地）；Worker 一侧收不到，保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "autoGrabbed":
      // 自动抢到（#1951）只发给本单 Worker：直达 Assignment 详情。
      // Requester 一侧收不到，保底回本页。
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "autoGrabPaused":
      // 规则被自动暂停（#1951）只发给该 Worker：回 Auto-Grab Rule 设置页
      // （页面自己显示「已暂停」的原因，事件不带业务数据，没有更多详情）。
      // Requester 一侧收不到，保底回本页。
      return role === "worker" ? "/worker/me/auto-grab" : null;
    case "workerBanned":
      // 被 Ban（#2011）只发给该 Worker：回「我的」页的暂停提示区块
      // （#2009 已落地 id="ban" 锚点），理由与到期日在那里显示，通知
      // 不带业务数据。Requester 一侧收不到，保底回本页。
      return role === "worker" ? "/worker/me#ban" : null;
    case "workerUnbanned":
      // 解除 Ban（#2011）只发给该 Worker：回「我的」页（解除后提示区块
      // 消失，没有更多详情）。Requester 一侧收不到，保底回本页。
      return role === "worker" ? "/worker/me" : null;
    case "evidenceRejected":
      // 打回（#1117）只发给本单 Worker：直达 Assignment 详情看打回
      // 理由与照片；Requester 一侧收不到，保底回本页。
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "jobPaymentFailed":
    case "jobPaymentSucceeded":
      // 支付结果（失败 / 成功）只发给 Requester（及 Organization 的
      // Member，#692、#858）：跳到 Job 详情页看状态；Worker 收不到，
      // 保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "jobRefunded":
      // 退款已原路退回（#2885）只发给 Requester：跳到 Job 详情页看
      // 退款金额与状态；Worker 收不到，保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "jobNoShowAutoCancelled":
      // No-show 自动取消（#2897）只发给 Requester：跳到 Job 详情页看
      // 取消状态与退款进度；Worker 收不到，保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "jobExpiredUnclaimed":
      // 无人抢单过期（#3313）只发给 Requester：跳发布页按这张单预填
      // （详情页「重新发布」按钮的同一个地址），文案里的「重新发单」
      // 入口就是它；Worker 收不到，保底回本页。
      return role === "requester" ? `/requester/jobs/new?from=${event.jobId}` : null;
    case "jobExpiringSoon":
      // 过期前 24 小时的加价提醒（#3757）只发给 Requester：跳 Job 详情
      // 页看剩余时间与加价入口——单还没过期，要做的动作是加价不是
      // 重新发布，不照抄 jobExpiredUnclaimed 的发布页地址；Worker 收
      // 不到，保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "jobRefundedOffline":
      // Guarantee 线下转账已退款（#3195）只发给 Requester：跳到 Job
      // 详情页看退款金额与状态；Worker 收不到，保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "jobCancelledByRequester":
      // 发单方取消已被抢的单（#3026，R5-05）只发给本单 Worker：直达
      // Assignment 详情（取消状态与 Call-out Fee 是否计入收入都在那页
      // 看，#3027）。Requester 是取消的发起人，收不到，保底回本页。
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "jobAutoAcceptedRequester":
      // 自动验收（R5-02）只发给发单方一侧：跳到发单方的 Job 详情页看
      // 状态与质保截止日（日期在文案里，不进地址）；Worker 一侧收不到，
      // 保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "warrantyClaimRaised":
      // 返修申请（#2850）发给原 Worker：直达 Assignment 详情。Requester
      // 一侧收不到，保底回本页。
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "warrantyClaimResponded":
      // 接受 / 拒绝（#2850）发给 Requester 一侧：回 Job 详情看状态；
      // Worker 一侧收不到，保底回本页。布尔值只影响文案，跳转目标相同。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "warrantyRepairSubmitted":
    case "warrantyRepairReassigned":
      // 返修提交（#2850）与另派返修（WAR-046，#3663）都发给 Requester
      // 一侧：回 Job 详情确认；Worker 一侧收不到，保底回本页。
      return role === "requester" ? `/requester/jobs/${event.jobId}` : null;
    case "warrantyClaimClosed": {
      // 返修完成（#2850）发给做返修的 Worker：另派返修时跳返修单详情
      // （做返修的 Worker 不是原 Assignment 的 Worker），原 Worker 继续
      // 时跳 Assignment 详情。Requester 一侧收不到，保底回本页。
      if (role !== "worker") {
        return null;
      }
      return event.assignedRepair
        ? `/worker/warranty-repairs/${event.claimId}`
        : `/worker/assignments/${event.assignmentId}`;
    }
    case "warrantyRecoveryRecorded":
      // Recovery 已记录（WAR-038，#3328）发给被记 Recovery 的原 Worker：
      // 直达 Assignment 详情（从打款列表看 Recovery 的扣回进度）。
      // Requester 一侧收不到，保底回本页。
      return role === "worker"
        ? `/worker/assignments/${event.assignmentId}`
        : null;
    case "paymentVerificationRequired":
      // #1449（#1339 的决定 Q1 / Q3）：离线扣卡需要验证的单不自动恢复，
      // 回来完成验证 = 管理员在付款方式页重新绑卡，所以跳该 Organization
      // 的付款方式页而不是 Job 详情。orgId 由服务端写入（写入侧过
      // pickNotificationEvent 白名单），不是用户输入；付款方式页自己实时
      // 校验管理员身份。只发给管理员：Worker 一侧保底回本页。
      return role === "requester"
        ? `/requester/organizations/${encodeURIComponent(event.orgId)}/payment-method`
        : null;
  }
}

/**
 * 一种事件对应一条文案（notifications.event.<kind>）。穷尽 switch：
 * 以后 NotificationEvent 加新 kind 而 here 不加分支时，default 分支的
 * never 赋值会让 typecheck 报错（同步补文案，见 zh-CN/notifications.ts）。
 */
export function notificationTextKey(event: NotificationEvent): MessageKey {
  switch (event.kind) {
    case "jobGrabbed":
      return "notifications.event.jobGrabbed";
    case "newJobAvailable":
      return "notifications.event.newJobAvailable";
    case "evidenceSubmitted":
      return "notifications.event.evidenceSubmitted";
    case "evidenceRejected":
      // 已转 Dispute 的打回是另一条文案（说明已转交运营裁决）。
      return event.disputed
        ? "notifications.event.evidenceRejectedDisputed"
        : "notifications.event.evidenceRejected";
    case "jobAccepted":
      return "notifications.event.jobAccepted";
    case "chatMessage":
      return "notifications.event.chatMessage";
    case "jobPaymentFailed":
      return "notifications.event.jobPaymentFailed";
    case "jobPaymentSucceeded":
      return "notifications.event.jobPaymentSucceeded";
    case "jobRefunded":
      // 退款已原路退回（#2885）。
      return "notifications.event.jobRefunded";
    case "jobNoShowAutoCancelled":
      // No-show 自动取消（#2897）。
      return "notifications.event.jobNoShowAutoCancelled";
    case "jobExpiredUnclaimed":
      // 无人抢单过期（#3313）。
      return "notifications.event.jobExpiredUnclaimed";
    case "jobExpiringSoon":
      // 过期前 24 小时的加价提醒（#3757）。
      return "notifications.event.jobExpiringSoon";
    case "jobRefundedOffline":
      // Guarantee 线下转账已退款（#3195）。
      return "notifications.event.jobRefundedOffline";
    case "jobCancelledByRequester":
      // 发单方取消（#3026，R5-05）：有无 Call-out Fee 两条文案。金额
      // 不进通知（#27 红线），有 Call-out 时只说已计入收入，金额在
      // Assignment 详情页看（#3027）。
      return event.callOutPaid
        ? "notifications.event.jobCancelledByRequesterWithCallOut"
        : "notifications.event.jobCancelledByRequester";
    case "jobAutoAcceptedRequester":
      // 自动验收（R5-02）：有质保期的带质保截止日，没有的换不带日期的
      // 文案。
      return event.warrantyEndsOn === null
        ? "notifications.event.jobAutoAcceptedRequesterNoWarranty"
        : "notifications.event.jobAutoAcceptedRequester";
    case "paymentVerificationRequired":
      return "notifications.event.paymentVerificationRequired";
    case "variationProposed":
      return "notifications.event.variationProposed";
    case "variationResponded":
      // 已批准 / 已拒绝各一条文案（#1778）。
      return event.approved
        ? "notifications.event.variationRespondedApproved"
        : "notifications.event.variationRespondedRejected";
    case "variationExpiredUnpaidRequester":
      // 到期未付款（VAR-009，#3688 拆 1）：两个 kind 各一条文案，只插
      // Job 标题，不写金额（#27 的红线）。
      return "notifications.event.variationExpiredUnpaidRequester";
    case "variationExpiredUnpaidWorker":
      return "notifications.event.variationExpiredUnpaidWorker";
    case "disputeOpened":
      return "notifications.event.disputeOpened";
    case "disputeResolved":
      return "notifications.event.disputeResolved";
    case "credentialReviewed":
      // 已通过 / 被驳回各一条文案；不带类型名、执照号和照片（#1778）。
      return event.verified
        ? "notifications.event.credentialReviewedVerified"
        : "notifications.event.credentialReviewedRejected";
    case "identityVerificationReviewed":
      // 已通过 / 被驳回各一条文案（文案在 #2514 预埋到 identity 命名
      // 空间）；不带驳回理由（#2516，理由在核验页上看）。
      return event.verified
        ? "identity.notification.verified"
        : "identity.notification.rejected";
    case "assignmentAbandoned":
      return "notifications.event.assignmentAbandoned";
    case "assignmentAbandonedExpired":
      return "notifications.event.assignmentAbandonedExpired";
    case "assignmentNoShowWorker":
      return "notifications.event.assignmentNoShowWorker";
    case "assignmentNoShow":
      return "notifications.event.assignmentNoShow";
    case "noShowAppealResolved":
      // 申诉成立 / 未成立各一条文案（#2732），不复用 disputeResolved。
      return event.overturned
        ? "notifications.event.noShowAppealResolved.overturned"
        : "notifications.event.noShowAppealResolved.upheld";
    case "noShowOverturnedRequester":
      return "notifications.event.noShowOverturnedRequester";
    case "noShowUpheldRequester":
      return "notifications.event.noShowUpheldRequester";
    case "autoGrabbed":
      return "notifications.event.autoGrabbed";
    case "autoGrabPaused":
      return "notifications.event.autoGrabPaused";
    case "workerBanned":
      return "notifications.event.workerBanned";
    case "workerUnbanned":
      return "notifications.event.workerUnbanned";
    case "workRightsExpired":
      return "notifications.event.workRightsExpired";
    case "payoutTransferred":
      // 收入已转账（#2829 1/2）。
      return "notifications.event.payoutTransferred";
    case "payoutFailed":
      // 打款失败（#2919）。
      return "notifications.event.payoutFailed";
    case "warrantyClaimRaised":
      return "notifications.event.warrantyClaimRaised";
    case "warrantyClaimResponded":
      // 已接受 / 已拒绝各一条文案（#2850）：Requester 靠「已拒绝」知道
      // Claim 已转 Operator 处理。
      return event.accepted
        ? "notifications.event.warrantyClaimAccepted"
        : "notifications.event.warrantyClaimRefused";
    case "warrantyRepairSubmitted":
      return "notifications.event.warrantyRepairSubmitted";
    case "warrantyRepairReassigned":
      // 另派返修（WAR-046，#3663）：不复用 Guarantee 赔付文案，不写
      // 退款、金额。
      return "notifications.event.warrantyRepairReassigned";
    case "warrantyClaimClosed":
      return "notifications.event.warrantyClaimClosed";
    case "warrantyRecoveryRecorded":
      return "notifications.event.warrantyRecoveryRecorded";
    default: {
      // 只可能是上面没列到的 kind：类型上不可达。
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}
