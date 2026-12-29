// 简体中文字典，Assignment 聊天页（#105）的键（chat.*），与 en/chat.ts
// 的键集合一致（Record<keyof typeof enChat, string> 强制齐全；全量键在
// index.ts 合并处校验）。「发单方」是 Requester 的统一译名（GLOSSARY /
// common.role.requester）。
import enChat from "../en/chat";

const zhCN: Record<keyof typeof enChat, string> = {
  "chat.metaTitle": "聊天",
  "chat.title": "聊天",
  "chat.description": "这张工单上发单方与工人之间的消息。",
  "chat.open": "聊天",
  "chat.viewHistory": "查看聊天记录",
  "chat.backToDetail": "返回详情",
  "chat.empty.title": "还没有消息",
  "chat.empty.description": "这张工单上发送的消息会显示在这里。",
  "chat.bodyLabel": "消息",
  "chat.bodyPlaceholder": "输入消息",
  "chat.send": "发送",
  "chat.readOnly": "这张工单已验收，聊天只读。",
  "chat.readOnly.noShow": "这张工单已被判定 No-show，聊天只读。",
  // No-show 误判成立（#2731）：聊天仍只读，但不再是「被判 No-show」；
  // 裁定维持或未裁定仍是上面那条。
  "chat.readOnly.noShowOverturned": "工人已不在这张单上，聊天只读。",
  "chat.readOnly.jobCancelled": "这张工单已取消，聊天只读。",
  "chat.error.body": "请输入 1–2000 个字符的消息。",
  // 正文含非法字符（孤立代理项 / U+FFFD，#3398）：与长度提示分开的专门提示。
  "chat.error.invalidCharacters": "消息里有无法识别的字符，请删掉后再发送。",
};

export default zhCN;
