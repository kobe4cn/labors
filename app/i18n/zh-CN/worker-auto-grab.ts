// 简体中文字典，Worker Auto-Grab Rule 页的键（worker.autoGrab.*）与
// 「我的」页入口链接（worker.me.autoGrabLink），与 en/worker-auto-grab.ts
// 的键集合一致（Record 强制齐全）。术语按 GLOSSARY 与 app/i18n/terms.ts：
// Auto-Grab Rule 与 Category 保留英文（terms.ts ZH_CN_KEPT_ENGLISH）。
import enWorkerAutoGrab from "../en/worker-auto-grab";

const zhCN: Record<keyof typeof enWorkerAutoGrab, string> = {
  "worker.me.autoGrabLink": "Auto-Grab Rule",
  "worker.autoGrab.metaTitle": "Auto-Grab Rule · Worko",
  "worker.autoGrab.title": "Auto-Grab Rule",
  "worker.autoGrab.description": "设置系统替你自动抢开放工单的条件。",
  // 地区条件
  "worker.autoGrab.section.area": "地区",
  "worker.autoGrab.areaMode.serviceArea": "接单范围",
  "worker.autoGrab.areaMode.serviceAreaHelp":
    "与你的接单范围匹配（{suburb} 周围 {radius} 公里内）的工单参与自动抢单。",
  "worker.autoGrab.areaMode.maxDistance": "最大距离",
  "worker.autoGrab.field.maxDistanceKm": "最大距离（公里）",
  "worker.autoGrab.areaMode.serviceAreaMissing":
    "还没有接单范围：先到「我的」页设置，设置前地区条件匹配不到工单。",
  // 工作内容
  "worker.autoGrab.section.categories": "Category",
  "worker.autoGrab.section.categoriesHelp":
    "只列出你已获资格的 Category，至少选一个。",
  // 最低价格
  "worker.autoGrab.field.minPrice": "最低工单价格（NZ$）",
  "worker.autoGrab.field.minPriceHelp": "低于这个价格的工单不会自动抢。",
  // 可接单时段
  "worker.autoGrab.section.schedule": "可接单时段",
  "worker.autoGrab.field.days": "星期",
  "worker.autoGrab.day.0": "周日",
  "worker.autoGrab.day.1": "周一",
  "worker.autoGrab.day.2": "周二",
  "worker.autoGrab.day.3": "周三",
  "worker.autoGrab.day.4": "周四",
  "worker.autoGrab.day.5": "周五",
  "worker.autoGrab.day.6": "周六",
  "worker.autoGrab.field.startTime": "开始时间",
  "worker.autoGrab.field.endTime": "结束时间",
  "worker.autoGrab.field.timeHelp": "24 小时制 HH:MM，新西兰本地时间。",
  // 时段模式（#3114）：跟随可工作时间（Availability）或自定义每周时段。
  "worker.autoGrab.slotMode.follow": "跟随我的可工作时间",
  "worker.autoGrab.slotMode.custom": "自定义",
  "worker.autoGrab.slotMode.edit": "修改",
  "worker.autoGrab.slotMode.followMissing":
    "你还没设置可工作时间，跟随时不限时段",
  // 摘要里同一天多段之间的分隔符。
  "worker.autoGrab.slotMode.summaryJoiner": "、",
  // 与平台上限的关系
  "worker.autoGrab.field.dailyCap": "每天自动抢单上限",
  "worker.autoGrab.field.dailyCapHelp": "每天最多自动抢这么多单；平台上限是 {cap}。",
  // 平台上限调严后（库里规则的原设置高于平台值，#3310）：输入框按生效值
  // 显示，帮助文字标注原设置。
  "worker.autoGrab.field.dailyCapClamped":
    "平台上限已调为 {cap}，你原来设置的 {saved} 现按 {cap} 生效。",
  "worker.autoGrab.field.minIntervalMinutes": "两单最低间隔（分钟）",
  "worker.autoGrab.field.minIntervalHelp":
    "两单自动抢单至少间隔这么多分钟；平台最低值是 {minutes}。",
  // 保存
  "worker.autoGrab.save": "保存",
  "worker.autoGrab.saving": "保存中…",
  "worker.autoGrab.saved": "Auto-Grab Rule 已保存。",
  // 启停开关与资格（#1908）。newcomer 沿用「新人」（zh-CN/worker.ts），
  // Tier、Reliability、Auto-Grab Rule 保留英文，不写「档位」。
  "worker.autoGrab.section.enable": "启用",
  "worker.autoGrab.enabled": "启用 Auto-Grab Rule",
  "worker.autoGrab.ineligible.newcomer":
    "新人还不能启用自动抢单：先完成工单升到更高的 Tier。",
  "worker.autoGrab.ineligible.reliabilityLow":
    "你的 Reliability 低于平台门槛，暂时不能启用自动抢单。",
  // 「已暂停」：规则启用但资格不足，实时算出、不存字段（#1113 decided）。
  "worker.autoGrab.paused.title": "已暂停",
  "worker.autoGrab.paused.newcomer":
    "规则已启用，但已暂停：你的 Tier 还是新人。升到更高的 Tier 后会自动恢复生效。",
  "worker.autoGrab.paused.reliabilityLow":
    "规则已启用，但已暂停：你的 Reliability 是 {score}，低于门槛 {min}。Reliability 回到门槛后会自动恢复生效。",
  // 逐项错误文案（错误码见 app/worker/auto-grab-rule-form.ts）
  "worker.autoGrab.error.invalid": "输入不合法。",
  "worker.autoGrab.error.aboveCap": "每天上限不能超过平台上限。",
  "worker.autoGrab.error.belowMin": "间隔不能低于平台最低值。",
  "worker.autoGrab.error.notQualified": "只能选你已获资格的 Category。",
  "worker.autoGrab.error.startNotBeforeEnd": "结束时间必须晚于开始时间。",
  "worker.autoGrab.error.negative": "最低价格不能是负数。",
  // dailyCap 专用（0 与负整数同码）：写明下界 1 与平台上限（#3310）。
  "worker.autoGrab.error.dailyCapOutOfRange": "每天上限需为 1 到 {cap} 的整数。",
  "worker.autoGrab.error.outOfRange": "超出允许的范围。",
  "worker.autoGrab.error.notEligible": "资格不足时不能启用 Auto-Grab Rule。",
};

export default zhCN;
