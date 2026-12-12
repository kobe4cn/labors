// 简体中文字典，开放阶段时长配置页（#737）。键与 app/i18n/en/openPhases.ts
// 一致（zh-CN 的类型要求键和 en 相同）。领域用语按 GLOSSARY：Favorite
//（收藏）、Priority Window（发布后只对高等级 Worker 开放的一段时间，
// 与 Tier 规则页的「Tier」同样保留英文术语）。
const zhCN = {
  "operator.openPhases.metaTitle": "开放阶段 · Labors",
  "operator.openPhases.title": "开放阶段",
  "operator.openPhases.description":
    "设置新发布的 Job 先只对该 Requester 收藏的 Worker 开放多久、再只对高等级 Worker 开放多久，之后才对所有人公开。",
  "operator.openPhases.navLink": "开放阶段",
  "operator.openPhases.field.favorite": "Favorite 专属期（分钟）",
  "operator.openPhases.field.favoriteHelp":
    "Job 发布后的这段时间内，只有该 Requester 收藏的 Worker 可以抢单。",
  "operator.openPhases.field.priority": "Priority Window（分钟）",
  "operator.openPhases.field.priorityHelp":
    "Favorite 专属期过后的这段时间内，只有高等级 Worker 可以抢单。",
  "operator.openPhases.error.invalid": "输入不合法。",
  "operator.openPhases.error.outOfRange": "超出允许的范围。",
};

export default zhCN;