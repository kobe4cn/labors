// 繁體中文字典，Worker Credential 頁面的鍵（worker.credentials.*），
// 與 en/worker-credentials.ts 的鍵集合一致（Record 強制齊全）。
// 領域術語沿用 zh-CN 譯名的繁體；一般介面用字按台灣慣例。
import enWorkerCredentials from "../en/worker-credentials";

const zhTW: Record<keyof typeof enWorkerCredentials, string> = {
  "worker.credentials.metaTitle": "我的資質 · Labors",
  "worker.credentials.title": "我的資質",
  "worker.credentials.description": "提交執照與背景審查申請，並留意到期時間。",
  // 空狀態
  "worker.credentials.empty.title": "還沒有資質記錄",
  "worker.credentials.empty.description": "在下方提交第一個申請。",
  // 五種狀態（credentialState：審核狀態 + 有效性的組合）
  "worker.credentials.state.pending": "待審核",
  "worker.credentials.state.valid": "已核驗",
  "worker.credentials.state.expiringSoon": "即將到期",
  "worker.credentials.state.expired": "已過期",
  "worker.credentials.state.rejected": "已駁回",
  // 列表列名
  "worker.credentials.column.licenceNumber": "執照號",
  "worker.credentials.column.expiresOn": "到期日",
  // 到期提醒（#14：只做站內提醒，30 天窗口）：{type} / {date} 由頁面替換。
  "worker.credentials.reminderTitle": "即將到期",
  "worker.credentials.reminder": "你的{type}將於{date}到期，請及時提交新的申請。",
  // 申請表單
  "worker.credentials.form.title": "提交申請",
  "worker.credentials.form.type": "資質類型",
  "worker.credentials.form.typePlaceholder": "請選擇類型",
  "worker.credentials.form.licenceNumber": "執照號",
  "worker.credentials.form.licenceNumberHelp": "執照上的編號，如 EW 123456。",
  "worker.credentials.form.photo": "證件照片",
  "worker.credentials.form.photoHelp": "一張清晰的照片（JPG、PNG、WebP 或 HEIC）。",
  "worker.credentials.form.submit": "提交申請",
  "worker.credentials.form.submitting": "提交中…",
  // 提交失敗的逐項錯誤文案（#621）：只描述問題，不帶提交值（隱私資料）。
  "worker.credentials.error.licenceInvalid":
    "執照號只能含字母、數字、空格和連字號，最長 64 個字元。",
  "worker.credentials.error.typeUnknown": "請選擇資質類型。",
  "worker.credentials.error.typeInactive": "該資質類型已停止接受申請。",
  "worker.credentials.error.photoMissing": "請上傳證件照片。",
  "worker.credentials.error.photoTooLarge": "照片不能超過 10 MB。",
  "worker.credentials.error.photoNotImage": "檔案必須是 JPG、PNG、WebP 或 HEIC 圖片。",
  "worker.credentials.error.duplicatePending": "該類型的申請正在審核中，請等待審核結果。",
};

export default zhTW;
