// 繁體中文字典，Requester 頁面的鍵（requester.*），與 en/requester.ts 的
// 鍵集合一致（Record<keyof typeof enRequester, string> 強制齊全；全量鍵在
// index.ts 合併處校驗）。領域術語沿用 zh-CN 譯名的繁體；一般介面用字按
// 台灣慣例（發佈、儲存、郵遞區號、線上付款等）。
import enRequester from "../en/requester";

const zhTW: Record<keyof typeof enRequester, string> = {
  "requester.shell.navLabel": "Requester 主導覽",
  "requester.shell.mobileNavLabel": "Requester 手機導覽",
  "requester.jobs.metaTitle": "我的工單 · Labors",
  "requester.jobs.title": "我的工單",
  "requester.jobs.description": "你發佈的所有工單，最新的在最前面。",
  "requester.jobs.column.title": "標題",
  "requester.jobs.column.status": "狀態",
  "requester.jobs.empty.title": "還沒有工單",
  "requester.jobs.empty.description": "發佈第一單，工人就可以搶單。",
  // 發佈工單頁（#168）
  "requester.postJob.metaTitle": "發佈工單 · Labors",
  "requester.postJob.title": "發佈工單",
  "requester.postJob.description":
    "定好一口價和時間窗口——先搶單的工人拿到這一單。",
  "requester.postJob.section.content": "工單內容",
  "requester.postJob.section.schedule": "時間與地點",
  "requester.postJob.section.price": "價格",
  // 送貨欄位（#598）：Category 選 delivery（送貨 / 取貨）時出現；取貨
  // 地址是現有地址四欄位（#12 的決定 2），送達地址另起一組。
  "requester.postJob.section.pickupAddress": "取貨地址",
  "requester.postJob.section.dropoffAddress": "送達地址",
  "requester.postJob.field.title": "工單標題",
  "requester.postJob.field.description": "工單描述",
  "requester.postJob.field.price": "工單價格",
  "requester.postJob.field.price.help":
    "工人拿到這筆金額，平台服務費在此之上另收。",
  "requester.postJob.field.date": "日期",
  "requester.postJob.field.date.help": "時間均為紐西蘭當地時間。",
  "requester.postJob.field.start": "開始時間",
  "requester.postJob.field.end": "結束時間",
  // 地址四欄位（#382）：street / suburb / city / postcode，發佈後 Worker
  // 按 suburb 中心點判可見性（ADR 0009）。
  "requester.postJob.field.addressStreet": "街道地址",
  "requester.postJob.field.addressSuburb": "城區",
  "requester.postJob.field.addressCity": "城市",
  "requester.postJob.field.addressPostcode": "郵遞區號",
  // 送貨欄位（#598）：Pickup Reference 的譯名沿用 zh-CN 的繁體。
  "requester.postJob.field.dropoffStreet": "送達街道地址",
  "requester.postJob.field.dropoffSuburb": "送達城區",
  "requester.postJob.field.dropoffCity": "送達城市",
  "requester.postJob.field.dropoffPostcode": "送達郵遞區號",
  "requester.postJob.field.pickupReference": "取貨單號",
  "requester.postJob.field.cargoSize": "貨物尺寸",
  "requester.postJob.field.cargoWeightKg": "重量（kg）",
  // 所需 Credential（#500）：類型名來自資料庫（ADR 0008），只有標籤與
  // 說明走字典。
  "requester.postJob.field.requiredCredentials": "所需資質",
  "requester.postJob.field.requiredCredentials.help":
    "只有持有全部所選資質的工人才能搶這一單；不選則所有工人都可以搶。",
  "requester.postJob.submit": "確認並付款",
  "requester.postJob.testPayment.title": "測試付款",
  "requester.postJob.testPayment.body": "測試付款，不會真實扣款。",
  // 真實支付閘道接入前（#5）生產環境隱藏支付入口（打回 3）
  "requester.postJob.paymentsUnavailable.title": "線上付款尚未開放",
  "requester.postJob.paymentsUnavailable.body":
    "線上付款功能尚未上線，上線後即可在這裡發佈帶付款的工單。",
  "requester.postJob.error.required": "請填寫這一項。",
  "requester.postJob.error.invalidPrice": "請輸入有效金額，如 150 或 150.50。",
  // 表單長度上限與價格 0 的欄位錯誤（#170）；不回顯使用者輸入。
  "requester.postJob.error.tooLong": "內容太長了。",
  "requester.postJob.error.priceNotPositive": "工單價格必須大於 NZ$0。",
  "requester.postJob.error.priceTooHigh": "工單價格不能超過 NZ$1,000,000。",
  "requester.postJob.error.invalidCharacters": "這一項包含不可見或無法辨識的字元。",
  "requester.postJob.error.invalidDate": "請輸入有效日期（YYYY-MM-DD）。",
  "requester.postJob.error.invalidTime": "請輸入有效時間（HH:MM）。",
  // 地址 postcode 的格式錯誤（#382）；不回顯使用者輸入。
  "requester.postJob.error.invalidPostcode": "請輸入 4 位數字的郵遞區號，如 1062。",
  // Core 拒絕發佈的時間窗口錯誤（#225）：規則在 Core，文案在這裡。
  "requester.postJob.error.startInPast": "開始時間不能早於現在。",
  "requester.postJob.error.startTooFar": "開始時間不能晚於發佈後 60 天。",
  "requester.postJob.error.endNotAfterStart": "結束時間必須晚於開始時間。",
  // Core 拒絕發佈的 Category 錯誤（#265）：路由暫不傳 categoryId，文案先備好（#178 用）。
  "requester.postJob.error.categoryUnavailable": "請選擇一個可用的類別。",
  // Core 拒絕發佈的 Equipment 錯誤（#381）；不回顯使用者輸入。
  "requester.postJob.error.equipmentInvalid":
    "請從清單裡選擇所需設備（轎車、Ute、廂式貨車或拖車）。",
  // 表單 400 與 Core 拒絕共用的 requiredCredentials 錯誤（#500）；不回顯
  // 使用者輸入。
  "requester.postJob.error.credentialInvalid": "請從清單裡選擇資質。",
  // 送貨欄位的兩個錯誤碼（#474/#597）；取貨單號與送達地址是隱私資料，
  // 文案不回顯輸入值。
  "requester.postJob.error.deliveryFieldMissing": "請填寫這一項。",
  "requester.postJob.error.deliveryFieldInvalid": "請輸入有效的內容。",
  // Price Guide 區間與偏低提示（#395）：金額與百分比在程式碼裡接在前後半句之間。
  "requester.postJob.priceGuide.rangePrefix": "建議價格區間：",
  "requester.postJob.priceGuide.belowPrefix": "這個價格比建議區間下限低 ",
  "requester.postJob.priceGuide.belowSuffix": "%，仍可按此價格發佈。",
  // 發佈確認步驟（#395）：彙總金額，價格偏低時二選一。
  "requester.postJob.review.title": "確認發佈",
  "requester.postJob.review.belowTitle": "價格低於建議區間",
  "requester.postJob.review.publish": "仍按此價發佈",
  "requester.postJob.review.edit": "返回修改價格",
  // 預計公開時間（#396）：開放階段（#15）實現前發佈即公開。
  "requester.postJob.publicAt.label": "預計公開時間",
  "requester.postJob.publicAt.immediate": "發佈後立即公開",
  // 72 小時自動 Acceptance 告知（#396）：小時數由 ACCEPTANCE_WINDOW_MS
  // 換算後在程式碼裡接在前後半句之間。數字與中文之間留空格（寫法同
  // 「低 40%」），空格放在字尾開頭。
  "requester.postJob.review.autoAcceptPrefix": "Worker 提交完工憑證後，",
  "requester.postJob.review.autoAcceptSuffix": " 小時內未處理將自動驗收。",
  // suburb 查不到中心點的超範圍提示（#382）：只提示、不攔發佈。
  "requester.postJob.review.outOfAreaTitle": "該地址不在可匹配範圍內",
  "requester.postJob.review.outOfAreaBody": "Worker 可能看不到這一單。",
  "requester.jobDetail.metaTitle": "工單詳情 · Labors",
  "requester.jobDetail.descriptionTitle": "工單描述",
  "requester.jobDetail.backToList": "返回我的工單",
  // 工單詳情的驗收區（#239）：只在待驗收（evidenceSubmitted）時出現。
  "requester.jobDetail.acceptance.title": "對比照片並驗收",
  "requester.jobDetail.acceptance.before": "開工前",
  "requester.jobDetail.acceptance.after": "完工後",
  "requester.jobDetail.acceptance.note": "完工說明",
  "requester.jobDetail.acceptance.submit": "確認驗收",
  "requester.jobDetail.acceptance.confirmTitle": "確認驗收",
  // t 不支援插值：金額在程式碼裡接在前半句後面。
  "requester.jobDetail.acceptance.payPrefix": "將向 Worker 支付 ",
  "requester.jobDetail.acceptance.confirm": "確認",
  // Core 拒絕（已驗收 / 狀態已被別處推進）時的 409 文案，不回顯英文 message。
  "requester.jobDetail.acceptance.conflict":
    "這一單目前無法在這裡驗收，重新整理後查看最新狀態。",
  // Grab 前的改價與取消（#394）：入口只對 open 的單顯示。
  "requester.jobDetail.manage.title": "改價或取消",
  "requester.jobDetail.changePrice.label": "新的工單價格",
  "requester.jobDetail.changePrice.submit": "更新價格",
  // 路由層自有的兩個改價欄位錯誤碼（#394）：parsePrice 的錯誤碼復用
  // requester.postJob.error.*，這兩個鍵是本頁自己的。
  "requester.jobDetail.changePrice.error.priceUnchanged":
    "新價格與目前價格相同。",
  "requester.jobDetail.changePrice.error.priceIncreaseUnavailable":
    "線上付款尚未開放，暫時不能加價；可以降價或取消工單。",
  "requester.jobDetail.cancelJob.submit": "取消工單",
  "requester.jobDetail.cancelJob.confirmTitle": "取消這一單",
  // 確認框正文：下面跟 Job 價格與 Service Fee 兩行金額（分開展示，ADR 0004）。
  "requester.jobDetail.cancelJob.refundBody": "取消後將退還這一單已支付的金額：",
  // 取消後的退款金額區標題。
  "requester.jobDetail.refund.title": "已退款",
  // 改價 / 取消撞上狀態變化（409）的衝突文案；驗收的見 acceptance.conflict。
  "requester.jobDetail.editConflict":
    "這一單的狀態已變化，無法在這裡改價或取消，重新整理後查看最新狀態。",
  // 待批准 / 已回應的 Variation 區（#602）：追加金額與追加的平台服務費
  // 分開展示（ADR 0004 第 4 條），不合併成一個數。
  "requester.jobDetail.variation.title": "Worker 提出的 Variation",
  "requester.jobDetail.variation.amountLabel": "追加金額",
  "requester.jobDetail.variation.noteLabel": "追加說明",
  "requester.jobDetail.variation.serviceFeeLabel": "追加的平台服務費",
  // 批准後的兩行（在價格明細下方，無總計行）。
  "requester.jobDetail.variation.approvedAmountLabel": "已批准的追加金額",
  "requester.jobDetail.variation.approve": "批准",
  "requester.jobDetail.variation.reject": "拒絕",
  "requester.jobDetail.variation.approvedSection":
    "已批准的 Variation（另行扣款，不含在上方合計中）",
  "requester.jobDetail.variation.rejected": "已拒絕",
  // 批准 / 拒絕撞上狀態變化（409）的衝突文案（含滿 2 小時視為已拒絕）。
  "requester.jobDetail.variation.conflict":
    "這條 Variation 已無法在這裡回應，重新整理後查看最新狀態。",
};

export default zhTW;
