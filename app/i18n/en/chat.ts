// 英文字典，Assignment 聊天页（#105）：/assignments/:assignmentId/chat 的
// 标题、空状态、发送表单、只读提示与正文错误，以及聊天入口与返回详情
// 的链接文案（#1528：入口在 Worker 的 Assignment 详情页、Requester 的
// Job 详情页上，所以放在 chat.* 而不是某个角色的字典里）。发送者角色
// 标签复用 common.role.*，不另设键。译文切换（查看原文）由 #28 负责。
const en = {
  "chat.metaTitle": "Chat",
  "chat.title": "Chat",
  "chat.description": "Messages between the requester and the worker on this assignment.",
  // 详情页顶部进入聊天页的入口（#1528）：No-show / Job 取消后改成查看
  // 历史（#2685），链接不变。
  "chat.open": "Chat",
  "chat.viewHistory": "View chat history",
  // 聊天页顶部回到详情页的返回链接（#1528）。
  "chat.backToDetail": "Back to details",
  "chat.empty.title": "No messages yet",
  "chat.empty.description":
    "Messages sent on this assignment will appear here.",
  "chat.bodyLabel": "Message",
  "chat.bodyPlaceholder": "Type a message",
  "chat.send": "Send",
  // canSend=false 时替代发送表单的只读提示，按原因选键（#2685）：
  // accepted 沿用原文案，No-show 与 Job 取消是新增原因。
  "chat.readOnly":
    "This assignment has been accepted. The chat is read-only.",
  // 只读原因（#2685 修订 #27 口径）：被判 No-show / Job 已取消。历史消息
  // 仍可查看，纠纷走 Dispute 申诉，文案不写申诉入口（页面自己有链接）。
  "chat.readOnly.noShow":
    "This assignment was marked as No-show. The chat is read-only.",
  // No-show 误判成立（#2731）：聊天仍只读，但工人已不在这张单上，
  // 不再说被判 No-show；裁定维持或未裁定仍是上面那条。
  "chat.readOnly.noShowOverturned":
    "The worker is no longer on this assignment. The chat is read-only.",
  "chat.readOnly.jobCancelled":
    "This job has been cancelled. The chat is read-only.",
  // 发送正文校验失败（空 / 只有空白 / 超过 2000 字符 / 非文本）。
  "chat.error.body":
    "Enter a message of 1 to 2000 characters.",
  // 正文含非法字符（孤立代理项 / U+FFFD，#3398）：与长度提示分开的专门提示。
  "chat.error.invalidCharacters":
    "Your message contains characters we can't recognise. Delete them and send again.",
};

export default en;
