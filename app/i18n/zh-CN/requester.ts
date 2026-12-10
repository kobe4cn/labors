// 简体中文字典，Requester 页面的键（requester.*），与 en/requester.ts 的键集合
// 一致（Record<keyof typeof enRequester, string> 强制齐全；全量键在 index.ts 合并处校验）。
import enRequester from "../en/requester";

const zhCN: Record<keyof typeof enRequester, string> = {
  "requester.shell.navLabel": "Requester 主导航",
  "requester.shell.mobileNavLabel": "Requester 手机导航",
  "requester.jobs.metaTitle": "我的工单 · Labors",
  "requester.jobs.title": "我的工单",
  "requester.jobs.description": "你发布的所有工单，最新的在最前面。",
  "requester.jobs.column.title": "标题",
  "requester.jobs.column.status": "状态",
  "requester.jobs.empty.title": "还没有工单",
  "requester.jobs.empty.description": "发布第一单，工人就可以抢单。",
  // 发布工单页（#168）
  "requester.postJob.metaTitle": "发布工单 · Labors",
  "requester.postJob.title": "发布工单",
  "requester.postJob.description":
    "定好一口价和时间窗口——先抢单的工人拿到这一单。",
  "requester.postJob.section.content": "工单内容",
  "requester.postJob.section.schedule": "时间与地点",
  "requester.postJob.section.price": "价格",
  "requester.postJob.field.title": "工单标题",
  "requester.postJob.field.description": "工单描述",
  "requester.postJob.field.price": "工单价格",
  "requester.postJob.field.price.help":
    "工人拿到这笔金额，平台服务费在此之上另收。",
  "requester.postJob.field.date": "日期",
  "requester.postJob.field.date.help": "时间均为新西兰本地时间。",
  "requester.postJob.field.start": "开始时间",
  "requester.postJob.field.end": "结束时间",
  "requester.postJob.submit": "确认并付款",
  "requester.postJob.testPayment.title": "测试支付",
  "requester.postJob.testPayment.body": "测试支付，不会真实扣款。",
  // 真实支付网关接入前（#5）生产环境隐藏支付入口（打回 3）
  "requester.postJob.paymentsUnavailable.title": "在线支付尚未开放",
  "requester.postJob.paymentsUnavailable.body":
    "在线支付功能尚未上线，上线后即可在这里发布带付款的工单。",
  "requester.postJob.error.required": "请填写这一项。",
  "requester.postJob.error.invalidPrice": "请输入有效金额，如 150 或 150.50。",
  // 表单长度上限与价格 0 的字段错误（#170）；不回显用户输入。
  "requester.postJob.error.tooLong": "内容太长了。",
  "requester.postJob.error.priceNotPositive": "工单价格必须大于 NZ$0。",
  "requester.postJob.error.priceTooHigh": "工单价格不能超过 NZ$1,000,000。",
  "requester.postJob.error.invalidCharacters": "这一项包含不可见或无法识别的字符。",
  "requester.postJob.error.invalidDate": "请输入有效日期（YYYY-MM-DD）。",
  "requester.postJob.error.invalidTime": "请输入有效时间（HH:MM）。",
  // Core 拒绝发布的时间窗口错误（#225）：规则在 Core，文案在这里。
  "requester.postJob.error.startInPast": "开始时间不能早于现在。",
  "requester.postJob.error.startTooFar": "开始时间不能晚于发布后 60 天。",
  "requester.postJob.error.endNotAfterStart": "结束时间必须晚于开始时间。",
  // Core 拒绝发布的 Category 错误（#265）：路由暂不传 categoryId，文案先备好（#178 用）。
  "requester.postJob.error.categoryUnavailable": "请选择一个可用的类别。",
  "requester.jobDetail.metaTitle": "工单详情 · Labors",
  "requester.jobDetail.descriptionTitle": "工单描述",
  "requester.jobDetail.backToList": "返回我的工单",
};

export default zhCN;
