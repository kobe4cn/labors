// 英文字典，开放阶段时长配置页（#737，原 #15 的验收标准「阶段时长由
// Operator 配置」）：Operator 在 /operator/open-phases 查看、修改 Favorite
// 专属期与 Priority Window 的分钟数。用语按 GLOSSARY（Favorite、
// Priority Window），保存按钮复用 operator.categoryEdit.save / .saving
//（同 /operator/tiers 的 #604 决定：不为单页新增三语文案）。
// #1896 加 operator.openPhases.autoGrab.*：同一页的自动抢单平台参数
// （ADR 0014，字段与范围见 app/operator/auto-grab-form.ts）。
const en = {
  "operator.openPhases.metaTitle": "Open phases · Labors",
  "operator.openPhases.title": "Open phases",
  "operator.openPhases.description":
    "Sets how long a new Job stays open only to the requester's Favorite workers, and then to higher-tier workers, before it becomes open to everyone.",
  "operator.openPhases.navLink": "Open phases",
  "operator.openPhases.field.favorite":
    "Favorite-only period (minutes)",
  "operator.openPhases.field.favoriteHelp":
    "After a Job is posted, only the requester's Favorite workers can grab it for this many minutes.",
  "operator.openPhases.field.priority":
    "Priority Window (minutes)",
  "operator.openPhases.field.priorityHelp":
    "After the Favorite-only period, only higher-tier workers can grab the Job for this many minutes.",
  "operator.openPhases.error.invalid": "Enter a valid value.",
  "operator.openPhases.error.outOfRange":
    "This value is outside the allowed range.",
  "operator.openPhases.autoGrab.heading": "Auto-grab",
  "operator.openPhases.autoGrab.description":
    "Platform-wide limits for Auto-Grab Rule: how long each open phase stays open to manual grabs first, how many grabs the platform can auto-place per day, the minimum interval between them, and the Reliability a worker needs.",
  "operator.openPhases.autoGrab.field.manualGrabMinutes":
    "Manual grab period (minutes)",
  "operator.openPhases.autoGrab.field.dailyCap":
    "Daily auto-grab cap (grabs)",
  "operator.openPhases.autoGrab.field.minIntervalMinutes":
    "Minimum interval between auto-grabs (minutes)",
  "operator.openPhases.autoGrab.field.minReliability":
    "Reliability threshold (0–100)",
  "operator.openPhases.autoGrab.error.invalid": "Enter a valid value.",
  "operator.openPhases.autoGrab.error.outOfRange":
    "This value is outside the allowed range.",
  "operator.openPhases.autoGrab.saved": "Auto-grab settings saved.",
};

export default en;