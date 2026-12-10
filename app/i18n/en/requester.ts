// English dictionary, keys for Requester pages (requester.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "requester.shell.navLabel": "Requester main navigation",
  "requester.shell.mobileNavLabel": "Requester mobile navigation",
  "requester.jobs.metaTitle": "My jobs · Labors",
  "requester.jobs.title": "My jobs",
  "requester.jobs.description": "Everything you have posted, newest first.",
  "requester.jobs.column.title": "Title",
  "requester.jobs.column.status": "Status",
  "requester.jobs.empty.title": "No jobs yet",
  "requester.jobs.empty.description":
    "Post your first job and workers can grab it.",
  // 发布工单页（#168）
  "requester.postJob.metaTitle": "Post a job · Labors",
  "requester.postJob.title": "Post a job",
  "requester.postJob.description":
    "Set a fixed price and time window — first worker to grab it gets the job.",
  "requester.postJob.section.content": "About the job",
  "requester.postJob.section.schedule": "Time & place",
  "requester.postJob.section.price": "Price",
  "requester.postJob.field.title": "Job title",
  "requester.postJob.field.description": "Description",
  "requester.postJob.field.price": "Job price",
  "requester.postJob.field.price.help":
    "The worker receives this amount. The Service Fee is charged on top.",
  "requester.postJob.field.date": "Date",
  "requester.postJob.field.date.help": "Times are in New Zealand local time.",
  "requester.postJob.field.start": "Start time",
  "requester.postJob.field.end": "End time",
  "requester.postJob.submit": "Confirm and pay",
  "requester.postJob.testPayment.title": "Test payment",
  "requester.postJob.testPayment.body":
    "This is a test payment — no real money will be charged.",
  // 真实支付网关接入前（#5）生产环境隐藏支付入口（打回 3）
  "requester.postJob.paymentsUnavailable.title":
    "Online payments are not available yet",
  "requester.postJob.paymentsUnavailable.body":
    "Online payment hasn't launched yet — you'll be able to post jobs with payment once it goes live.",
  "requester.postJob.error.required": "This field is required.",
  "requester.postJob.error.invalidPrice": "Enter a valid amount, e.g. 150 or 150.50.",
  // 表单长度上限与价格 0 的字段错误（#170）；不回显用户输入。
  "requester.postJob.error.tooLong": "This is too long.",
  "requester.postJob.error.priceNotPositive":
    "The job price must be more than NZ$0.",
  "requester.postJob.error.priceTooHigh":
    "Enter a job price of NZ$1,000,000 or less.",
  "requester.postJob.error.invalidCharacters":
    "This field contains invisible or unrecognised characters.",
  "requester.postJob.error.invalidDate": "Enter a valid date (YYYY-MM-DD).",
  "requester.postJob.error.invalidTime": "Enter a valid time (HH:MM).",
  // Core 拒绝发布的时间窗口错误（#225）：规则在 Core，文案在这里。
  "requester.postJob.error.startInPast": "The start time must not be in the past.",
  "requester.postJob.error.startTooFar":
    "The start time must be within 60 days of posting.",
  "requester.postJob.error.endNotAfterStart":
    "The end time must be after the start time.",
  // Core 拒绝发布的 Category 错误（#265）：路由暂不传 categoryId，文案先备好（#178 用）。
  "requester.postJob.error.categoryUnavailable":
    "Please choose an available category.",
  "requester.jobDetail.metaTitle": "Job details · Labors",
  "requester.jobDetail.descriptionTitle": "Description",
  "requester.jobDetail.backToList": "Back to my jobs",
} as const;
