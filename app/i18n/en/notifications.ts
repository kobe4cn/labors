// 英文字典，通知列表页（#654，站内通知 4b）：/requester/notifications 与
// /worker/notifications 共用。带 jobId 的事件文案插 Job 标题，标题用双引号
// 括住（#1184：引号写在模板里，取不到标题由服务端回落插编号时同样带引号），
// chatMessage 只插 Assignment 编号；不含电话、地址、聊天正文（#27 的红线）。
// notifications.bell.labelWithCount（#836）是 Worker 顶栏铃铛的 aria-label；
// 没有未读时复用 common.ui.notifications，不另写一份。
const en = {
  "notifications.event.jobGrabbed": "Your job \"{title}\" has been grabbed.",
  "notifications.event.newJobAvailable": "New job \"{title}\" is available to grab.",
  "notifications.event.evidenceSubmitted":
    "Completion evidence has been submitted for job \"{title}\".",
  "notifications.event.evidenceRejected":
    "Completion evidence for job \"{title}\" was rejected. Please rework the job.",
  "notifications.event.evidenceRejectedDisputed":
    "Completion evidence for job \"{title}\" was rejected and opened as a Dispute; an Operator will decide.",
  "notifications.event.jobPaymentFailed":
    "Payment for job \"{title}\" failed.",
  "notifications.event.jobPaymentSucceeded":
    "Payment for job \"{title}\" succeeded.",
  "notifications.event.jobAccepted": "Job \"{title}\" has been accepted.",
  "notifications.event.chatMessage":
    "New chat message on assignment {id}.",
  "notifications.unread": "Unread: {count}",
  "notifications.bell.labelWithCount": "Notifications ({count} unread)",
  "notifications.empty.title": "No notifications",
  "notifications.empty.description":
    "Job updates and chat messages will appear here.",
  "notifications.ui.older": "Older notifications",
};

export default en;
