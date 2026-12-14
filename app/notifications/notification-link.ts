// 通知事件的跳转地址与文案键（#654，站内通知 4b）：两个通知页
// （/requester/notifications、/worker/notifications）共用的纯函数，
// 不碰数据库——Requester 的 chatMessage 只有 assignmentId，jobId 由
// 调用方（notifications-page.server）查库后经 jobIdOfAssignment 传入。
import type { NotificationEvent } from "../core/ports";
import type { MessageKey } from "../i18n";

/** 通知页支持的两个角色（Operator 没有通知页，#539）。 */
export type NotificationRole = "requester" | "worker";

/**
 * 点一条通知后跳到哪（#539 票面的跳转表）：null 表示跳回本通知页
 * （表里是「—」的格子、不在表里的事件如 newJobAvailable，以及
 * Requester 的 chatMessage 查不到 jobId 时）。跳转地址只由服务端
 * 按事件算出，不接受用户传入的地址。
 */
export function notificationHref(
  role: NotificationRole,
  event: NotificationEvent,
  jobIdOfAssignment?: string,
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
      if (role === "worker") {
        return `/worker/assignments/${event.assignmentId}`;
      }
      // Requester 只拿到 assignmentId，查出的 jobId 缺席时回本页。
      return jobIdOfAssignment === undefined
        ? null
        : `/requester/jobs/${jobIdOfAssignment}`;
    case "newJobAvailable":
      // Worker 的跳转按 #539 的 decided 评论：先回本页。
      return null;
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
    case "paymentVerificationRequired":
      return "notifications.event.paymentVerificationRequired";
    default: {
      // 只可能是上面没列到的 kind：类型上不可达。
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}
