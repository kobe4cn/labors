// English dictionary, keys for the Worker Auto-Grab Rule page
// (worker.autoGrab.*) plus the "My" page entry link (worker.me.autoGrabLink).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "worker.me.autoGrabLink": "Auto-Grab Rule",
  "worker.autoGrab.metaTitle": "Auto-Grab Rule · Worko",
  "worker.autoGrab.title": "Auto-Grab Rule",
  "worker.autoGrab.description":
    "Set the conditions the system uses to grab open Jobs for you automatically.",
  // 地区条件
  "worker.autoGrab.section.area": "Area",
  "worker.autoGrab.areaMode.serviceArea": "Service area",
  "worker.autoGrab.areaMode.serviceAreaHelp":
    "Jobs within your Service Area ({radius} km of {suburb}) match.",
  "worker.autoGrab.areaMode.maxDistance": "Maximum distance",
  "worker.autoGrab.field.maxDistanceKm": "Maximum distance (km)",
  "worker.autoGrab.areaMode.serviceAreaMissing":
    "No Service Area yet: set it on the My page, until then no Job matches by area.",
  // 工作内容
  "worker.autoGrab.section.categories": "Categories",
  "worker.autoGrab.section.categoriesHelp":
    "Only Categories you are qualified for are listed. Select at least one.",
  // 最低价格
  "worker.autoGrab.field.minPrice": "Minimum Job price (NZ$)",
  "worker.autoGrab.field.minPriceHelp":
    "Jobs priced below this amount are not grabbed automatically.",
  // 可接单时段
  "worker.autoGrab.section.schedule": "Schedule",
  "worker.autoGrab.field.days": "Days of week",
  "worker.autoGrab.day.0": "Sunday",
  "worker.autoGrab.day.1": "Monday",
  "worker.autoGrab.day.2": "Tuesday",
  "worker.autoGrab.day.3": "Wednesday",
  "worker.autoGrab.day.4": "Thursday",
  "worker.autoGrab.day.5": "Friday",
  "worker.autoGrab.day.6": "Saturday",
  "worker.autoGrab.field.startTime": "Start time",
  "worker.autoGrab.field.endTime": "End time",
  "worker.autoGrab.field.timeHelp":
    "24-hour HH:MM, New Zealand local time.",
  // 时段模式（#3114）：跟随可工作时间（Availability）或自定义每周时段。
  "worker.autoGrab.slotMode.follow": "Follow my availability",
  "worker.autoGrab.slotMode.custom": "Custom",
  "worker.autoGrab.slotMode.edit": "Edit",
  "worker.autoGrab.slotMode.followMissing":
    "You haven't set your availability yet; while following, there is no time restriction.",
  // 摘要里同一天多段之间的分隔符（星期的时区口径见可工作时间设置页）。
  "worker.autoGrab.slotMode.summaryJoiner": ", ",
  // 与平台上限的关系
  "worker.autoGrab.field.dailyCap": "Daily auto-grab cap",
  "worker.autoGrab.field.dailyCapHelp":
    "At most this many auto-grabs per day; the platform limit is {cap}.",
  // 平台上限调严后（库里规则的原设置高于平台值，#3310）：输入框按生效值
  // 显示，帮助文字标注原设置。
  "worker.autoGrab.field.dailyCapClamped":
    "The platform limit is now {cap}; your previous setting of {saved} now applies as {cap}.",
  "worker.autoGrab.field.minIntervalMinutes":
    "Minimum interval between auto-grabs (minutes)",
  "worker.autoGrab.field.minIntervalHelp":
    "At least this many minutes between two auto-grabs; the platform minimum is {minutes}.",
  // 保存
  "worker.autoGrab.save": "Save",
  "worker.autoGrab.saving": "Saving…",
  "worker.autoGrab.saved": "Auto-Grab Rule saved.",
  // 启停开关与资格（#1908）
  "worker.autoGrab.section.enable": "Enable",
  "worker.autoGrab.enabled": "Enable Auto-Grab Rule",
  "worker.autoGrab.ineligible.newcomer":
    "Newcomers cannot enable Auto-Grab yet: complete Jobs to reach a higher tier first.",
  "worker.autoGrab.ineligible.reliabilityLow":
    "Your Reliability is below the platform threshold, so Auto-Grab cannot be enabled yet.",
  // 「已暂停」：规则启用但资格不足，实时算出、不存字段（#1113 decided）。
  "worker.autoGrab.paused.title": "Paused",
  "worker.autoGrab.paused.newcomer":
    "Your rule is enabled but paused: your tier is Newcomer. It takes effect again automatically once you reach a higher tier.",
  "worker.autoGrab.paused.reliabilityLow":
    "Your rule is enabled but paused: your Reliability is {score}, below the threshold of {min}. It takes effect again automatically once your Reliability recovers.",
  // 逐项错误文案（错误码见 app/worker/auto-grab-rule-form.ts）
  "worker.autoGrab.error.invalid": "Enter a valid value.",
  "worker.autoGrab.error.aboveCap":
    "The daily cap cannot exceed the platform limit.",
  "worker.autoGrab.error.belowMin":
    "The interval cannot be shorter than the platform minimum.",
  "worker.autoGrab.error.notQualified":
    "You can only select Categories you are qualified for.",
  "worker.autoGrab.error.startNotBeforeEnd":
    "The end time must be later than the start time.",
  "worker.autoGrab.error.negative": "The minimum price cannot be negative.",
  // dailyCap 专用（0 与负整数同码）：写明下界 1 与平台上限（#3310）。
  "worker.autoGrab.error.dailyCapOutOfRange":
    "Daily limit must be a whole number from 1 to {cap}.",
  "worker.autoGrab.error.outOfRange": "This value is outside the allowed range.",
  "worker.autoGrab.error.notEligible":
    "Auto-Grab cannot be enabled while you are not eligible.",
};
