// 英文字典，Assignment 聊天页（#105）：/assignments/:assignmentId/chat 的
// 标题、空状态、发送表单、只读提示与正文错误。发送者角色标签复用
// common.role.*，不另设键。译文切换（查看原文）由 #28 负责，本页只有原文。
const en = {
  "chat.metaTitle": "Chat",
  "chat.title": "Chat",
  "chat.description": "Messages between the requester and the worker on this assignment.",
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
