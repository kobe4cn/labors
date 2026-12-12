// 繁體中文字典，Assignment 評分（#589）的鍵（worker.assignment.rating.*），
// 與 en/rating.ts 的鍵集合一致（Record<keyof typeof enRating, string>
// 強制齊全；全量鍵在 index.ts 合併處校驗）。「發單方」是 Requester 的
// 統一譯名（GLOSSARY / common.role.requester）。
import enRating from "../en/rating";

const zhTW: Record<keyof typeof enRating, string> = {
  "worker.assignment.rating.title": "給發單方評分",
  "worker.assignment.rating.submit": "提交評分",
  "worker.assignment.rating.rated": "已評分",
  "worker.assignment.rating.error.invalid": "請選擇 1–5 的分數。",
};

export default zhTW;
