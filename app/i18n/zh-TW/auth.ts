// 繁體中文字典，/login 的鍵（auth.*），與 en/auth.ts 的鍵集合一致
//（Record<keyof typeof enAuth, string> 強制齊全；en 全量鍵在 index.ts 合併處校驗）。
// 台灣用字與說法（登入、帳號、驗證碼等）；領域術語沿用 zh-CN 譯名的繁體。
import enAuth from "../en/auth";

const zhTW: Record<keyof typeof enAuth, string> = {
  "auth.login.metaTitle": "登入 · Labors",
  "auth.login.title": "登入",
  "auth.login.description": "用手機號碼登入 Labors，發佈工單或搶單。",
  "auth.phone.label": "手機號碼",
  "auth.phone.help": "紐西蘭手機號碼，如 021 000 0002",
  "auth.requestCode.submit": "取得驗證碼",
  "auth.code.title": "輸入驗證碼",
  "auth.code.sentTo": "輸入傳送到以下手機號碼的 6 位驗證碼",
  "auth.code.devHint": "開發環境：驗證碼會列印在伺服器日誌裡（grep \"[sms]\"）。",
  "auth.code.submit": "登入",
  "auth.code.changePhone": "換一個手機號碼",
  "auth.role.title": "選擇你的角色",
  "auth.role.description": "這個手機號碼還沒註冊，你想怎麼使用 Labors？",
  "auth.role.requester": "發單方——發佈一口價工單",
  "auth.role.worker": "工人——搶單並完成工單",
  "auth.error.invalid_phone": "請輸入合法的手機號碼，如 021 000 0002。",
  "auth.error.too_soon": "驗證碼剛發過，請等 1 分鐘再取得。",
  "auth.error.no_challenge": "找不到驗證碼，請重新取得。",
  "auth.error.expired": "驗證碼已過期，請重新取得。",
  "auth.error.too_many_attempts": "嘗試次數過多，請重新取得驗證碼。",
  "auth.error.wrong_code": "驗證碼不正確，請檢查後再試。",
  "auth.error.role_not_allowed": "這個角色不能自助註冊。",
};

export default zhTW;
