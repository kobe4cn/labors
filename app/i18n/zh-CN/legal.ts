// 简体中文字典，与 en/legal.ts 的键集合一致
//（Record<keyof typeof enLegal, string> 强制齐全；en 全量键在 index.ts 合并处校验）。
// 法务页面的长正文不在字典里，来自 app/legal（见 app/legal/index.ts）。
import enLegal from "../en/legal";

const zhCN: Record<keyof typeof enLegal, string> = {
  "legal.privacy.metaTitle": "隐私政策 · Labors",
  "legal.privacy.metaDescription": "Labors 如何收集、使用和保护你的个人信息。",
  "legal.terms.metaTitle": "服务条款 · Labors",
  "legal.terms.metaDescription": "在 Labors 发布工单或抢单需要遵守的条款。",
  "legal.updated": "更新日期",
  "legal.draftBanner.title": "待律师定稿",
  "legal.draftBanner.body": "当前文案是占位草稿，上线前会替换为律师审定的正式版本。",
  // 入口链接文字（#1718 接线用）；zh-CN 的书名号在同意文案的前后缀里。
  "legal.link.privacy": "隐私政策",
  "legal.link.terms": "服务条款",
  "legal.login.agreePrefix": "继续即表示同意《",
  "legal.login.agreeMiddle": "》和《",
  "legal.login.agreeSuffix": "》。",
};

export default zhCN;
