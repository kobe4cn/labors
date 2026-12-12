// 繁體中文字典，Worker 頁面的鍵（worker.*），與 en/worker.ts 的鍵集合一致
//（Record<keyof typeof enWorker, string> 強制齊全；全量鍵在 index.ts 合併處校驗）。
// 領域術語沿用 zh-CN 譯名的繁體（Grab「搶單」、Check-in「到場簽到」等），
// 一般介面用字按台灣慣例（儲存、載入、字元、欄位、重新整理等）。
import enWorker from "../en/worker";

const zhTW: Record<keyof typeof enWorker, string> = {
  "worker.shell.title": "可搶工單",
  "worker.shell.navLabel": "Worker 主導覽",
  // 可搶清單（#235）
  "worker.jobs.metaTitle": "搶單 · Labors",
  "worker.jobs.empty.title": "現在沒有可搶的工單",
  "worker.jobs.empty.description": "新工單會出現在這裡，記得常回來看看。",
  // 工單詳情（#235）：「搶單」是全站唯一的 accent 按鈕
  "worker.jobDetail.metaTitle": "工單詳情 · Labors",
  "worker.jobDetail.youReceive": "到手金額",
  "worker.jobDetail.descriptionTitle": "工作內容",
  // 所需 Credential 列表的標題（#501）；空列表整塊不顯示。
  "worker.jobDetail.requiredCredentials": "所需資質",
  "worker.jobDetail.grab": "搶單",
  "worker.jobDetail.taken": "已被搶走",
  // 本單 Worker 開啟已 Grab 的工單詳情（#578）：入口替代「已被搶走」
  "worker.jobDetail.viewMyAssignment": "查看我的工單",
  "worker.jobDetail.backToList": "返回搶單",
  // 質保期（#329）：搶單前顯示 Category 快照的天數
  "worker.jobDetail.warranty": "質保",
  "worker.jobDetail.warrantyDaysUnit": "天",
  "worker.jobDetail.noWarranty": "無質保",
  // 貨物尺寸與重量（#689）：譯名與 requester 發布表單一致。
  "worker.jobDetail.cargoSize": "貨物尺寸",
  "worker.jobDetail.cargoWeight": "重量",
  "worker.jobDetail.kgUnit": "kg",
  // Requester 評分（#593）：數字由組件拚（寫法同 warrantyDaysUnit）。
  "worker.jobDetail.requesterRating": "發單方評分",
  "worker.jobDetail.ratingCountUnit": "條評分",
  "worker.jobDetail.noRating": "暫無評分",
  // Grab 被平台限制攔下的原因（#483）；Tier／時間窗口沿用既有譯名，
  // 不帶具體上限數值（t 不支援插值）。
  "worker.jobDetail.grabRejected.timeWindowOverlap":
    "你已有與這張單時間窗口重疊的進行中工單。",
  "worker.jobDetail.grabRejected.concurrencyLimit":
    "你進行中的工單數已達到目前等級的同時接單上限。",
  // 缺少 Job 要求的 Credential（#624 / #501）：引導語，冒號後逐項列出
  // 缺少項的名稱，再跟「去申請」連結。
  "worker.jobDetail.grabRejected.credentialMissing":
    "你沒有這張單要求的資質",
  "worker.jobDetail.applyCredentials": "去申請資質",
  // Assignment 詳情（#235 最小版：標題 + 狀態 + 時間窗口）
  "worker.assignment.metaTitle": "我的工單 · Labors",
  "worker.assignment.backToJobs": "返回搶單",
  // 到場簽到 / 完工憑證（#320）
  "worker.assignment.checkIn.title": "到場簽到",
  "worker.assignment.checkIn.photoLabel": "開工前照片",
  "worker.assignment.checkIn.submit": "提交簽到",
  "worker.assignment.evidence.title": "提交完工憑證",
  "worker.assignment.evidence.photoLabel": "完工照片",
  "worker.assignment.evidence.noteLabel": "完工說明",
  "worker.assignment.evidence.submit": "提交完工憑證",
  // 已提交內容的展示區
  "worker.assignment.beforePhoto.title": "開工前照片",
  "worker.assignment.submittedEvidence.title": "已提交的完工憑證",
  // 定位（#40）：只在採集成功時提交；拿不到時照常提交
  "worker.assignment.location.hint":
    "提交時會嘗試取得你的定位；拒絕或取得失敗時將不附定位提交。",
  "worker.assignment.location.locating": "正在取得定位…",
  // 欄位錯誤與 409：文案不帶任何提交值（定位是隱私資料）
  "worker.assignment.error.location.invalid": "定位讀取失敗，請重新提交。",
  "worker.assignment.error.note.required": "請填寫完工說明。",
  "worker.assignment.error.note.invalidCharacters": "說明裡有無法儲存的字元。",
  "worker.assignment.error.note.tooLong": "說明最多 2000 字。",
  "worker.assignment.error.photo.required": "請至少選擇一張照片。",
  "worker.assignment.error.photo.invalid": "照片欄位無效。",
  "worker.assignment.error.photo.tooMany": "最多 10 張照片。",
  "worker.assignment.error.photo.tooLarge": "每張照片不超過 10 MB。",
  // Core 拒絕照片證據（#404）：文案不寫死張數、不拚提交值
  "worker.assignment.error.photo.tooFew": "照片張數不夠，請按本類目要求補拍。",
  "worker.assignment.error.photo.capturedOutOfWindow":
    "照片的拍攝時間不在允許範圍內，請重拍。",
  "worker.assignment.error.photo.capturedAtMissing": "照片缺少拍攝時間，請重拍。",
  "worker.assignment.error.conflict": "目前狀態不能再進行這個操作，請重新整理頁面。",
  "worker.assignment.error.intent": "未知的表單提交。",
  // Acceptance 之後顯示質保到期日（#329）
  "worker.assignment.warrantyEndsAt": "質保到期日",
  // Assignment 詳情的地址卡片（#577）：Acceptance 之前是完整地址
  "worker.assignment.address": "地址",
  // 提出 Variation（#399）：追加金額 + 說明，待 Requester 批准（術語不譯，同 Tier）
  "worker.assignment.variation.title": "提出 Variation",
  "worker.assignment.variation.amountLabel": "追加金額（NZD）",
  "worker.assignment.variation.noteLabel": "追加內容說明",
  "worker.assignment.variation.submit": "提交待批准",
  "worker.assignment.variation.pending.title": "Variation 待批准",
  "worker.assignment.variation.pending.hint": "Requester 回應後才能提交完工憑證。",
  "worker.assignment.variation.pending.amountLabel": "追加金額",
  "worker.assignment.variation.pending.noteLabel": "追加說明",
  // 最後一條 Variation 被拒（含逾時視為拒絕，#403 拆 2/2）：被拒提示、
  // 免責退出按鈕與 Call-out Fee 預算（金額由 loader formatNzd 後拼接）。
  "worker.assignment.variation.rejected.title": "Variation 已被拒絕",
  "worker.assignment.variation.rejected.timeoutHint":
    "Requester 未在 2 小時內回應，這條 Variation 逾時視為拒絕。",
  "worker.assignment.variation.rejected.refreshHint":
    "稍後重新整理本頁即可繼續提交完工憑證。",
  "worker.assignment.variation.withdraw.submit": "免責退出",
  "worker.assignment.variation.withdraw.callOutFee":
    "本次退出可得的 Call-out Fee：",
  "worker.assignment.variation.withdraw.noCallOutFee":
    "本次退出不支付 Call-out Fee。",
  "worker.assignment.variation.error.amount.invalidPrice": "請輸入有效的金額。",
  "worker.assignment.variation.error.amount.priceNotPositive": "金額必須大於 0。",
  "worker.assignment.variation.error.amount.priceTooHigh": "金額超出上限。",
  "worker.assignment.variation.error.amount.cumulativeCapExceeded": "改動太大，請讓 Requester 另發一張 Job。",
  "worker.assignment.variation.error.note.required": "請填寫追加內容說明。",
  "worker.assignment.variation.error.note.invalidCharacters": "說明裡有無法儲存的字元。",
  "worker.assignment.variation.error.note.tooLong": "說明最多 1000 字。",
  // 我的工單清單（#300）：進行中 / 已完成兩個分段
  "worker.assignments.metaTitle": "我的工單 · Labors",
  "worker.assignments.title": "我的工單",
  "worker.assignments.inProgress": "進行中",
  "worker.assignments.completed": "已完成",
  "worker.assignments.empty.inProgress": "還沒有進行中的工單",
  "worker.assignments.empty.completed": "還沒有已完成的工單",
  // 我的工單：未結 Recovery 餘額提示（#334，金額由 Money 渲染）
  "worker.assignments.recovery.title": "待扣回金額",
  "worker.assignments.recovery.body": "這筆欠款會從你之後的打款裡扣回：",
  // Worker 設定頁（#384）：類目 / 設備 / Service Area（常駐城區 + 半徑）
  "worker.me.metaTitle": "我的設定 · Labors",
  "worker.me.title": "我的設定",
  "worker.me.description": "你的類目、設備與接單範圍決定你能看到哪些工單。",
  "worker.me.section.serviceArea": "接單範圍",
  "worker.me.section.categories": "類目",
  "worker.me.section.equipment": "設備",
  "worker.me.field.homeSuburb": "常駐城區",
  "worker.me.field.homeCity": "城市",
  "worker.me.field.radiusKm": "接單半徑（km）",
  "worker.me.field.radiusKmHelp":
    "工單城區距你的常駐城區在這個距離內時，你才能看到它。",
  "worker.me.save": "儲存",
  "worker.me.saving": "正在儲存…",
  "worker.me.saved": "已儲存。",
  // 錯誤碼 → 文案：不帶任何提交值（常駐城區是位置隱私資料）
  "worker.me.error.required": "請填寫這個欄位。",
  "worker.me.error.invalidCharacters": "這個欄位裡有無法儲存的字元。",
  "worker.me.error.tooLong": "不能超過 100 個字元。",
  "worker.me.error.invalid": "這個值無效。",
  "worker.me.error.outOfRange": "半徑必須是 1 到 200 的整數。",
  "worker.me.error.notFound": "查不到這個城區和城市的組合。",
  // Tier 卡片（#489）：四檔名稱沿用 #481 的約定（新人、熟練、資深、認證）；
  // 數字由組件拼（t 不支援插值，寫法同 warranty 的「文案 + 數值」）。
  "worker.me.tier.section": "等級",
  "worker.me.tier.current": "目前等級",
  "worker.me.tier.newcomer": "新人",
  "worker.me.tier.skilled": "熟練",
  "worker.me.tier.senior": "資深",
  "worker.me.tier.certified": "認證",
  "worker.me.tier.completedJobs": "完成單數",
  "worker.me.tier.averageRating": "平均分",
  "worker.me.tier.noRating": "暫無評分",
  "worker.me.tier.ratingCount": "評分條數",
  "worker.me.tier.maxConcurrent": "同時接單上限",
  "worker.me.tier.next": "下一檔",
  "worker.me.tier.jobsShortBefore": "還差",
  "worker.me.tier.jobsShortAfter": "單",
  "worker.me.tier.minAverageRating": "平均分需達到",
  "worker.me.tier.requiresCredential": "需要平台核驗的資質",
  "worker.me.tier.reachedTop": "已達最高檔。",
};

export default zhTW;
