// English dictionary, keys for Requester pages (requester.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "requester.shell.navLabel": "Requester main navigation",
  "requester.shell.mobileNavLabel": "Requester mobile navigation",
  "requester.jobs.metaTitle": "My jobs · Worko",
  "requester.jobs.title": "My jobs",
  // 列表含同一 Organization 其他 Member 发的单（#985、#1102），副标题不再
  // 只说「你发布的」：#1163 改成涵盖组织单的说法。
  "requester.jobs.description":
    "Jobs you and your Organizations have posted, newest first.",
  "requester.jobs.column.title": "Title",
  "requester.jobs.column.status": "Status",
  // Organization 名下的 Job 的名称列（#985，ADR 0007）。zh-CN 译名照
  // design-system/labors/MASTER.md 第 6 节译作「组织」。
  "requester.jobs.column.organization": "Organization",
  // 本人待付款的行回付款页的入口（#1482）：与详情页按钮、付款页的提交
  // 按钮同一个说法。
  "requester.jobs.payNow": "Pay now",
  "requester.jobs.empty.title": "No jobs yet",
  "requester.jobs.empty.description":
    "Post your first job and workers can grab it.",
  // Requester 视角的状态文案（#159）：open / grabbed / withdrawn 三个状态
  // 在 common.status.* 里是 Worker 视角的说法（Open / Grabbed /
  // Withdrawn），Requester 的列表与详情改用这三条；其余状态沿用
  // common.status.*（映射见 app/requester/status-label.ts）。
  "requester.status.open": "Waiting for a worker",
  "requester.status.grabbed": "Worker assigned",
  "requester.status.withdrawn": "Worker withdrew",
  // 以 Organization 名义发布、平台还在离线扣款的中间态（#2809）：不是
  // 「Awaiting payment」——那种单要本人去付款页付款，Organization 名义的
  // 单是平台向 Organization 绑定的付款方式扣款（ADR 0010），等 webhook。
  "requester.status.processingPayment": "Processing payment",
  // 付款回跳后 webhook 还没到、页面自动等待的中间态（#3406）：付款记录
  // 已成功但 Job 还没推进，状态签先换成这个，计满轮询上限回到
  // 「Awaiting payment」。
  "requester.status.confirmingPayment": "Confirming payment",
  // 已判 No-show 的 grabbed 单的详情页状态签（#2660）：Worker 是被
  // 规则判定的，不是主动退出，不再用 withdrawn 的「Worker withdrew」。
  "requester.status.noShow": "No-show",
  // 误判申诉成立后的状态签（#2734）：只在 Job 仍是 grabbed（cancelNoShow
  // 成立）时替换 No-show 状态签；Job 已取消 / 重新放出成 open 时照旧
  // 显示 Job 状态（#2734 的 sandcastle:decided 选 A）。
  "requester.status.noShowOverturned": "No-show overturned (appeal upheld)",
  // 发布工单页（#168）
  "requester.postJob.metaTitle": "Post a job · Worko",
  "requester.postJob.title": "Post a job",
  "requester.postJob.description":
    "Set a fixed price and time window — first worker to grab it gets the job.",
  "requester.postJob.section.content": "About the job",
  "requester.postJob.section.schedule": "Time & place",
  "requester.postJob.section.price": "Price",
  // 发布名义（#1434）：发布页的「以谁的名义发布」下拉与确认步骤回显。
  "requester.postJob.publishAs.label": "Publish as",
  "requester.postJob.publishAs.personal": "Personally",
  "requester.postJob.publishAs.unavailable.title":
    "You can no longer post under this Organization",
  "requester.postJob.publishAs.unavailable.body":
    "Your permission may have changed. Choose who to post as again.",
  "requester.postJob.publishAs.unavailable.option":
    "Organization no longer available",
  // 送货字段（#598）：Category 选 delivery 时出现。取货地址是现有地址
  // 四字段（#12 的决定 2），送达地址另起一组；label 带前缀区分。
  "requester.postJob.section.pickupAddress": "Pickup address",
  "requester.postJob.section.dropoffAddress": "Drop-off address",
  "requester.postJob.field.title": "Job title",
  "requester.postJob.field.description": "Description",
  "requester.postJob.field.price": "Job price",
  "requester.postJob.field.price.help":
    "The worker receives this amount. The Service Fee and Payment Fee are charged on top.",
  // 所选 Category 的支付手续费为 0（关闭，#3142）时只提 Service Fee。
  "requester.postJob.field.price.helpNoPaymentFee":
    "The worker receives this amount. The Service Fee is charged on top.",
  "requester.postJob.field.date": "Date",
  "requester.postJob.field.date.help": "Times are in New Zealand local time.",
  "requester.postJob.field.start": "Start time",
  "requester.postJob.field.end": "End time",
  // 地址四字段（#382）：street / suburb / city / postcode，发布后 Worker
  // 按 suburb 中心点判可见性（ADR 0009）。
  "requester.postJob.field.addressStreet": "Street address",
  "requester.postJob.field.addressSuburb": "Suburb",
  "requester.postJob.field.addressCity": "City",
  "requester.postJob.field.addressPostcode": "Postcode",
  // 地址自动补全（#830，ADR 0011）：隐私说明、映射不到 LINZ 规范名 /
  // resolve ok 但缺字段时的提示（#1156，只提示不拦发布）、候选下拉的
  // aria-label。
  "requester.postJob.address.privacyNote":
    "Addresses you type here are sent to AddressFinder to suggest matches.",
  "requester.postJob.address.unmatched":
    "We couldn't recognise the suburb or city automatically. Please fill them in manually.",
  "requester.postJob.address.incomplete":
    "We couldn't complete the address automatically. Please fill in the missing fields.",
  "requester.postJob.address.suggestionsLabel": "Address suggestions",
  // 送达候选列表的 aria-label（#1834）：不能含 Address suggestions——
  // Playwright 的 name 按子串匹配，含了会让取货列表的选择器撞上两个。
  "requester.postJob.address.dropoffSuggestionsLabel": "Drop-off suggestions",
  // 街道框输入说明（#2450）：取货 / 送达共用；文案不能含 Address
  // suggestions，理由同上。
  "requester.postJob.address.streetHelp":
    "Type the street number and name, e.g. 120 Great South Road, then pick from the list. Business names aren't supported.",
  // 地址补全 0 条候选（#2451）：只放进街道框下的 role=status，不进
  // streetHelp；文案不能含 Address suggestions，理由同上。
  "requester.postJob.address.noMatch":
    "No matching address found. Try a different spelling, or fill in the fields below manually.",
  // 送货字段（#598）：送达地址四字段的 label 与取货地址区分（watch-out：
  // 同名会让按 label 文本找元素的断言撞车）。
  "requester.postJob.field.dropoffStreet": "Drop-off street address",
  "requester.postJob.field.dropoffSuburb": "Drop-off suburb",
  "requester.postJob.field.dropoffCity": "Drop-off city",
  "requester.postJob.field.dropoffPostcode": "Drop-off postcode",
  "requester.postJob.field.pickupReference": "Pickup reference",
  // 三个送货字段的格式提示（#2424，decided：必填写进 help 前缀，不加原生
  // required、不改 label）。数字与 Core 共用的常量一致（PICKUP_REFERENCE、
  // MAX_CARGO_SIZE_LENGTH、MIN/MAX_CARGO_WEIGHT_KG）。
  "requester.postJob.field.pickupReference.help":
    "Required. Letters, numbers, spaces and . _ # - only (up to 64).",
  "requester.postJob.field.cargoSize": "Size",
  "requester.postJob.field.cargoSize.help":
    "Required. Up to 100 characters.",
  "requester.postJob.field.cargoWeightKg": "Weight (kg)",
  "requester.postJob.field.cargoWeightKg.help":
    "Required. Whole kilograms, 1–10000 (digits only, e.g. 5).",
  // 所需 Credential（#500）：类型名来自数据库（ADR 0008），只有标签与
  // 说明走字典。
  "requester.postJob.field.requiredCredentials": "Required credentials",
  "requester.postJob.field.requiredCredentials.help":
    "Only workers who hold every selected credential can grab this job. Leave empty to allow everyone.",
  "requester.postJob.submit": "Confirm and pay",
  "requester.postJob.testPayment.title": "Test payment",
  "requester.postJob.testPayment.body":
    "This is a test payment — no real money will be charged.",
  // 真实支付网关接入前（#5）生产环境隐藏支付入口（打回 3）
  "requester.postJob.paymentsUnavailable.title":
    "Online payments are not available yet",
  "requester.postJob.paymentsUnavailable.body":
    "Online payment hasn't launched yet — you'll be able to post jobs with payment once it goes live.",
  // 以 Organization 名义发布的拒绝与扣款失败（#1435）：四种失败都回主
  // 表单顶部一条 Alert，文案只有固定字典键——不拼网关的 declineCode、
  // error message，也不出现付款方式 id / Customer id。Organization、Job
  // 按术语表保留英文。扣款失败的正文不承诺「扣没扣到钱」：网关抛错时
  // 可能已扣成、由 webhook 退款，页面上说不了这个准。
  "requester.postJob.orgError.forbidden.title":
    "You don't have permission to post on behalf of this Organization",
  "requester.postJob.orgError.forbidden.body":
    "Ask an admin of this Organization to authorize you, or post under your own name.",
  "requester.postJob.orgError.overLimit.title":
    "This amount is over the Organization's per-job limit for you",
  "requester.postJob.orgError.overLimit.body":
    "Post at a lower price, or ask an admin to raise your limit.",
  "requester.postJob.orgError.noPaymentMethod.title":
    "This Organization doesn't have a payment method on file yet. Please contact an admin.",
  "requester.postJob.orgError.noPaymentMethod.body":
    "Once a payment method is added, you can post under this Organization's name.",
  // #3309: admins get a setup entry instead of "contact an admin".
  "requester.postJob.orgError.noPaymentMethodAdmin.title":
    "This Organization has no payment method yet",
  "requester.postJob.orgError.noPaymentMethodAdmin.body":
    "Add a payment method to publish on its behalf.",
  "requester.postJob.orgError.noPaymentMethodAdmin.link":
    "Set up payment method",
  // 402 提示不断言扣款结果（#2005）：有没有扣到钱以详情页真实状态为准。
  "requester.postJob.orgError.paymentFailed.title":
    "This Job wasn't posted",
  "requester.postJob.orgError.paymentFailed.body":
    "You can try again, or post under your own name.",
  // 503 提示（#3415）：限流时请求没被网关受理，可以断言「未扣款」。
  "requester.postJob.paymentBusy.title": "Payment service is busy",
  "requester.postJob.paymentBusy.body":
    "Please try again in a moment. You have not been charged.",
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
  // 地址 postcode 的格式错误（#382）；不回显用户输入。
  "requester.postJob.error.invalidPostcode":
    "Enter a valid 4-digit postcode, e.g. 1062.",
  // Core 拒绝发布的时间窗口错误（#225）：规则在 Core，文案在这里。
  // #983：错误挂在开始时间字段，但日期同样可能是错因，文案引导用户看
  // 整个 Time Window。
  "requester.postJob.error.startInPast":
    "The start date and time must not be in the past.",
  "requester.postJob.error.startTooFar":
    "The start time must be within 60 days of posting.",
  "requester.postJob.error.endNotAfterStart":
    "The end time must be after the start time.",
  // Core 拒绝发布的 Category 错误（#265）：路由暂不传 categoryId，文案先备好（#178 用）。
  "requester.postJob.error.categoryUnavailable":
    "Please choose an available category.",
  // Core 拒绝发布的 Equipment 错误（#381）；不回显用户输入。
  "requester.postJob.error.equipmentInvalid":
    "Choose equipment from the list (car, ute, van or trailer).",
  // 表单 400 与 Core 拒绝共用的 requiredCredentials 错误（#500）；不回显
  // 用户输入。
  "requester.postJob.error.credentialInvalid":
    "Choose credentials from the list.",
  // 提交令牌格式非法（#1433）：字段是 hidden 的、错误不显示在界面上，
  // 文案只为 errorText 的取值兜底；不回显用户输入。
  "requester.postJob.error.invalidSubmissionToken":
    "This posting can't be submitted. Reload the page and try again.",
  // 发布名义非法（#1434）：正常下拉只会提交空串或列表里的 id，非法值
  // 只来自直接 POST 篡改；不回显用户输入。可读的 403/400/409 提示由
  // #1435 补，这条只为 errorText 的取值兜底。
  "requester.postJob.error.invalidOnBehalfOf":
    "This posting can't be submitted. Reload the page and try again.",
  // 送货字段的两个错误码（#474/#597，表单 400 与 Core 拒绝同一组）；
  // Pickup Reference 与送达地址是隐私数据，文案不回显输入值。
  "requester.postJob.error.deliveryFieldMissing": "This field is required.",
  "requester.postJob.error.deliveryFieldInvalid":
    "Enter a valid value for this field.",
  // Job 照片的五个错误码（#2300）：规则在 Core（validateJobPhotos 按字节
  // 魔数判类型、张数与大小），文案在这里；不回显用户输入。发布页的照片
  // 控件与错误展示由下一张子票接上，文案先备好（同 #178 的先例）。
  // photosInvalid 正常路径走不到（发布页只提交自己的文件控件产生的
  // 字段），直接 POST 篡改才会触发，文案照 invalidSubmissionToken 兜底。
  "requester.postJob.error.photosInvalid":
    "This posting can't be submitted. Reload the page and try again.",
  "requester.postJob.error.tooManyPhotos": "Attach up to 5 photos.",
  "requester.postJob.error.photoTypeInvalid":
    "Photos must be JPEG, PNG or WebP.",
  "requester.postJob.error.photoEmpty": "This photo is empty.",
  "requester.postJob.error.photoTooLarge": "Each photo must be 10 MB or smaller.",
  // 照片错误回到主表单时的补充提示（#2301）：照片控件在确认步骤，400
  // 回来后已选照片已丢失，告诉用户回确认步骤重选。
  "requester.postJob.error.photosRetake":
    "Photos are attached at the review step — go to review and choose your photos again.",
  // Price Guide 区间与偏低提示（#395）：t 不支持插值，金额与百分比在代码里
  // 拼在前后半句之间（写法同 acceptance.payPrefix）。
  "requester.postJob.priceGuide.rangePrefix": "Suggested price range: ",
  "requester.postJob.priceGuide.belowPrefix": "This price is ",
  "requester.postJob.priceGuide.belowSuffix":
    "% below the suggested minimum — you can still post at this price.",
  // 费用预览未选 Category（#3405，PAY-013）：Service Fee 与合计行显示
  // 待计算文案，不显示 NZ$0.00 免得被误解为不收服务费。
  "requester.postJob.serviceFeePending": "Calculated after choosing a Category",
  // 发布确认步骤（#395）：汇总金额，价格偏低时二选一。
  "requester.postJob.review.title": "Review your job",
  "requester.postJob.review.belowTitle": "Price below the suggested range",
  "requester.postJob.review.publish": "Post at this price",
  // 费率变动后确认步骤的发布按钮（#3722，FEE-032）：拦下回确认页后
  // 金额已按新费率重算，按钮据此改口。原键保留：几十处 e2e 靠它定位。
  "requester.postJob.review.publishAtNewTotal": "Post at the new total",
  "requester.postJob.review.edit": "Change price",
  // 照片控件（#2301，#1492 评论 Q4/Q5）：随发布那次请求一起提交；Q5 只是
  // 提示不拍门牌等可定位内容，服务端不识别照片内容。
  "requester.postJob.review.photos.label": "Photos (optional, up to 5)",
  "requester.postJob.review.photos.help":
    "Don't photograph house numbers or anything else that could identify the exact address.",
  // 预计公开时间（#396）：开放阶段（Favorite 专属期、Priority Window，#15）
  // 实现前，发布即对全体 Worker 公开。
  "requester.postJob.publicAt.label": "Expected to go public",
  "requester.postJob.publicAt.immediate": "As soon as it's posted",
  // 72 小时自动 Acceptance 告知（#396）：t 不支持插值，小时数由
  // ACCEPTANCE_WINDOW_MS 换算后在代码里拼在前后半句之间（写法同
  // priceGuide.belowPrefix）。
  "requester.postJob.review.autoAcceptPrefix":
    "Once the worker submits completion evidence, you have ",
  "requester.postJob.review.autoAcceptSuffix":
    " hours to review it. After that, the job is automatically accepted.",
  // suburb 查不到中心点的超范围提示（#382）：只提示、不拦发布。
  "requester.postJob.review.outOfAreaTitle":
    "This address may be outside the matching area",
  "requester.postJob.review.outOfAreaBody":
    "Workers may not be able to see this job.",
  // 费率排期在确认页停留期间生效（#3425）：发布被服务端拦下、金额已按
  // 新费率重算，等 Requester 核对后再次确认。
  "requester.postJob.review.feeRatesChanged.title": "Fees updated",
  "requester.postJob.review.feeRatesChanged.body":
    "The Service Fee or Payment Fee has changed. Please check the new total below and confirm again.",
  "requester.jobDetail.metaTitle": "Job details · Worko",
  "requester.jobDetail.descriptionTitle": "Description",
  // Job 发布照片区块（#2266）：alt 后面由页面拼序号（从 1 起）。
  "requester.jobDetail.photosTitle": "Photos",
  "requester.jobDetail.photoAlt": "Job photo",
  "requester.jobDetail.backToList": "Back to my jobs",
  // Organization 名义的单在页头显示归属组织（#767 拆 2+3）：按术语表
  // Organization 当专有词，en / zh-CN 写法一致。
  "requester.jobDetail.organizationLabel": "Organization",
  // 详情页的取货 / 送达地址行（#1890 拆 1/2）：只显示四字段地址，
  // 不显示坐标（ADR 0017）。译名同 worker.assignment.dropoffAddress。
  "requester.jobDetail.pickupAddress": "Pick-up address",
  // 非送货类的地址行标签（没有取货的概念），译名同 worker.assignment.address。
  "requester.jobDetail.address": "Address",
  "requester.jobDetail.dropoffAddress": "Drop-off address",
  // 价格卡的合计行（#695 决定 Q1=A）：待付款、支付失败的单还没记账，
  // 两行金额取付款记录，合计行写明还没扣款；其余状态用 common.price.total。
  "requester.jobDetail.totalAwaitingPayment": "Total due (awaiting payment)",
  "requester.jobDetail.totalNotCharged": "Total (not charged)",
  // #2809：Organization 名义等扣款结果的单，与状态签「Processing payment」一致。
  "requester.jobDetail.totalProcessingPayment": "Total due (processing payment)",
  // #3423：个人付款回跳等 webhook（#3406 的 confirming 状态），与状态签
  // 「Confirming payment」一致；轮询计满后一起回落「Total due (awaiting payment)」。
  "requester.jobDetail.totalConfirmingPayment": "Total due (confirming payment)",
  // 付款回跳后的自动等待（#1874）：webhook 通常晚约 1 秒到，页面在付款
  // 记录推进前每 2 秒重新取数；等待期间这条提示替代 Pay now 按钮。
  "requester.jobDetail.confirmingPayment.title": "Confirming payment",
  "requester.jobDetail.confirmingPayment.body":
    "We are waiting for the payment confirmation. This page updates automatically — it usually takes only a few seconds.",
  // Organization 名义扣款的中间态提示（#2809）：等 webhook 推进期间显示，
  // 页面自动重新取数。
  "requester.jobDetail.orgCharging.title":
    "Charging the Organization's payment method",
  "requester.jobDetail.orgCharging.body":
    "We are charging the Organization's payment method. This page updates automatically — no need to refresh.",
  // 工单详情的验收区（#239）：只在待验收（evidenceSubmitted）时出现。
  "requester.jobDetail.acceptance.title": "Review and accept",
  // 已验收后的只读完工凭证块（#2437）：规范译名 terms.ts「Completion
  // Evidence」；小标题沿用 acceptance.before / .after / .note。
  "requester.jobDetail.completionEvidence.title": "Completion evidence",
  "requester.jobDetail.acceptance.before": "Before start",
  "requester.jobDetail.acceptance.after": "After completion",
  "requester.jobDetail.acceptance.note": "Completion note",
  "requester.jobDetail.acceptance.submit": "Confirm acceptance",
  "requester.jobDetail.acceptance.confirmTitle": "Confirm acceptance",
  // t 不支持插值：金额在代码里拼在前半句后面。
  "requester.jobDetail.acceptance.payPrefix": "The worker will receive ",
  "requester.jobDetail.acceptance.confirm": "Confirm",
  // Core 拒绝（已验收 / 状态已被别处推进）时的 409 文案，不回显英文 message。
  "requester.jobDetail.acceptance.conflict":
    "This job can no longer be accepted here. Refresh to see the latest status.",
  // 定位核对（#1901，ADR 0017 / GLOSSARY「Location Mismatch」）：验收两栏
  // 照片下的距离行。t 不支持插值，{m} / {km} 由代码 split/join 填（写法同
  // worker.jobs.distance）；估算是没有精确坐标时按 suburb 中心点的估算，
  // 不判定 Mismatch。标记按译名表译「定位偏离」（terms.ts）。精确距离不提
  // 对比点：送货单取货对比取货地址、完工对比送达地址，不一定是 Job 地址。
  "requester.jobDetail.acceptance.checkDistance.exact.meters":
    "{m} m away",
  "requester.jobDetail.acceptance.checkDistance.exact.km":
    "{km} km away",
  "requester.jobDetail.acceptance.checkDistance.estimate":
    "about {km} km (estimated by suburb)",
  "requester.jobDetail.acceptance.checkDistance.mismatch": "Location Mismatch",
  // 签到进度卡（#3834，CHK-001/007）：工人已签到、还没交完工证据时显示
  // 签到时间与定位核对行；距离与 Mismatch 文案复用上面的 checkDistance.*。
  "requester.jobDetail.checkIn.title": "Check-in",
  "requester.jobDetail.checkIn.time": "Checked in at",
  // 验收卡里的打回表单（#768，GLOSSARY「Rework」）：理由 + 多选照片，
  // 提交后 Assignment 进入 Rework（Worker 重做后再交完工凭证）。照片
  // 错误文案与 Worker 完工表单共用 worker.assignment.error.photo.*。
  "requester.jobDetail.reject.title": "Not satisfied? Reject and ask for rework",
  "requester.jobDetail.reject.reasonLabel": "Reason for the rejection",
  "requester.jobDetail.reject.photoLabel": "Photos of the issue",
  "requester.jobDetail.reject.submit": "Reject and request rework",
  // 第二轮（#990）：已经打回过一次的单再提交会直接进 Dispute
  //（nextAfterRejection，GLOSSARY「Dispute」），文案要讲清不是返工。
  "requester.jobDetail.reject.disputeTitle": "Dispute this work",
  "requester.jobDetail.reject.disputeHint":
    "This job has already been sent back for rework once. Submitting again opens a Dispute and an Operator will decide. No payout is released until then.",
  "requester.jobDetail.reject.disputeSubmit": "Open a Dispute",
  // 打回撞上状态变化（已验收 / 已进过 Dispute）的 409 文案。
  "requester.jobDetail.reject.conflict":
    "This job can no longer be rejected here. Refresh to see the latest status.",
  // 理由的字段错误码（parseStrictText 的三种）。
  "requester.jobDetail.reject.error.reason.required":
    "Enter a reason for the rejection.",
  "requester.jobDetail.reject.error.reason.invalidCharacters":
    "The reason can't contain control characters such as tabs or line breaks.",
  "requester.jobDetail.reject.error.reason.tooLong":
    "The reason must be 500 characters or fewer.",
  // 打回记录（#1614）：Requester 自己的 Job 详情页按先后列出每一次打回的
  // 原因和照片（与 Worker 端的打回原因卡片 #1173 同一组词）。t 不支持
  // 插值：时间在代码里拼在时间标签后面。
  "requester.jobDetail.rejections.title": "Rejection history",
  "requester.jobDetail.rejections.rejectedAtPrefix": "Rejected on ",
  "requester.jobDetail.rejections.photoAlt": "Rejection photo",
  // Grab 前的改价与取消（#394）：入口只对 open 的单显示。
  "requester.jobDetail.manage.title": "Change price or cancel",
  "requester.jobDetail.changePrice.label": "New job price",
  "requester.jobDetail.changePrice.submit": "Update price",
  // 路由层自有的两个改价字段错误码（#394）：parsePrice 的错误码复用
  // requester.postJob.error.*，这两个键是本页自己的。
  "requester.jobDetail.changePrice.error.priceUnchanged":
    "This is already the current price.",
  "requester.jobDetail.changePrice.error.priceIncreaseUnavailable":
    "Online payment isn't open yet, so the price can't be increased. You can lower the price or cancel the job.",
  // 以 Organization 名义加价的权限与上限（#1038 决定 B、#867）：403 与
  // 400 各一条，不显示具体上限金额以外的组织信息。
  "requester.jobDetail.changePrice.error.paymentNotAuthorized":
    "You don't have permission to use the Organization's payment method to raise the price.",
  "requester.jobDetail.changePrice.error.paymentLimitExceeded":
    "Raising the price would exceed your per-job payment limit for the Organization.",
  // 无付款权限的 Member 的加价提示（#3421，ADR 0010）：改价表单保留
  // 降价，提示常驻输入框下方；加价被拒的错误文案用上面的
  // paymentNotAuthorized。写法同 topUp.noPermission。
  "requester.jobDetail.changePrice.noIncreasePermission":
    "Raising the price needs to be done by a member with permission to pay",
  // 待补付（#2124，ADR 0018）：价格明细旁的徽章、到账后生效的新价格与
  // 去付款页的入口；金额行在下面的链接上方。
  "requester.jobDetail.topUp.pendingBadge": "Top-up pending",
  "requester.jobDetail.topUp.payLink": "Pay the top-up",
  // 放弃补付（#2294，ADR 0018）：详情页的按钮与二次确认；stale 是补付
  // 期间降过价——不再给付款链接，只给放弃。abandonFailed 是放弃时 PI
  // 已扣款成功（不能作废，confirmTopUp 兜底）；abandonFirst 是加价撞上
  // 一笔已失效的待补付；pendingFirst 是加价撞上一笔未失效但目标价不同
  // 的待补付（PCH-007），文案带那笔的新价。
  "requester.jobDetail.topUp.abandon": "Abandon top-up",
  "requester.jobDetail.topUp.abandonConfirmTitle": "Abandon this top-up?",
  "requester.jobDetail.topUp.abandonConfirmBody":
    "This cancels the pending payment. The job stays at its current price.",
  // 补付权限（#2353，ADR 0010）：没有付款权限的 Member 看到的提示，
  // 「去付款」「放弃补付」两个按钮都不给；abandonConfirmAmount 是确认
  // 框里金额行的标签（金额由 <Money> 单独渲染，t 不支持插值）。
  "requester.jobDetail.topUp.noPermission":
    "This top-up needs to be completed by a member with permission to pay",
  "requester.jobDetail.topUp.abandonConfirmAmount":
    "Top-up amount (incl. Service Fee and Payment Fee)",
  // 确认框第二行（R5-18，#3021）：放弃后 Job 恢复到的价格（当前已付
  // 价格），金额由 <Money> 单独渲染。
  "requester.jobDetail.topUp.abandon.priceAfter": "Job price after abandoning",
  "requester.jobDetail.topUp.stale":
    "The price has changed; this top-up no longer applies",
  "requester.jobDetail.topUp.abandonFailed":
    "This top-up has already been paid, so it can no longer be abandoned",
  "requester.jobDetail.topUp.abandonFirst":
    "There is a stale top-up pending; abandon it before changing the price again",
  "requester.jobDetail.topUp.pendingFirst":
    "You already have a pending top-up to change the price to {price}. Pay or abandon it before changing the price again",
  "requester.jobDetail.cancelJob.submit": "Cancel job",
  "requester.jobDetail.cancelJob.confirmTitle": "Cancel this job",
  // Grab 前取消的确认框正文：下面跟退款金额（Job 价格、Service Fee，付过
  // 支付手续费时再加一行；分开展示，ADR 0004），标签都带「(refunded)」
  //（#3808）。
  "requester.jobDetail.cancelJob.refundBody":
    "Cancelling will refund what you paid for this job:",
  // Grab 后取消的确认框正文（#784）：金额行复用 postGrabCancel 的标签
  //（与取消后的金额卡一致）——Check-in 前退还 + Service Fee 不退两行，
  // Check-in 后 Call-out Fee 付给 Worker、退回余额、Service Fee 不退三
  // 行（ADR 0004：Service Fee 一律不退，分行展示不加合计）。
  // #2810：正文按「这次实际要付的 Call-out Fee 是否大于 0」选，不再按
  // 「是否已签到」——已签到但这次不付（签到不在 Time Window 内或没带
  // 定位）用第三段文案说明原因。支付手续费 Grab 后同样不退（ADR 0033
  // §6，#3020）。
  "requester.jobDetail.cancelJob.afterGrabBody":
    "The worker hasn't checked in yet. Cancelling will refund the job price held for this job; the Service Fee and Payment Fee are not refunded:",
  "requester.jobDetail.cancelJob.afterCheckInBody":
    "The worker has checked in within the Time Window with location. Cancelling will pay the Call-out Fee for the visit to the worker and refund the rest; the Service Fee and Payment Fee are not refunded:",
  "requester.jobDetail.cancelJob.afterCheckInNoCallOutBody":
    "The worker has checked in, but not within the Time Window with location, so no Call-out Fee applies. Cancelling will refund the job price held for this job; the Service Fee and Payment Fee are not refunded:",
  // No-show 后取消的确认框正文（#2602，ADR 0022）：Worker 没有履约，
  // Service Fee 一并全额退（ADR 0004 边界 1 的例外）；支付手续费 No-show
  // 也全退（ADR 0033 §6，#3020）。下面跟退回金额（分开展示，ADR 0004）。
  "requester.jobDetail.cancelJob.noShowRefundBody":
    "The worker was marked as a no-show. Cancelling will refund everything you paid for this job:",
  // 全退确认框的三行退款标签（#3808，REF-005 / REF-015）：Grab 前取消与
  // No-show 后取消都是三项全额退，共用这一组、都标明「退回」（Payment
  // Fee 标为退回见 #3020；净额为 0 的旧快照不出该行）。价格明细卡照旧
  // 用术语标签，不带后缀。
  "requester.jobDetail.cancelJob.jobPriceRefunded":
    "Job price (refunded)",
  "requester.jobDetail.cancelJob.serviceFeeRefunded":
    "Service Fee (refunded)",
  "requester.jobDetail.cancelJob.paymentFeeRefunded":
    "Payment Fee (refunded)",
  // No-show 卡片（#2603）：Worker 被判 No-show 且 Job 仍是 grabbed 时
  // 显示。自动取消时限只做展示（判定后 2 小时与 Time Window 结束取较早
  // 者，#2602 的 noShowAutoCancelAt）；真到期由调度进程取消（#2553）。
  // 退款金额两行照 ADR 0004 分开展示；refundNote 写明取消即全退，
  // #3445 起按 Payment Fee 净额是否大于 0 二选一：净额大于 0 时用
  // refundNoteWithPaymentFee（三项一起退，与卡片金额行同口径），为 0
  // （旧快照平台承担，卡片不渲染该行）时用不含手续费的 refundNote。
  "requester.jobDetail.noShow.title": "Worker marked as No-show",
  "requester.jobDetail.noShow.titleOverturned": "No-show overturned",
  "requester.jobDetail.noShow.markedAt": "Marked at",
  "requester.jobDetail.noShow.autoCancelAt": "Auto-cancel deadline",
  "requester.jobDetail.noShow.refundNote":
    "If you cancel, the full job price and Service Fee are refunded.",
  "requester.jobDetail.noShow.refundNoteWithPaymentFee":
    "If you cancel, the job price, Service Fee and Payment Fee will be refunded in full.",
  "requester.jobDetail.noShow.cancelAndRefund": "Cancel and refund in full",
  // 取消后的说明（#2684）：Job 已取消（手动或自动取消）时卡片只剩这句。
  // 用「将」：退款走 Stripe 异步到账，下方退款卡同时显示「退款处理中」。
  "requester.jobDetail.noShow.cancelledNote":
    "This job has been cancelled. The job price and Service Fee will be refunded in full.",
  // Same wording as refundNoteWithPaymentFee above: used when the job
  // actually collected a Payment Fee (see #3582); cancelledNote stays for
  // jobs where the fee snapshot was zero.
  "requester.jobDetail.noShow.cancelledNoteWithPaymentFee":
    "This job has been cancelled. The job price, Service Fee and Payment Fee will be refunded in full.",
  // 重新放出（#2660）：门槛满足时才显示的次要按钮；放出后 Job 回
  // open，其他 Worker 可以再 Grab。
  "requester.jobDetail.noShow.reopen": "Re-release to other workers",
  // 延长重新放出（#2706）：门槛不满足但延长到 X（now + 宽限 + 60 分钟
  // 路程）就满足时的提示、结束时间输入框与「延长并重新放出」按钮；
  // 延长到上限（原结束时间 + 12 小时）也不够时只有 extendImpossible
  // 一句。时间串在服务端按阅读者语言拼好。
  "requester.jobDetail.noShow.extendHint":
    "Extend the Time Window to after {time} to re-release this job",
  "requester.jobDetail.noShow.extendImpossible":
    "The Time Window can only be extended to {time} — still not enough to re-release",
  "requester.jobDetail.noShow.extendEndLabel": "New Time Window end",
  "requester.jobDetail.noShow.extendInvalid": "The end time is invalid",
  // 延长超上限（#2816 X11）：newEnd 晚于原结束时间 + 12 小时的 maxReopenEnd
  // 时，字段错误写明最晚能延到几点。{time} 是上限时刻（服务端按阅读者
  // 语言格式化），由调用方替换（t 不支持插值，写法同 extendHint 的 {time}）。
  "requester.jobDetail.noShow.extendTooLate":
    "The latest end time allowed is {time}",
  "requester.jobDetail.noShow.extendReopen": "Extend and re-release",
  // 误判申诉成立后的卡片（#2734）：卡片只显示标记（与状态签共用
  // requester.status.noShowOverturned）、裁定时间一行与时间线，没有
  // 时限、退款和按钮。时间线两个节点的标签由 noShowTimelineItems 的
  // 调用方传入，key 与 Worker / Operator 字典各自独立。
  "requester.jobDetail.noShow.overturnedAt": "Overturned at",
  "requester.jobDetail.noShow.timelineNode": "No-show",
  "requester.jobDetail.noShow.timelineNode.appealUpheld": "Appeal upheld",
  // 发布时金额卡（#695 拆 4d-4）：Grab 前取消的单显示发布那一刻的价格。
  "requester.jobDetail.originalAmounts.title": "Amount at publish",
  // 取消后的退款金额区标题。
  "requester.jobDetail.refund.title": "Refunded",
  // 退款合计行（#3020）：取消确认框（全退路径）与 Refunded 卡（三项
  // 全退齐全时）的合计，等于显示的退款分项之和。样式照 PriceBreakdown
  // 的合计行。
  "requester.jobDetail.refundTotal": "Refund total",
  // 合计的两行拆分（#3718，REF-035 方案 A）：取消前有人在 Stripe 后台
  // 网关外退过款时，Refunded 卡合计下分出这两行，之和等于合计。不与
  // "Refunded" / "Refund processing" / "Refund shortfall" 三个卡标题
  // 相同，e2e 按 exact: true 区分。
  "requester.jobDetail.refundTotal.platform": "Refunded by platform",
  "requester.jobDetail.refundTotal.outsideStripe":
    "Refunded directly in Stripe",
  // 退款已提交、网关还没退（或差额没退出去）的区（#1875）：标题含
  // "Refund" 但不与 "Refunded" 相同，e2e 按 exact: true 区分两张卡。
  "requester.jobDetail.refundProcessing.title": "Refund processing",
  "requester.jobDetail.refundProcessing.note":
    "Your refund has been submitted and usually arrives within a few minutes to a few business days.",
  // 差额记录是终止状态（#2335 拍板：推翻 #1852 的「差额按处理中显示」，
  // 见 #2096 Q2：等人工处理、不重试）：单独成卡，每行先出分录标签，再
  // 出已退与差额两个金额（fillTemplate 填充，分开写不合并，ADR 0004）。
  // 标题不与 "Refunded" / "Refund processing" 相同，e2e 按 exact: true
  // 区分三张卡。
  "requester.jobDetail.refundShortfall.title": "Refund shortfall",
  "requester.jobDetail.refundShortfall.line":
    "Refunded {refunded}; {shortfall} will not be refunded automatically.",
  // Variation 退款卡（#3049，#3015 拆 2/4）：开始前放弃退回的 Variation
  // 三项与合计，按每次放弃一组。行标签与运营端放弃行对齐（#3308：
  // Variation amount / Variation Service Fee / Variation Payment Fee
  // 分列，ADR 0004）；每行按网关结果显示已退 /
  // 处理中（#2975：failed / canceled 算处理中），差额终态另标不自动退
  //（#2335）。合计行复用上面的 refundTotal。
  "requester.jobDetail.variationRefund.title": "Variation refunds",
  "requester.jobDetail.variationRefund.amountLabel": "Variation amount",
  "requester.jobDetail.variationRefund.serviceFeeLabel":
    "Variation Service Fee",
  "requester.jobDetail.variationRefund.paymentFeeLabel":
    "Variation Payment Fee",
  "requester.jobDetail.variationRefund.refundedLabel": "Refunded",
  "requester.jobDetail.variationRefund.processingLabel": "Refund processing",
  "requester.jobDetail.variationRefund.notAutoRefundedLabel":
    "Will not be refunded automatically",
  // 降价退款卡（#3702，REF-007/REF-051）：Grab 前降价立即退的差价，每次
  // 降价一组两行（支付手续费不退，ADR 0033 §6）。状态行复用上面
  // variationRefund 的三个状态文案，合计行复用 refundTotal。
  "requester.jobDetail.priceReductionRefund.title": "Price reduction refunds",
  "requester.jobDetail.priceReductionRefund.jobPriceLabel": "Job price",
  "requester.jobDetail.priceReductionRefund.serviceFeeLabel": "Service Fee",
  // Grab 后取消的金额卡（#893）：金额全部取自账本，不用「结算」
  // （GLOSSARY 把 Settlement 列为 Avoid）；标题不含 "Refunded"，
  // e2e 靠它断言退款区出现 0 次。分行展示，不加合计（ADR 0004 第 4 条）。
  "requester.jobDetail.postGrabCancel.title": "Amounts after cancelling",
  "requester.jobDetail.postGrabCancel.refund": "Job price refunded",
  // 网关还没退（或差额没退出去）时的同一行（#1876）：不含完整单词
  // "Refunded"，退款还没派发时不许显示「Refunded」（#1852）。
  "requester.jobDetail.postGrabCancel.refundProcessing":
    "Job price refund processing",
  // 差额记录的终态行（#2335）：不会自动退回的部分，与已退 / 处理中
  // 两行分开，各自带金额。
  "requester.jobDetail.postGrabCancel.refundShortfall":
    "Job price shortfall (will not be refunded automatically)",
  "requester.jobDetail.postGrabCancel.callOutFee": "Call-out Fee (paid to worker)",
  "requester.jobDetail.postGrabCancel.serviceFeeKept":
    "Service Fee (not refunded)",
  // 支付手续费 Grab 后不退（ADR 0033 §6，#3020）：金额大于 0 才出该行。
  "requester.jobDetail.postGrabCancel.paymentFeeKept":
    "Payment Fee (not refunded)",
  // 开工后 Abandonment 过期的单（#637）：提示 + 「重新发布」链接（带
  // ?from= 预填发布页）。提示里 Job 价格与 Service Fee 分开写、不合并
  // 成一个金额（ADR 0004）。网关还没退时用 processing 变体（#1876），
  // 不在钱没退全时说「has been refunded」（#1852）。支付手续费 Grab 后
  // 不退（ADR 0033 §6，#3020）：发布时付了支付手续费的单用带
  // {paymentFee} 金额的 *PaymentFee 变体；0（旧快照平台承担）用不提
  // 支付手续费的原文案，与价格区隐藏 0 元行一致。
  "requester.jobDetail.republish.hint":
    "The worker abandoned this job after the start time. The job price has been refunded; the Service Fee is not refunded. You can re-publish it with the same details.",
  "requester.jobDetail.republish.hintPaymentFee":
    "The worker abandoned this job after the start time. The job price has been refunded; the Service Fee and the Payment Fee ({paymentFee}) are not refunded. You can re-publish it with the same details.",
  "requester.jobDetail.republish.hintProcessing":
    "The worker abandoned this job after the start time. Your job price refund is being processed; the Service Fee is not refunded. You can re-publish it with the same details.",
  "requester.jobDetail.republish.hintProcessingPaymentFee":
    "The worker abandoned this job after the start time. Your job price refund is being processed; the Service Fee and the Payment Fee ({paymentFee}) are not refunded. You can re-publish it with the same details.",
  // 差额是终态（#2335）：partial 变体——已退与差额两个金额由页面用
  // fillTemplate 填充（分开写，不合并成一个总数，ADR 0004）。
  "requester.jobDetail.republish.hintShortfall":
    "The worker abandoned this job after the start time. {refunded} of the job price has been refunded; {shortfall} will not be refunded automatically. The Service Fee is not refunded. You can re-publish it with the same details.",
  "requester.jobDetail.republish.hintShortfallPaymentFee":
    "The worker abandoned this job after the start time. {refunded} of the job price has been refunded; {shortfall} will not be refunded automatically. The Service Fee and the Payment Fee ({paymentFee}) are not refunded. You can re-publish it with the same details.",
  "requester.jobDetail.republish.link": "Re-publish this job",
  // 再发一单（#3095，ADR 0026：复制旧单预填替代草稿）：本人非过期单
  // 详情页的次级链接，打开发布页按旧单预填。
  "requester.jobDetail.copyJob.link": "Post a similar job",
  // 支付失败的单只读（#1414，#695 决定 Q2=A）：提示、「从我的单里隐藏」
  // 按钮、去发布页的链接；409 的冲突文案单独一条（不落到 editConflict）。
  "requester.jobDetail.paymentFailed.hint":
    "Payment failed. This job is read-only — publish a new job to continue.",
  "requester.jobDetail.paymentFailed.hide": "Hide from my jobs",
  "requester.jobDetail.paymentFailed.newJob": "Publish a new job",
  "requester.jobDetail.paymentFailed.hideConflict":
    "This job can no longer be hidden. Refresh the page.",
  // 本人待付款的单回付款页的按钮（#1482）：在价格卡三行金额之下，不写
  // 金额（价格与 Service Fee 由上面的三行分开列，ADR 0004）。
  "requester.jobDetail.payNow": "Pay now",
  // 改价 / 取消撞上状态变化（409）的冲突文案；验收的见 acceptance.conflict。
  // 取消确认时阶段或价格已变（#784 审查、#3200）：页面已重读，按新金额再确认。
  "requester.jobDetail.cancelJob.stale":
    "The job's status or price has changed since you opened this page, so the amounts may be different. Check the updated amounts and confirm again.",
  // Price-change losing (cancellation racing a price change, #3203, #3324):
  // its own copy, distinct from stale.
  "requester.jobDetail.cancelJob.priceStale":
    "The price has changed, so the cancellation amounts may be different. Check the updated amounts and confirm again.",
  // Cancel losing because the job's status changed concurrently (CAN-024,
  // #3828): the server re-read the job, so name its current status. {status}
  // is the status badge text in the reader's language.
  "requester.jobDetail.cancelJob.statusStale":
    "This job is now {status}, so it can't be cancelled with the amounts you saw. Check the updated details and try again.",
  // Price-change losing on the change-price side (#3435): the status didn't
  // change, only the price did — name the current price so the requester can
  // re-check before changing again. {price} is formatted by the page.
  "requester.jobDetail.changePrice.priceStale":
    "The price was just changed to {price}. Please check it before changing again.",
  "requester.jobDetail.editConflict":
    "This job's status has changed, so it can't be changed or cancelled here. Refresh to see the latest status.",
  // 待批准 / 已回应的 Variation 区（#602）：追加金额与追加 Service Fee
  // 分开展示（ADR 0004 第 4 条），不合并成一个数。
  "requester.jobDetail.variation.title": "Variation from the worker",
  "requester.jobDetail.variation.amountLabel": "Additional amount",
  "requester.jobDetail.variation.noteLabel": "Details",
  "requester.jobDetail.variation.serviceFeeLabel": "Additional Service Fee",
  // 批准后的几行（在价格明细下方）：#3012 起另有支付手续费一行（旧快照
  // 为 0 不显示）和本节小计——小计只合计本节、不并入上方「合计应付」，
  // 不复用 common.price.total（待批准卡已用 "Total due"，e2e 的
  // getByText("Total due") 会被干扰）。
  "requester.jobDetail.variation.approvedAmountLabel":
    "Approved additional amount",
  "requester.jobDetail.variation.subtotal": "Subtotal",
  "requester.jobDetail.variation.approve": "Approve",
  "requester.jobDetail.variation.reject": "Reject",
  // 网关不支持追加扣款（paymentAvailable false）时待批准卡片的说明
  //（#1854，方案 C）：不承诺上线时间，指去拒绝或走聊天。
  "requester.jobDetail.variation.approveUnavailable":
    "Approving additional payment online isn't available yet. You can reject it, or use Chat to talk it through with the worker.",
  "requester.jobDetail.variation.approvedSection":
    "Approved variations (charged separately, not included in the total above)",
  // 已因开始前放弃而退款的那笔 Variation 的行标签（#3049）：金额与
  // 小计口径不变（#3014 只算当前 Assignment），标签只说明这笔已退款。
  "requester.jobDetail.variation.refundedByAbandonment":
    "Refunded (worker abandoned before start)",
  "requester.jobDetail.variation.rejected": "Rejected",
  // 最后一条 Variation 已过期（未付款）卡片的状态名与说明（#3761；状态
  // 名口径见 ADR 0018、#3760）：译名与运营端 disputeEvidence、通知里的
  // 口径一致，不跨命名空间复用。
  "requester.jobDetail.variation.expiredUnpaid": "Expired (unpaid)",
  "requester.jobDetail.variation.expiredUnpaidBody":
    "This Variation expired because it wasn't paid for in time.",
  // 批准 / 拒绝撞上状态变化（409）的冲突文案（含满 2 小时视为已拒绝）。
  "requester.jobDetail.variation.conflict":
    "This variation can no longer be responded to here. Refresh to see the latest status.",
  // 批准时超出累计上限的 409（#727、#643）：不是状态冲突，Variation 仍可拒绝。
  // #2162 起显示在待批准卡片内，文案说明超的是「已批准合计（含本笔）」。
  "requester.jobDetail.variation.capExceeded":
    "Approving this variation would make the total of approved variations, including this one, exceed the job price. You can reject it instead.",
  // Dispute 裁决状态卡（#824）：三种状态的文案。拆分带金额的一条用前后缀
  // 键拼（t 不支持插值，写法同验收的 payPrefix），写明 Service Fee 不退
  //（ADR 0004：Grab 之后 Service Fee 一律不退）；全退逐项列出退款构成
  //（#3773）；三条都注明裁决为终局（GLOSSARY「Dispute」）。
  "requester.jobDetail.dispute.title": "Dispute",
  "requester.jobDetail.dispute.awaitingOperator":
    "Waiting for the Operator's decision",
  "requester.jobDetail.dispute.reworkOrdered":
    "The worker has been asked to redo the job",
  "requester.jobDetail.dispute.resolvedPrefix": "Decision confirmed: ",
  "requester.jobDetail.dispute.resolved.payWorker":
    "the full amount goes to the worker.",
  // 全退（#3773，ACC-018）：引导句后逐项列出工单金额、Service Fee、
  // Payment Fee 的退回情况，不再只写一句「已全额退款」。费用行是模板键，
  // 页面用 fillTemplate 填 amount；费用行标签沿用 common.term 的两个词。
  // 某项发布时就不收的，值用运营端那两条「Not charged」文案、不显示金额。
  "requester.jobDetail.dispute.resolved.refundRequester.intro":
    "full refund ruling. What was refunded:",
  // 工单金额行（#3903）的标签。钱要等退款派发，值不再是「Refunded
  // {amount}」一句，而是按网关结果分格（文案复用 variationRefund 的三条
  // 状态与 refundTotal.outsideStripe）；标签也不沿用 common.term.jobPrice
  //（那是「价格」，别处仍要用）。
  "requester.jobDetail.dispute.resolved.jobAmountLabel": "Job amount",
  "requester.jobDetail.dispute.resolved.feeNotRefunded":
    "Not refunded ({amount})",
  "requester.jobDetail.dispute.resolved.splitPrefix":
    "the amount was split (refunded to you ",
  "requester.jobDetail.dispute.resolved.splitSuffix":
    ", Service Fee not refunded).",
  "requester.jobDetail.dispute.final": "This decision is final.",
  // Rework 后 Worker 再交证据时，验收区里「确认」之外的另一个操作。
  "requester.jobDetail.dispute.escalate": "Refer to the Operator",
  // escalate 撞上状态变化（409，如 72 小时自动 Acceptance）的冲突文案。
  "requester.jobDetail.dispute.escalateConflict":
    "This job can no longer be escalated here. Refresh to see the latest status.",
  // 质保区块（#1542，#1484 拆 1/2）：已验收的 Job 显示质保到期日；列出
  // 这张 Assignment 的全部 Warranty Claim（#1543），没有未结束的 Claim
  // 且仍在质保期内时给发起表单。一律写完整
  // 的「Warranty Claim」，不单独写 Claim（GLOSSARY「Dispute」把它列为要
  // 避免的词）。九种状态名各一条：键的齐全由
  // app/requester/warranty-claim-status.ts 的 Record 保证。
  "requester.jobDetail.warranty.title": "Warranty",
  "requester.jobDetail.warranty.endsOnPrefix": "Warranty ends on ",
  // 质保期已过、也没有未结束的 Claim：区块只剩到期日和这一句。
  "requester.jobDetail.warranty.ended": "The warranty period has ended.",
  // Guarantee 赔付已达每单上限（#3320）：仍在本单质保期内，但额度用尽，
  // 不再给发起返修申请的表单；提交时 Core 用同一个 isGuaranteeExhausted
  // 拒绝（#3647），两处口径一致。
  "requester.jobDetail.warranty.guaranteeExhausted":
    "This job's Guarantee allowance is used up, so no new Warranty Claim can be requested.",
  "requester.jobDetail.warranty.hint":
    "If something is wrong with the finished work, describe it here and the worker will fix it for free under warranty.",
  "requester.jobDetail.warranty.descriptionLabel": "What needs fixing",
  "requester.jobDetail.warranty.submit": "Request a Warranty Claim",
  "requester.jobDetail.warranty.claimDescriptionTitle":
    "Your Warranty Claim",
  "requester.jobDetail.warranty.statusLabel": "Status",
  "requester.jobDetail.warranty.raisedAtPrefix": "Requested on ",
  "requester.jobDetail.warranty.status.open": "Waiting for Worker response",
  "requester.jobDetail.warranty.status.accepted":
    "Worker accepted the repair",
  "requester.jobDetail.warranty.status.repairSubmitted":
    "Repair submitted, waiting for your review",
  "requester.jobDetail.warranty.status.closed": "Warranty Claim closed",
  "requester.jobDetail.warranty.status.refused":
    "Worker declined the repair",
  "requester.jobDetail.warranty.status.timedOut":
    "Warranty Claim timed out",
  "requester.jobDetail.warranty.status.guaranteed":
    "Refunded under the Guarantee",
  // #3038：guaranteed 且对上了 Guarantee 赔付分录时，状态行带金额，
  // 下一行显示退款状态。status.guaranteed 保留：没对上分录时兜底。
  // 退款状态口径与退款卡一致（#2975 方案 A：failed / 作废待重派也算
  // 处理中）。
  "requester.jobDetail.warranty.guaranteeRefund.amount":
    "Refunded {amount} under the Guarantee",
  // REC-012（#2975 方案 A）：退款处理中（含 failed / 作废）标题不写
  // Refunded；与下面 processing 状态行的「Refund processing」刻意不同，
  // e2e 按 exact 定位不撞车。
  "requester.jobDetail.warranty.guaranteeRefund.amountProcessing":
    "Guarantee refund of {amount} processing",
  "requester.jobDetail.warranty.guaranteeRefund.refunded":
    "Refunded to original payment method",
  "requester.jobDetail.warranty.guaranteeRefund.processing":
    "Refund processing",
  // #3059：原路退款失败、财务已登记线下转账（guarantee_offline_transfers）
  // 后的兜底通道；登记的银行参考号等明细不进页面。
  "requester.jobDetail.warranty.guaranteeRefund.offlineTransferred":
    "Refunded by bank transfer",
  "requester.jobDetail.warranty.status.recoveryEscalated":
    "Recovery of the refund escalated",
  "requester.jobDetail.warranty.status.reassigned":
    "Repair reassigned to another worker",
  // #1595：另派的新 Worker 已提交返修，等 Requester 确认（确认时返修费入账）。
  "requester.jobDetail.warranty.status.reassignedRepairSubmitted":
    "Reassigned repair submitted, waiting for your review",
  // 说明的字段错误码（parseStrictText 的三种）：不回显提交的说明。
  "requester.jobDetail.warranty.error.required":
    "Describe what needs fixing.",
  "requester.jobDetail.warranty.error.invalidCharacters":
    "The description can't contain control characters such as tabs or line breaks.",
  "requester.jobDetail.warranty.error.tooLong":
    "The description must be 500 characters or fewer.",
  // 发起撞上状态变化的 409：未验收 / 质保期已过 / 已有未结束的 Claim /
  // Guarantee 额度用尽（#3647）。
  "requester.jobDetail.warranty.conflict.notAccepted":
    "This job can't have a Warranty Claim yet because it hasn't been accepted. Refresh to see the latest status.",
  "requester.jobDetail.warranty.conflict.periodEnded":
    "The warranty period for this job has ended, so a Warranty Claim can't be requested.",
  "requester.jobDetail.warranty.conflict.alreadyOpen":
    "This job already has a Warranty Claim. Refresh to see its status.",
  // 与 warranty.guaranteeExhausted 同文案：页面隐藏了入口，伪造 POST 撞上
  // 时也要有同样的说明（#3647）。
  "requester.jobDetail.warranty.conflict.guaranteeExhausted":
    "This job's Guarantee allowance is used up, so no new Warranty Claim can be requested.",
  // 确认返修完成（#1583，#1487 拆 2/2）：原 Worker 提交返修后，按钮出现
  // 在已提交返修的那条里；撞上状态变化（已不是「已提交返修」）的 409。
  "requester.jobDetail.warranty.confirmRepair": "Confirm repair is done",
  "requester.jobDetail.warranty.confirmConflict":
    "This Warranty Claim can't be confirmed right now. Refresh to see its latest status.",
  // 返修凭证（#2804）：原 Worker 已提交返修的 Claim 在确认按钮上方显示
  // Worker 交的返修照片与说明（说明的译文走 TranslatedText，这里是标题
  // 和照片 alt）。
  "requester.jobDetail.warranty.repairEvidence": "Repair evidence",
  "requester.jobDetail.warranty.repairNote": "Repair note",
  "requester.jobDetail.warranty.repairPhotoAlt": "Repair photo",
  // 发起质保期 Dispute（#1978，#1335 拆 1/2）：refused / timedOut、还在
  // 质保期内且没有 Dispute 的 Claim 带「发起 Dispute」表单（说明加照片，
  // 与 Worker 发起 Dispute 同一套规则）；提交后这条 Claim 显示等待
  // Operator 裁决。一律写完整的「Dispute」（GLOSSARY「Dispute」把 Claim
  // 列为要避免的词）。照片是辅证、可选（0–5 张）。
  "requester.jobDetail.warranty.dispute.statementLabel":
    "Describe what went wrong (required)",
  "requester.jobDetail.warranty.dispute.photoLabel":
    "Add photos (optional, up to 5)",
  "requester.jobDetail.warranty.dispute.submit": "Raise a Dispute",
  "requester.jobDetail.warranty.dispute.pending":
    "Dispute submitted, waiting for the Operator's decision",
  // 说明的字段错误码（与 Worker 发起 Dispute 同一套）：不回显提交的说明。
  "requester.jobDetail.warranty.dispute.error.statement.required":
    "Please describe what went wrong.",
  "requester.jobDetail.warranty.dispute.error.statement.invalidCharacters":
    "The description contains characters that cannot be saved. Remove special characters and try again.",
  "requester.jobDetail.warranty.dispute.error.statement.tooLong":
    "The description must be 500 characters or fewer.",
  "requester.jobDetail.warranty.dispute.error.photo.tooMany":
    "You can add up to 5 photos.",
  "requester.jobDetail.warranty.dispute.error.photo.tooLarge":
    "One of the photos is too large.",
  "requester.jobDetail.warranty.dispute.error.photo.invalid":
    "The photos couldn't be read. Please choose image files again.",
  "requester.jobDetail.warranty.dispute.error.photo.notImage":
    "The file must be a JPG, PNG, WebP or HEIC image.",
  // 发起撞上状态变化的 409：Claim 已不是可争议的状态（被别处处理、
  // 质保期已过或已有 Dispute）。
  "requester.jobDetail.warranty.dispute.conflict":
    "This Warranty Claim can't be disputed right now. Refresh to see its latest status.",
  // 对接单 Worker 的 Favorite / Block 标记（#739，GLOSSARY「Favorite」
  //「Block」）：未标记时两个按钮；已标记时显示当前状态和「取消」
  //（互斥，后写覆盖，UI 只有一个状态）。不带 Worker 名字。
  "requester.jobDetail.workerMark.title": "This worker",
  "requester.jobDetail.workerMark.markFavorite": "Favorite this worker",
  "requester.jobDetail.workerMark.markBlock": "Block this worker",
  "requester.jobDetail.workerMark.markedFavorite": "Favorited",
  "requester.jobDetail.workerMark.markedBlock": "Blocked",
  "requester.jobDetail.workerMark.unmark": "Remove",
  // 标记 / 取消撞上 Assignment 变化（如 Abandonment 后回 open）的 409。
  "requester.jobDetail.workerMark.conflict":
    "This worker can no longer be marked here. Refresh to see the latest status.",
  // 个人 Requester 的付款页（#1011，#520 拆）：三行金额的标签复用术语键
  // （common.term.*、common.price.total，同详情页的 priceLabels）。
  // #1012 起 Payment Element 与提示也走字典（提交按钮 / 提交中 / 通用
  // 错误 / 暂时无法付款）。
  "requester.pay.metaTitle": "Pay for this job · Worko",
  "requester.pay.title": "Pay for this job",
  "requester.pay.description": "Check the amounts below before you pay.",
  "requester.pay.submit": "Pay now",
  "requester.pay.submitting": "Processing payment…",
  "requester.pay.error":
    "The payment could not be completed. Check your details and try again.",
  "requester.pay.unavailable":
    "Online payment is temporarily unavailable. Please try again later.",
  // Top-up 补付分支（#2123，#1988 拆 1/3）：付款页带 ?topUp= 时显示差额
  // 与 Service Fee 差额两行（ADR 0004 分开列），标题与首次付款分开；
  // 译名按 GLOSSARY，Top-up 写「补付」（zh-CN 同）。
  "requester.pay.topUp.metaTitle": "Pay the top-up · Worko",
  "requester.pay.topUp.title": "Pay the top-up",
  "requester.pay.topUp.amountLabel": "Top-up amount",
  "requester.pay.topUp.serviceFeeLabel": "Service Fee for the top-up",
  // #2125：这笔补付已不能付（PI 已取消 / 金额对不上 / 补付期间降过价）。
  // 「放弃补付」的入口在工单详情页（#2294）。
  "requester.pay.topUp.stale.title": "This top-up can no longer be paid",
  "requester.pay.topUp.stale.body":
    "Cancel this top-up, then change the price again.",
  // #2280：Variation 的补付作废时不能提示重新加价（放弃补付救不回已批准
  // 的 Variation）。#3760 起批准后未付款的 Variation 会过期（ADR 0018），
  // 不再写「2 小时未付按拒绝处理」，按「已过期（未付款）」口径提示。
  "requester.pay.topUp.stale.variation.title": "This top-up is no longer valid",
  "requester.pay.topUp.stale.variation.body":
    "This top-up can no longer be paid. The Variation has expired (unpaid).",
  // #3894：补付失效、但原因不是到期未付款时（到期规则或 void 规则正在取消
  // PI 的窗口、Requester 停在付款页时 PI 被取消、金额对不上）用这条宽泛
  // 正文——「已过期（未付款）」只在 Variation 真的 expiredUnpaid 时才成立。
  "requester.pay.topUp.stale.variation.bodyGeneric":
    "This top-up can no longer be paid. Go back to the job to see its current status.",
  // #3725（PAY-043）：Requester 停在补付付款页期间 PI 被取消、再点付款时，
  // 失效说明复用上面的 stale 键（正文按 topUpKind 与 variationExpiredUnpaid
  // 选），这里只加回 Job 详情页的链接文字（在那里可以重新发起补付）。
  "requester.pay.topUp.expired.backToJob": "Back to the Job",
} as const;
