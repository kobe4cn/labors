// 繁體中文字典，Category 名稱與欄位的鍵（category.*），與 en/category.ts 的
// 鍵集合一致（Record<keyof typeof enCategory, string> 強制齊全；全量鍵在
// index.ts 合併處校驗）。名稱沿用 zh-CN 譯名（#8 的決定）的繁體；
// Category 按術語表當專有詞，同 Requester。
import enCategory from "../en/category";

const zhTW: Record<keyof typeof enCategory, string> = {
  // 15 個預設 Category 的中文名（#8 的決定：名稱只存字典，按 id 取）
  "category.name.delivery": "送貨 / 取貨",
  "category.name.moving": "搬運 / 搬家",
  "category.name.rubbish-removal": "垃圾清運",
  "category.name.house-cleaning": "日常清潔",
  "category.name.end-of-tenancy-cleaning": "退租深度清潔",
  "category.name.carpet-cleaning": "地毯清洗",
  "category.name.exterior-washing": "外牆 / 高壓 / 窗戶清洗",
  "category.name.gardening": "園藝 / 割草 / 除草",
  "category.name.general-repair": "一般維修",
  "category.name.assembly-install": "傢俱組裝 / 家電安裝",
  "category.name.painting": "油漆 / 補牆",
  "category.name.locksmith": "開鎖 / 換鎖",
  "category.name.plumbing": "水暖",
  "category.name.electrical": "電",
  "category.name.gasfitting": "燃氣",
  "category.unknown": "未知 Category",
  // 發佈頁 Category 欄位與營運後台
  "category.field.label": "Category",
  "category.field.placeholder": "選擇 Category",
  "category.error.required": "請選擇 Category。",
  "category.error.unavailable": "該 Category 已下架。",
  "category.status.active": "啟用中",
  "category.status.inactive": "已停用",
};

export default zhTW;
