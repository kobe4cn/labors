// English dictionary, keys for the Worker Auto-Grab Rule page
// (worker.autoGrab.*) plus the "My" page entry link (worker.me.autoGrabLink).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "worker.me.autoGrabLink": "Auto-Grab Rule",
  "worker.autoGrab.metaTitle": "Auto-Grab Rule · Labors",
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
    "Only Categories you are qualified for are listed. Grab nothing automatically when none is selected.",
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
    "24-hour HH:MM, Pacific/Auckland local time.",
  // 与平台上限的关系
  "worker.autoGrab.field.dailyCap": "Daily auto-grab cap",
  "worker.autoGrab.field.dailyCapHelp":
    "At most this many auto-grabs per day; the platform limit is {cap}.",
  "worker.autoGrab.field.minIntervalMinutes":
    "Minimum interval between auto-grabs (minutes)",
  "worker.autoGrab.field.minIntervalHelp":
    "At least this many minutes between two auto-grabs; the platform minimum is {minutes}.",
  // 保存
  "worker.autoGrab.save": "Save",
  "worker.autoGrab.saving": "Saving…",
  "worker.autoGrab.saved": "Auto-Grab Rule saved.",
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
  "worker.autoGrab.error.outOfRange": "This value is outside the allowed range.",
};
