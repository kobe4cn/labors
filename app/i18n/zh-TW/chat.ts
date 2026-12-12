// 繁體中文字典，Assignment 聊天頁（#105）的鍵（chat.*），與 en/chat.ts
// 的鍵集合一致（Record<keyof typeof enChat, string> 強制齊全；全量鍵在
// index.ts 合併處校驗）。「發單方」是 Requester 的統一譯名（GLOSSARY /
// common.role.requester）。
import enChat from "../en/chat";

const zhTW: Record<keyof typeof enChat, string> = {
  "chat.metaTitle": "聊天",
  "chat.title": "聊天",
  "chat.description": "這張工單上發單方與 Worker 之間的訊息。",
  "chat.empty.title": "還沒有訊息",
  "chat.empty.description": "這張工單上發送的訊息會顯示在這裡。",
  "chat.bodyLabel": "訊息",
  "chat.bodyPlaceholder": "輸入訊息",
  "chat.send": "傳送",
  "chat.readOnly": "這張工單已驗收，聊天唯讀。",
  "chat.error.body": "請輸入 1–2000 個字元的訊息。",
};

export default zhTW;
