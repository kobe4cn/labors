// 英文字典，通知列表页（#654，站内通知 4b）：/requester/notifications 与
// /worker/notifications 共用。事件文案只插 Job 或 Assignment 编号，不含
// 电话、地址、聊天正文（#27 的红线）。notifications.ui.older 本票不用，
// 翻页子票（列表「更早的通知」入口）会用，先一并备齐三语。
// notifications.bell.labelWithCount（#836）是 Worker 顶栏铃铛的 aria-label；
// 没有未读时复用 common.ui.notifications，不另写一份。
const en = {
  "notifications.event.jobGrabbed": "Your job {id} has been grabbed.",
  "notifications.event.newJobAvailable": "New job {id} is available to grab.",
  "notifications.event.evidenceSubmitted":
    "Completion evidence has been submitted for job {id}.",
  "notifications.event.jobPaymentFailed":
    "Payment for job {id} failed.",
  "notifications.event.jobPaymentSucceeded":
    "Payment for job {id} succeeded.",
  "notifications.event.jobAccepted": "Assignment {id} has been accepted.",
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
