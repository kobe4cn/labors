// 简体中文字典，「我的可工作时间」页的键（worker.availability.*）、「我
// 的」页入口链接（worker.me.availabilityLink）与抢单列表筛选文案
//（worker.jobs.onlyAvailable*，#3116 先放进字典），与
// en/worker-availability.ts 的键集合一致（Record 强制齐全）。术语按
// GLOSSARY 与 app/i18n/terms.ts：Availability 译「可工作时间」，不用
// Schedule、Shift、排班。
import enWorkerAvailability from "../en/worker-availability";

const zhCN: Record<keyof typeof enWorkerAvailability, string> = {
  "worker.me.availabilityLink": "我的可工作时间",
  "worker.availability.metaTitle": "我的可工作时间 · Worko",
  "worker.availability.title": "我的可工作时间",
  "worker.availability.description":
    "设置每周可工作的时间段，按新西兰本地时间。未设置时不限制。",
  "worker.availability.field.start": "开始",
  "worker.availability.field.end": "结束",
  "worker.availability.addSlot": "加一段",
  "worker.availability.remove": "删除",
  "worker.availability.save": "保存",
  "worker.availability.saving": "保存中…",
  "worker.availability.saved": "可工作时间已保存。",
  // 错误文案与 AVAILABILITY_ERROR（app/worker/availability-form.ts）的值一一对应。
  "worker.availability.error.order": "开始时间必须早于结束时间。",
  "worker.availability.error.overlap": "同一天的时间段不能重叠。",
  "worker.availability.error.tooMany": "一天最多 6 段时间。",
  "worker.availability.error.format": "请按 24 小时制 HH:MM 填写开始和结束时间。",
  // 临时不可用日期（#3112）：每次一条 Pacific/Auckland 本地日；错误文案
  // 与 UNAVAILABLE_DATE_ERROR（app/worker/unavailable-dates.ts）一一对应。
  "worker.availability.unavailable.title": "暂不接单的日期",
  "worker.availability.unavailable.description":
    "加入某一天完全不接单，比如本周六。已过去的日期会在下次保存时自动去掉。",
  "worker.availability.unavailable.date": "日期",
  "worker.availability.unavailable.add": "加入",
  "worker.availability.unavailable.empty":
    "还没有不可用日期——每个日期都按上面的每周时段接单。",
  "worker.availability.unavailable.error.format": "请输入真实存在的日期（YYYY-MM-DD）。",
  "worker.availability.unavailable.error.past": "该日期已过去，请选今天或以后的日期。",
  "worker.availability.unavailable.error.tooFar": "请选今天起 365 天以内的日期。",
  "worker.availability.unavailable.error.tooMany": "不可用日期最多 60 个。",
  "worker.jobs.onlyAvailable": "只看我有空的",
  // 工具行里开关 chip 的可见短文案（#3116 布局修正）：完整含义在上一条，
  // 作为 aria-label 与 title。
  "worker.jobs.onlyAvailableShort": "我有空",
  "worker.jobs.onlyAvailableNoSchedule":
    "你还没设置可工作时间，目前只隐藏与已接工单时间冲突的工单。",
  "worker.jobs.onlyAvailableEmpty": "目前没有符合你可工作时间的工单。",
};

export default zhCN;
