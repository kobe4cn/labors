// 繁體中文字典，與 en/error.ts 的鍵集合一致（Record<keyof typeof enError, string> 強制齊全）。
// 403 / 404 / 500 正式錯誤頁（#154）；領域術語沿用 zh-CN 譯名的繁體。
import enError from "../en/error";

const zhTW: Record<keyof typeof enError, string> = {
  "error.403.title": "沒有權限瀏覽這個頁面",
  "error.403.body": "如果你認為這是誤判，請聯絡平台客服。",
  "error.404.title": "頁面不存在",
  "error.404.body": "你要瀏覽的頁面不存在或已被移動。",
  // 404 以外的 4xx（405 等）：請求本身處理不了，不是權限、也不是頁面不存在。
  "error.4xx.title": "無法處理這個請求",
  "error.4xx.body": "這種請求方式或網址不受支援。",
  "error.500.title": "出錯了",
  "error.500.body": "服務出了點問題，請稍後再試。",
  "error.backHome": "回到首頁",
};

export default zhTW;
