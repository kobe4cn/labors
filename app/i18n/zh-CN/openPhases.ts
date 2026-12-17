// 简体中文字典，开放阶段时长配置页（#737）。键与 app/i18n/en/openPhases.ts
// 一致（zh-CN 的类型要求键和 en 相同）。领域用语按 GLOSSARY：Favorite
//（收藏）、Priority Window（发布后只对高等级工人开放的一段时间，
// 与 Tier 规则页的「Tier」同样保留英文术语）。#1896 加
// operator.openPhases.autoGrab.*：同一页的自动抢单平台参数（ADR 0014）。
const zhCN = {
  "operator.openPhases.metaTitle": "开放阶段 · Labors",
  "operator.openPhases.title": "开放阶段",
  "operator.openPhases.description":
    "设置新发布的工单先只对该发单方收藏的工人开放多久、再只对高等级工人开放多久，之后才对所有人公开。",
  "operator.openPhases.navLink": "开放阶段",
  "operator.openPhases.field.favorite": "Favorite 专属期（分钟）",
  "operator.openPhases.field.favoriteHelp":
    "工单发布后的这段时间内，只有该发单方收藏的工人可以抢单。",
  "operator.openPhases.field.priority": "Priority Window（分钟）",
  "operator.openPhases.field.priorityHelp":
    "Favorite 专属期过后的这段时间内，只有高等级工人可以抢单。",
  "operator.openPhases.error.invalid": "输入不合法。",
  "operator.openPhases.error.outOfRange": "超出允许的范围。",
  "operator.openPhases.autoGrab.heading": "自动抢单",
  "operator.openPhases.autoGrab.description":
    "Auto-Grab Rule 的平台上限：每个开放阶段先留给手动抢单多久、Worker 每天最多能设置自动抢多少单、两单之间至少间隔多久，以及启用需要的 Reliability 门槛。",
  "operator.openPhases.autoGrab.field.manualGrabMinutes":
    "手动抢单时长（分钟）",
  "operator.openPhases.autoGrab.field.dailyCap": "每天自动抢单上限（单）",
  "operator.openPhases.autoGrab.field.minIntervalMinutes":
    "两单最低间隔（分钟）",
  "operator.openPhases.autoGrab.field.minReliability":
    "Reliability 门槛（0–100）",
  "operator.openPhases.autoGrab.error.invalid": "输入不合法。",
  "operator.openPhases.autoGrab.error.outOfRange": "超出允许的范围。",
  "operator.openPhases.autoGrab.saved": "自动抢单配置已保存。",
};

export default zhCN;