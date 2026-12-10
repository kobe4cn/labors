// 简体中文字典，Category 名称与字段的键（category.*），与 en/category.ts 的键集合
// 一致（Record<keyof typeof enCategory, string> 强制齐全；全量键在 index.ts 合并处校验）。
import enCategory from "../en/category";

const zhCN: Record<keyof typeof enCategory, string> = {
  // 15 个预置 Category 的中文名（#8 的决定：名称只存字典，按 id 取）
  "category.name.delivery": "送货 / 取货",
  "category.name.moving": "搬运 / 搬家",
  "category.name.rubbish-removal": "垃圾清运",
  "category.name.house-cleaning": "日常保洁",
  "category.name.end-of-tenancy-cleaning": "退租深度清洁",
  "category.name.carpet-cleaning": "地毯清洗",
  "category.name.exterior-washing": "外墙 / 高压 / 窗户清洗",
  "category.name.gardening": "园艺 / 割草 / 除草",
  "category.name.general-repair": "一般维修",
  "category.name.assembly-install": "家具组装 / 家电安装",
  "category.name.painting": "油漆 / 补墙",
  "category.name.locksmith": "开锁 / 换锁",
  "category.name.plumbing": "水暖",
  "category.name.electrical": "电",
  "category.name.gasfitting": "燃气",
  "category.unknown": "未知 Category",
  // 发布页 Category 字段与运营后台；Category 按术语表当专有词，同 Requester
  "category.field.label": "Category",
  "category.field.placeholder": "选择 Category",
  "category.error.required": "请选择 Category。",
  "category.error.unavailable": "该 Category 已下架。",
  "category.status.active": "启用中",
  "category.status.inactive": "已停用",
};

export default zhCN;
