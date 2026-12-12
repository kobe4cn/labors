// 繁體中文字典，通知列表頁（#654，站內通知 4b）的鍵（notifications.*），
// 與 en/notifications.ts 的鍵集合一致。譯名沿用 zh-TW 既有字典：
// Job → 工單、Grab → 搶單、完工憑證、驗收、聊天訊息（chat.ts）。
import enNotifications from "../en/notifications";

const zhTW: Record<keyof typeof enNotifications, string> = {
  "notifications.event.jobGrabbed": "你的工單 {id} 已被搶單。",
  "notifications.event.newJobAvailable": "新工單 {id} 可以搶單。",
  "notifications.event.evidenceSubmitted": "工單 {id} 已提交完工憑證。",
  "notifications.event.jobPaymentFailed": "工單 {id} 支付失敗。",
  "notifications.event.jobAccepted": "工單 {id} 已驗收。",
  "notifications.event.chatMessage": "工單 {id} 有新的聊天訊息。",
  "notifications.unread": "未讀：{count}",
  "notifications.empty.title": "暫無通知",
  "notifications.empty.description": "工單進展和聊天訊息會顯示在這裡。",
  "notifications.ui.older": "更早的通知",
};

export default zhTW;
