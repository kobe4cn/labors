// 繁體中文字典，Operator 營運後台的鍵（operator.*），與 en/operator.ts 的
// 鍵集合一致（Record<keyof typeof enOperator, string> 強制齊全）。
// Call-out Fee、Service Fee 等術語沿用 zh-CN 譯名的繁體；Category 按術語表
// 當專有詞；一般介面用字按台灣慣例（儲存、建立、對帳等）。
import enOperator from "../en/operator";

const zhTW: Record<keyof typeof enOperator, string> = {
  "operator.shell.navLabel": "Operator 主導覽",
  "operator.user.operator-2": "營運 2",
  "operator.categories.metaTitle": "Category · Labors",
  "operator.categories.title": "Category",
  "operator.categories.description": "平台維護的 Job Category，按清單順序展示。",
  "operator.categories.column.name": "Category",
  "operator.categories.column.callOutFee": "Call-out Fee",
  "operator.categories.column.minPhotos": "最少照片",
  "operator.categories.column.warrantyDays": "質保期（天）",
  "operator.categories.column.serviceFee": "平台服務費",
  "operator.categories.column.evidenceType": "完工憑證",
  "operator.categories.column.priceGuide": "參考價",
  "operator.categories.column.status": "狀態",
  "operator.categories.column.edit": "操作",
  "operator.categories.empty": "還沒有 Category。",
  "operator.categories.edit": "編輯",
  // Category 編輯頁（#180）
  "operator.categoryEdit.metaTitle": "編輯 Category · Labors",
  "operator.categoryEdit.description":
    "修改只影響之後發佈的 Job；已發佈的 Job 仍按發佈時儲存的參數計算。",
  "operator.categoryEdit.section.parameters": "參數",
  "operator.categoryEdit.field.callOutFee": "Call-out Fee",
  "operator.categoryEdit.field.minPhotos": "最少照片",
  "operator.categoryEdit.field.priceGuideMin": "參考價（下限）",
  "operator.categoryEdit.field.priceGuideMax": "參考價（上限）",
  "operator.categoryEdit.field.priceGuideHelp": "兩端都留空表示該 Category 不設參考價。",
  "operator.categoryEdit.field.warrantyDays": "質保期（天）",
  "operator.categoryEdit.field.feePercent": "平台服務費（百分比）",
  "operator.categoryEdit.field.feeFixed": "平台服務費（固定額）",
  "operator.categoryEdit.field.evidenceType": "完工憑證",
  "operator.categoryEdit.save": "儲存修改",
  "operator.categoryEdit.saving": "儲存中…",
  // 停用 / 重新啟用（#337）：停用後不能用於發佈新 Job，已有 Job 不受影響。
  "operator.categoryEdit.section.status": "狀態",
  "operator.categoryEdit.statusHelp":
    "停用後不能再選該 Category 發佈新 Job；已發佈的 Job 不受影響。",
  "operator.categoryEdit.deactivate": "停用",
  "operator.categoryEdit.activate": "啟用",
  "operator.categoryEdit.error.invalid": "輸入不正確。",
  "operator.categoryEdit.error.outOfRange": "超出允許的範圍。",
  "operator.categoryEdit.error.priceGuideIncomplete": "區間要兩端都填，或兩端都留空。",
  "operator.categoryEdit.error.priceGuideOrder": "下限不能高於上限。",
  // Category 新增頁（#364）。參數欄位的標籤和錯誤碼復用
  // operator.categoryEdit.*；Category 按術語表保留英文。
  "operator.categoryNew.metaTitle": "新增 Category · Labors",
  "operator.categoryNew.title": "新增 Category",
  "operator.categoryNew.description":
    "新建的 Category 立即啟用並排在現有 Category 最後，發佈 Job 時馬上可以選中。",
  "operator.categoryNew.section.identity": "識別",
  "operator.categoryNew.field.id": "Key（id）",
  "operator.categoryNew.field.idHelp":
    "小寫字母、數字和連字號，最多 64 個字元；用作頁面網址的一部分，建立後不能改。",
  "operator.categoryNew.field.nameEn": "名稱（英文）",
  "operator.categoryNew.field.nameZhCn": "名稱（簡體中文）",
  "operator.categoryNew.field.nameHelp": "至少填一種語言。",
  "operator.categoryNew.create": "建立 Category",
  "operator.categoryNew.creating": "建立中…",
  "operator.categoryNew.error.invalid":
    "只能用小寫字母、數字和連字號（最多 64 個字元）。",
  "operator.categoryNew.error.reserved": "這個 key 是保留字。",
  "operator.categoryNew.error.duplicate": "這個 id 已經存在。",
  "operator.categoryNew.error.nameRequired": "至少填一種語言的名稱。",
  "operator.categoryNew.error.nameInvalid": "名稱含有不被支援的字元。",
  "operator.categoryNew.error.nameTooLong": "名稱不能超過 80 個字元。",
  // Credential 類型維護頁（#493，Credential 2/11）：列表、新增表單與
  // 啟用 / 停用按鈕；導覽入口由 #14 的最後一張子票接上。
  "operator.credentialTypes.metaTitle": "Credential 類型 · Labors",
  "operator.credentialTypes.title": "Credential 類型",
  "operator.credentialTypes.description":
    "維護 Worker 可以持有的 Credential 類型；停用只是不再被新使用，不會刪除。",
  "operator.credentialTypes.column.id": "Key（id）",
  "operator.credentialTypes.column.nameEn": "名稱（英文）",
  "operator.credentialTypes.column.nameZhCn": "名稱（簡體中文）",
  "operator.credentialTypes.column.status": "狀態",
  "operator.credentialTypes.column.actions": "操作",
  "operator.credentialTypes.empty": "還沒有 Credential 類型。",
  "operator.credentialTypes.section.new": "新增 Credential 類型",
  "operator.credentialTypes.field.id": "Key（id）",
  "operator.credentialTypes.field.idHelp":
    "小寫字母、數字和連字號，最多 64 個字元；用於引用該類型，建立後不能改。",
  "operator.credentialTypes.field.nameEn": "名稱（英文）",
  "operator.credentialTypes.field.nameZhCn": "名稱（簡體中文）",
  "operator.credentialTypes.field.nameHelp": "兩種語言都要填。",
  "operator.credentialTypes.create": "新增類型",
  "operator.credentialTypes.creating": "新增中…",
  "operator.credentialTypes.deactivate": "停用",
  "operator.credentialTypes.activate": "啟用",
  "operator.credentialTypes.error.invalid":
    "只能用小寫字母、數字和連字號（最多 64 個字元）。",
  "operator.credentialTypes.error.reserved": "這個 key 是保留字。",
  "operator.credentialTypes.error.duplicate": "這個 id 已經存在。",
  "operator.credentialTypes.error.nameRequired": "兩種語言的名稱都要填。",
  "operator.credentialTypes.error.nameInvalid": "名稱含有不被支援的字元。",
  "operator.credentialTypes.error.nameTooLong": "名稱不能超過 80 個字元。",
  // Credential 審核佇列（#497，Credential 6/11）：待審核申請，通過要填
  // 到期日，駁回不填；導覽入口由 #14 的最後一張子票接上。
  "operator.credentials.metaTitle": "資質審核 · Labors",
  "operator.credentials.title": "資質審核",
  "operator.credentials.description":
    "Worker 提交的待審核資質申請，按提交時間從早到晚排。",
  "operator.credentials.typesLink": "資質類型",
  "operator.credentials.column.worker": "Worker",
  "operator.credentials.column.type": "資質",
  "operator.credentials.column.licence": "執照號",
  "operator.credentials.column.submittedAt": "提交時間",
  "operator.credentials.column.photo": "照片",
  "operator.credentials.field.expiry": "到期日",
  "operator.credentials.field.expiryHelp":
    "格式 YYYY-MM-DD，按紐西蘭日期理解，當天整天有效。",
  "operator.credentials.approve": "通過",
  "operator.credentials.approving": "通過中…",
  "operator.credentials.reject": "駁回",
  "operator.credentials.rejecting": "駁回中…",
  "operator.credentials.empty": "沒有待審核的申請。",
  "operator.credentials.emptyDescription": "新的申請會出現在這裡等待審核。",
  "operator.credentials.error.expiryInvalid":
    "請填晚於今天的日期，格式 YYYY-MM-DD。",
  "operator.credentials.error.notPending": "這條申請已經被審核過了。",
  "operator.credentials.error.notFound": "這條申請已經不存在。",
  "operator.evidence.pickup-delivery": "取貨 + 送到照片",
  "operator.evidence.before-after": "前後對比照片",
  // Tier 規則頁（#603，Rating、Tier 與 Grab 限制 6a/11）：表單解析在
  // app/operator/tier-form.ts，頁面與路由在後一張子票，這裡只加文案；
  // navLink 給 #485（Operator 外殼導覽）用。
  "operator.tiers.metaTitle": "Tier 規則 · Labors",
  "operator.tiers.title": "Tier 規則",
  "operator.tiers.description":
    "設定四個 Worker 檔位各自的晉升條件與同時進行 Assignment 上限。",
  "operator.tiers.navLink": "Tier 規則",
  "operator.tiers.tier.newcomer": "新人",
  "operator.tiers.tier.skilled": "熟練",
  "operator.tiers.tier.senior": "資深",
  "operator.tiers.tier.certified": "認證",
  "operator.tiers.column.minCompletedJobs": "最少完成單數",
  "operator.tiers.column.minAverageRating": "最低平均分",
  "operator.tiers.column.requiresCredential": "是否要求 Credential",
  "operator.tiers.column.maxConcurrentAssignments": "同時進行 Assignment 上限",
  "operator.tiers.field.minAverageRatingHelp": "留空表示該檔不看平均分。",
  "operator.tiers.error.invalid": "輸入不正確。",
  "operator.tiers.error.outOfRange": "超出允許的範圍。",
  "operator.tiers.error.notMonotonic": "高一檔的門檻不能低於低一檔。",
  // 打款頁 1/3（#374）：統計卡、歷史表格與財務門禁；批次抽屜在後續子票。
  // 2/3（#375）加執行按鈕、確認彈窗與閘道未接入提示。
  "operator.payouts.metaTitle": "打款與對帳 · Labors",
  "operator.payouts.title": "打款與對帳",
  "operator.payouts.description":
    "把所有已驗收、未打款的工單價格一次打給對應 Worker。",
  "operator.payouts.testMode": "測試打款",
  "operator.payouts.stat.payableTotal": "待打款總額",
  "operator.payouts.stat.workerCount": "待打款 Worker",
  "operator.payouts.stat.lastPayoutAt": "上次打款",
  "operator.payouts.placeholder": "—",
  "operator.payouts.history.title": "打款歷史",
  "operator.payouts.column.time": "時間",
  "operator.payouts.column.runBy": "執行人",
  "operator.payouts.column.workers": "Worker 數",
  "operator.payouts.column.total": "總金額",
  "operator.payouts.empty": "還沒有打款紀錄",
  "operator.payouts.emptyDescription": "這裡會列出每次打款的時間和金額。",
  // 執行打款（#375）：按鈕、二次確認彈窗與 action 錯誤提示。彈窗和確認
  // 按鈕顯示實付金額（扣除 Recovery 後，等於批次合計，#375 人工決定 2）；
  // 有扣回時彈窗另列應付與扣回。
  "operator.payouts.run": "執行打款",
  "operator.payouts.runLoading": "打款中…",
  "operator.payouts.nothingToPay": "還沒有待打款餘額。",
  "operator.payouts.confirm.title": "確認打款",
  "operator.payouts.confirm.workers": "打款 Worker：",
  "operator.payouts.confirm.payableTotal": "應付總額：",
  "operator.payouts.confirm.recoveredTotal": "扣回 Recovery：",
  "operator.payouts.confirm.payPrefix": "實付總額：",
  "operator.payouts.confirm.buttonPrefix": "確認打款 ",
  "operator.payouts.paymentsUnavailable.title": "打款暫未開放",
  "operator.payouts.paymentsUnavailable.body":
    "支付閘道尚未接入，暫不能執行打款。",
  "operator.payouts.error.paymentsUnavailable":
    "支付閘道不可用，本次打款未執行。",
  "operator.payouts.error.nothingToPay":
    "目前沒有待打款餘額，可能已有人完成了本次打款，請重新整理查看最新批次。",
  "operator.payouts.error.payoutFailed": "打款失敗，請查看日誌後重試。",
  // 批次抽屜（#376）：按 Worker 的實付金額；合計只算實付（本票 decided
  // 評論），與歷史行的「總金額」一致。關閉按鈕復用 common.ui.close。
  "operator.payouts.drawer.title": "打款明細",
  "operator.payouts.drawer.column.worker": "工人",
  "operator.payouts.drawer.column.paid": "實付",
  "operator.payouts.drawer.column.recovered": "扣回",
  "operator.payouts.drawer.total": "實付合計",
  // 側欄品牌旁的小標籤（#573）：外殼只展示傳入的文字。
  "operator.shell.badge": "營運",
};

export default zhTW;
