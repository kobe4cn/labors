// 英文字典，Assignment 聊天页（#105）：/assignments/:assignmentId/chat 的
// 标题、空状态、发送表单、只读提示与正文错误，以及聊天入口与返回详情
// 的链接文案（#1528：入口在 Worker 的 Assignment 详情页、Requester 的
// Job 详情页上，所以放在 chat.* 而不是某个角色的字典里）。发送者角色
// 标签复用 common.role.*，不另设键。译文切换（查看原文）由 #28 负责。
const en = {
  "chat.metaTitle": "Chat",
  "chat.title": "Chat",
  "chat.description": "Messages between the requester and the worker on this assignment.",
  // 详情页顶部进入聊天页的入口（#1528）。
  "chat.open": "Chat",
  // 聊天页顶部回到详情页的返回链接（#1528）。
  "chat.backToDetail": "Back to details",
  "chat.empty.title": "No messages yet",
  "chat.empty.description":
    "Messages sent on this assignment will appear here.",
  "chat.bodyLabel": "Message",
  "chat.bodyPlaceholder": "Type a message",
  "chat.send": "Send",
  // canSend=false 时替代发送表单的只读提示（Assignment 已 accepted）。
  "chat.readOnly":
    "This assignment has been accepted. The chat is read-only.",
  // 发送正文校验失败（空 / 只有空白 / 超过 2000 字符 / 非文本）。
  "chat.error.body":
    "Enter a message of 1 to 2000 characters.",
};

export default en;
