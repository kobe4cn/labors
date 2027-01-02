// 简体中文字典，Requester 页面的键（requester.*），与 en/requester.ts 的键集合
// 一致（Record<keyof typeof enRequester, string> 强制齐全；全量键在 index.ts 合并处校验）。
import enRequester from "../en/requester";

const zhCN: Record<keyof typeof enRequester, string> = {
  "requester.shell.navLabel": "发单方主导航",
  "requester.shell.mobileNavLabel": "发单方手机导航",
  "requester.jobs.metaTitle": "我的工单 · Worko",
  "requester.jobs.title": "我的工单",
  // 列表含同一 Organization 其他 Member 发的单（#985、#1102），副标题不再
  // 只说「你发布的」：#1163 改成涵盖组织单的说法。Organization 按译名表
  // 译「企业」（#3032）。
  "requester.jobs.description": "你和所在企业发布的工单，最新的在最前面。",
  "requester.jobs.column.title": "标题",
  "requester.jobs.column.status": "状态",
  // Organization 名下的 Job 的名称列（#985，ADR 0007）：Organization 按译名表
  // 译「企业」（#3032），与 zh-CN/operator-job-detail.ts 一致。
  "requester.jobs.column.organization": "企业",
  "requester.jobs.payNow": "去付款",
  "requester.jobs.empty.title": "还没有工单",
  "requester.jobs.empty.description": "发布第一单，工人就可以抢单。",
  // Requester 视角的状态文案（#159）：与 en/requester.ts 同一批 key，
  // 只换 open / grabbed / withdrawn 三个 Worker 视角的说法。
  "requester.status.open": "等待接单",
  "requester.status.grabbed": "已有工人接单",
  "requester.status.withdrawn": "工人已退出",
  // 以 Organization 名义发布、平台还在离线扣款的中间态（#2809，同 en）：
  // 不是「待付款」——那种单要本人去付款页付款，这种单是平台向
  // Organization 绑定的付款方式扣款（ADR 0010），等 webhook。
  "requester.status.processingPayment": "付款处理中",
  // 付款回跳后 webhook 还没到、页面自动等待的中间态（#3406，同 en）：
  // 状态签先换成这个，计满轮询上限回到「待付款」。
  "requester.status.confirmingPayment": "付款确认中",
  // 已判 No-show 的 grabbed 单的详情页状态签（#2660）：No-show 照
  // GLOSSARY 保留英文（同 requester.jobDetail.noShow.title），括注
  // 「未到场」。
  "requester.status.noShow": "No-show（未到场）",
  // 误判申诉成立后的状态签（#2734）：只在 Job 仍是 grabbed（cancelNoShow
  // 成立）时替换 No-show 状态签；Job 已取消 / 重新放出成 open 时照旧
  // 显示 Job 状态（#2734 的 sandcastle:decided 选 A）。No-show 照
  // GLOSSARY 保留英文。
  "requester.status.noShowOverturned": "No-show 已撤销（申诉成立）",
  // 发布工单页（#168）
  "requester.postJob.metaTitle": "发布工单 · Worko",
  "requester.postJob.title": "发布工单",
  "requester.postJob.description":
    "定好一口价和时间窗口——先抢单的工人拿到这一单。",
  "requester.postJob.section.content": "工单内容",
  "requester.postJob.section.schedule": "时间与地点",
  "requester.postJob.section.price": "价格",
  // 发布名义（#1434）：发布页的「以谁的名义发布」下拉与确认步骤回显。
  "requester.postJob.publishAs.label": "发布名义",
  "requester.postJob.publishAs.personal": "以个人名义",
  "requester.postJob.publishAs.unavailable.title":
    "你已不能以这个企业的名义发布",
  "requester.postJob.publishAs.unavailable.body":
    "你的权限可能已变更，请重新选择发布名义。",
  "requester.postJob.publishAs.unavailable.option": "已不可用的企业",
  // 送货字段（#598）：Category 选 delivery（送货 / 取货）时出现；取货
  // 地址是现有地址四字段（#12 的决定 2），送达地址另起一组。
  "requester.postJob.section.pickupAddress": "取货地址",
  "requester.postJob.section.dropoffAddress": "送达地址",
  "requester.postJob.field.title": "工单标题",
  "requester.postJob.field.description": "工单描述",
  "requester.postJob.field.price": "工单价格",
  "requester.postJob.field.price.help":
    "工人拿到这笔金额，平台服务费和支付手续费在此之上另收。",
  "requester.postJob.field.price.helpNoPaymentFee":
    "工人拿到这笔金额，平台服务费在此之上另收。",
  "requester.postJob.field.date": "日期",
  "requester.postJob.field.date.help": "时间均为新西兰本地时间。",
  "requester.postJob.field.start": "开始时间",
  "requester.postJob.field.end": "结束时间",
  // 地址四字段（#382）：street / suburb / city / postcode，发布后 Worker
  // 按 suburb 中心点判可见性（ADR 0009）。
  "requester.postJob.field.addressStreet": "街道地址",
  "requester.postJob.field.addressSuburb": "城区",
  "requester.postJob.field.addressCity": "城市",
  "requester.postJob.field.addressPostcode": "邮编",
  // 地址自动补全（#830，ADR 0011）：隐私说明、映射不到 LINZ 规范名 /
  // resolve ok 但缺字段时的提示（#1156，只提示不拦发布）、候选下拉的
  // aria-label。
  "requester.postJob.address.privacyNote":
    "你在这里输入的地址会发送给 AddressFinder 用于联想候选。",
  "requester.postJob.address.unmatched": "没能自动识别城区或城市，请手动填写。",
  "requester.postJob.address.incomplete":
    "没能自动补全地址，请手动填写缺少的部分。",
  "requester.postJob.address.suggestionsLabel": "候选地址",
  // 送达候选列表的 aria-label（#1834）：不能含「候选地址」——Playwright
  // 的 name 按子串匹配，含了会让取货列表的选择器撞上两个。
  "requester.postJob.address.dropoffSuggestionsLabel": "送达地址候选",
  // 街道框输入说明（#2450）：取货 / 送达共用；文案不能含「候选地址」，
  // 理由同上。
  "requester.postJob.address.streetHelp":
    "输入门牌号和街道名，例如 120 Great South Road，然后从列表中选择。不支持商家名称。",
  // 地址补全 0 条候选（#2451）：只放进街道框下的 role=status，不进
  // streetHelp；文案不能含「候选地址」，理由同上。
  "requester.postJob.address.noMatch":
    "没有找到匹配的地址，可以换个写法，或直接手动填写下面各栏。",
  // 送货字段（#598）：Pickup Reference 按 GLOSSARY 译「提货单号」。
  "requester.postJob.field.dropoffStreet": "送达街道地址",
  "requester.postJob.field.dropoffSuburb": "送达城区",
  "requester.postJob.field.dropoffCity": "送达城市",
  "requester.postJob.field.dropoffPostcode": "送达邮编",
  "requester.postJob.field.pickupReference": "提货单号",
  // 三个送货字段的格式提示（#2424，decided：必填写进 help 前缀，不加原生
  // required、不改 label）。
  "requester.postJob.field.pickupReference.help":
    "必填。只能用字母、数字、空格和 . _ # -，最多 64 个字符。",
  "requester.postJob.field.cargoSize": "货物尺寸",
  "requester.postJob.field.cargoSize.help": "必填。最多 100 个字符。",
  "requester.postJob.field.cargoWeightKg": "重量（kg）",
  "requester.postJob.field.cargoWeightKg.help":
    "必填。整数公斤，1–10000，只填数字（例如 5）。",
  // 所需 Credential（#500）：类型名来自数据库（ADR 0008），只有标签与
  // 说明走字典。
  "requester.postJob.field.requiredCredentials": "所需 Credential",
  "requester.postJob.field.requiredCredentials.help":
    "只有持有全部所选 Credential 的工人才能抢这一单；不选则所有工人都可以抢。",
  "requester.postJob.submit": "确认并付款",
  "requester.postJob.testPayment.title": "测试支付",
  "requester.postJob.testPayment.body": "测试支付，不会真实扣款。",
  // 真实支付网关接入前（#5）生产环境隐藏支付入口（打回 3）
  "requester.postJob.paymentsUnavailable.title": "在线支付尚未开放",
  "requester.postJob.paymentsUnavailable.body":
    "在线支付功能尚未上线，上线后即可在这里发布带付款的工单。",
  // 以 Organization 名义发布的拒绝与扣款失败（#1435）：标题照票面原文，
  // 只用固定字典键——不拼网关的 declineCode、error message，也不出现
  // 付款方式 id / Customer id。Organization 按译名表译「企业」（#3032）。
  // 扣款失败的正文不承诺「扣没扣到钱」：网关抛错时可能已扣成、由
  // webhook 退款，页面上说不了这个准。
  "requester.postJob.orgError.forbidden.title":
    "你没有以这个企业名义发布的权限",
  "requester.postJob.orgError.forbidden.body":
    "请联系这个企业的管理员，或改用个人名义发布。",
  "requester.postJob.orgError.overLimit.title":
    "超过企业给你的单张上限",
  "requester.postJob.orgError.overLimit.body":
    "降低价格后再试，或请联系管理员上调你的上限。",
  "requester.postJob.orgError.noPaymentMethod.title":
    "这个企业还没有绑定付款方式，请联系管理员",
  "requester.postJob.orgError.noPaymentMethod.body":
    "管理员绑定付款方式后，就能以这个企业的名义发布。",
  // #3309：管理员与成员分开提示——管理员自己就能去设置，不再让他也
  // 「联系管理员」。
  "requester.postJob.orgError.noPaymentMethodAdmin.title":
    "这个企业还没有绑定付款方式",
  "requester.postJob.orgError.noPaymentMethodAdmin.body":
    "绑定付款方式后，就能以这个企业的名义发布。",
  "requester.postJob.orgError.noPaymentMethodAdmin.link":
    "去设置付款方式",
  // 402 提示不断言扣款结果（#2005）：有没有扣到钱以详情页真实状态为准。
  "requester.postJob.orgError.paymentFailed.title":
    "这张工单没有发布成功",
  "requester.postJob.orgError.paymentFailed.body":
    "你可以直接重试，或改用个人名义发布。",
  // 503 提示（#3415）：限流时请求没被网关受理，可以断言「未扣款」。
  "requester.postJob.paymentBusy.title": "支付服务繁忙",
  "requester.postJob.paymentBusy.body": "请稍后重试，本次未扣款。",
  "requester.postJob.error.required": "请填写这一项。",
  "requester.postJob.error.invalidPrice": "请输入有效金额，如 150 或 150.50。",
  // 表单长度上限与价格 0 的字段错误（#170）；不回显用户输入。
  "requester.postJob.error.tooLong": "内容太长了。",
  "requester.postJob.error.priceNotPositive": "工单价格必须大于 NZ$0。",
  "requester.postJob.error.priceTooHigh": "工单价格不能超过 NZ$1,000,000。",
  "requester.postJob.error.invalidCharacters": "这一项包含不可见或无法识别的字符。",
  "requester.postJob.error.invalidDate": "请输入有效日期（YYYY-MM-DD）。",
  "requester.postJob.error.invalidTime": "请输入有效时间（HH:MM）。",
  // 地址 postcode 的格式错误（#382）；不回显用户输入。
  "requester.postJob.error.invalidPostcode": "请输入 4 位数字的邮编，如 1062。",
  // Core 拒绝发布的时间窗口错误（#225）：规则在 Core，文案在这里。
  // #983：错误挂在开始时间字段，但日期同样可能是错因，文案引导用户看
  // 整个 Time Window。
  "requester.postJob.error.startInPast": "开始日期和时间不能早于现在。",
  "requester.postJob.error.startTooFar": "开始时间不能晚于发布后 60 天。",
  "requester.postJob.error.endNotAfterStart": "结束时间必须晚于开始时间。",
  // Core 拒绝发布的 Category 错误（#265）：路由暂不传 categoryId，文案先备好（#178 用）。
  "requester.postJob.error.categoryUnavailable": "请选择一个可用的类别。",
  // Core 拒绝发布的 Equipment 错误（#381）；不回显用户输入。用词与复选框
  // 标签一致：说「设备」，设备名逐个照 common.equipment.*（#3809）。
  "requester.postJob.error.equipmentInvalid":
    "请从列表里选择所需设备（轿车、Ute、厢式货车或 Trailer）。",
  // 表单 400 与 Core 拒绝共用的 requiredCredentials 错误（#500）；不回显
  // 用户输入。
  "requester.postJob.error.credentialInvalid": "请从列表里选择 Credential。",
  // 提交令牌格式非法（#1433）：字段是 hidden 的、错误不显示在界面上，
  // 文案只为 errorText 的取值兜底；不回显用户输入。
  "requester.postJob.error.invalidSubmissionToken":
    "这张工单暂时无法提交，请刷新页面后重试。",
  // 发布名义非法（#1434）：正常下拉只会提交空串或列表里的 id，非法值
  // 只来自直接 POST 篡改；不回显用户输入。可读的 403/400/409 提示由
  // #1435 补，这条只为 errorText 的取值兜底。
  "requester.postJob.error.invalidOnBehalfOf":
    "这张工单暂时无法提交，请刷新页面后重试。",
  // 送货字段的两个错误码（#474/#597）；提货单号与送达地址是隐私数据，
  // 文案不回显输入值。
  "requester.postJob.error.deliveryFieldMissing": "请填写这一项。",
  "requester.postJob.error.deliveryFieldInvalid": "请输入有效的内容。",
  // 工单照片的五个错误码（#2300）：规则在 Core（validateJobPhotos 按字节
  // 魔数判类型、张数与大小），文案在这里；不回显用户输入。发布页的照片
  // 控件与错误展示由下一张子票接上，文案先备好（同 #178 的先例）。
  // photosInvalid 正常路径走不到（发布页只提交自己的文件控件产生的
  // 字段），直接 POST 篡改才会触发，文案照 invalidSubmissionToken 兜底。
  "requester.postJob.error.photosInvalid":
    "这张工单暂时无法提交，请刷新页面后重试。",
  "requester.postJob.error.tooManyPhotos": "最多附 5 张照片。",
  "requester.postJob.error.photoTypeInvalid":
    "照片只支持 JPEG、PNG 或 WebP 格式。",
  "requester.postJob.error.photoEmpty": "这张照片是空的。",
  "requester.postJob.error.photoTooLarge": "单张照片不能超过 10 MB。",
  // 照片错误回到主表单时的补充提示（#2301）：照片控件在确认步骤，400
  // 回来后已选照片已丢失，告诉用户回确认步骤重选。
  "requester.postJob.error.photosRetake":
    "照片在确认步骤选择——请回到确认步骤重新选择照片。",
  // Price Guide 区间与偏低提示（#395）：金额与百分比在代码里拼在前后半句之间。
  "requester.postJob.priceGuide.rangePrefix": "建议价格区间：",
  "requester.postJob.priceGuide.belowPrefix": "这一价格比建议区间下限低 ",
  "requester.postJob.priceGuide.belowSuffix": "%，仍可按此价格发布。",
  // 费用预览未选 Category（#3405，PAY-013）：Service Fee 与合计行显示
  // 待计算文案；Category 是保留英文词（terms.ts 的 ZH_CN_KEPT_ENGLISH）。
  "requester.postJob.serviceFeePending": "选择 Category 后计算",
  // 发布确认步骤（#395）：汇总金额，价格偏低时二选一。
  "requester.postJob.review.title": "确认发布",
  "requester.postJob.review.belowTitle": "价格低于建议区间",
  "requester.postJob.review.publish": "仍按此价发布",
  // 费率变动后确认步骤的发布按钮（#3722，FEE-032）：金额已按新费率重算，
  // 按钮据此改口。原键保留：几十处 e2e 靠它定位。
  "requester.postJob.review.publishAtNewTotal": "按新金额发布",
  "requester.postJob.review.edit": "返回修改价格",
  // 照片控件（#2301，#1492 评论 Q4/Q5）：随发布那次请求一起提交；Q5 只是
  // 提示不拍门牌等可定位内容，服务端不识别照片内容。
  "requester.postJob.review.photos.label": "照片（选填，最多 5 张）",
  "requester.postJob.review.photos.help":
    "不要拍门牌等能定位到精确地址的内容。",
  // 预计公开时间（#396）：开放阶段（#15）实现前发布即公开。
  "requester.postJob.publicAt.label": "预计公开时间",
  "requester.postJob.publicAt.immediate": "发布后立即公开",
  // 72 小时自动 Acceptance 告知（#396）：小时数由 ACCEPTANCE_WINDOW_MS
  // 换算后在代码里拼在前后半句之间。数字与中文之间留空格（写法同
  // 「低 40%」），空格放在后缀开头。
  "requester.postJob.review.autoAcceptPrefix": "工人提交完工凭证后，",
  "requester.postJob.review.autoAcceptSuffix": " 小时内未处理将自动验收。",
  // suburb 查不到中心点的超范围提示（#382）：只提示、不拦发布。
  "requester.postJob.review.outOfAreaTitle": "该地址不在可匹配范围内",
  "requester.postJob.review.outOfAreaBody": "工人可能看不到这一单。",
  // 费率排期在确认页停留期间生效（#3425）：发布被服务端拦下、金额已按
  // 新费率重算，等 Requester 核对后再次确认。
  "requester.postJob.review.feeRatesChanged.title": "费率已更新",
  "requester.postJob.review.feeRatesChanged.body":
    "平台服务费或支付手续费已调整，请核对下方新金额后再次确认。",
  "requester.jobDetail.metaTitle": "工单详情 · Worko",
  "requester.jobDetail.descriptionTitle": "工单描述",
  "requester.jobDetail.photosTitle": "照片",
  "requester.jobDetail.photoAlt": "工单照片",
  "requester.jobDetail.backToList": "返回我的工单",
  // Organization 名义的单在页头显示归属组织（#767 拆 2+3）：Organization
  // 按译名表译「企业」（#3032，写法同 zh-CN/operator-job-detail.ts）。
  "requester.jobDetail.organizationLabel": "企业",
  // 详情页的取货 / 送达地址行（#1890 拆 1/2，同 en）：只显示四字段地址，
  // 不显示坐标（ADR 0017）。译名同 requester.postJob.section.pickupAddress
  // 与 worker.assignment.dropoffAddress。
  "requester.jobDetail.pickupAddress": "取货地址",
  // 非送货类的地址行标签（没有取货的概念）。
  "requester.jobDetail.address": "地址",
  "requester.jobDetail.dropoffAddress": "送达地址",
  // 价格卡的合计行（#695 决定 Q1=A，同 en）：待付款、支付失败的单还没
  // 扣款，合计行写明；其余状态用 common.price.total。
  "requester.jobDetail.totalAwaitingPayment": "合计（待付款）",
  "requester.jobDetail.totalNotCharged": "合计（未扣款）",
  // #2809：Organization 名义等扣款结果的单，与状态签「付款处理中」一致。
  "requester.jobDetail.totalProcessingPayment": "合计（付款处理中）",
  // #3423：个人付款回跳等 webhook（#3406 的 confirming 状态），与状态签
  // 「付款确认中」一致；轮询计满后一起回落「合计（待付款）」。
  "requester.jobDetail.totalConfirmingPayment": "合计（付款确认中）",
  // 付款回跳后的自动等待（#1874，同 en）：等待期间这条提示替代「去付款」
  // 按钮，付款确认后页面自动切到新状态。
  "requester.jobDetail.confirmingPayment.title": "付款确认中",
  "requester.jobDetail.confirmingPayment.body":
    "正在等待支付结果确认，通常只需几秒，页面会自动更新，无需手动刷新。",
  // Organization 名义扣款的中间态提示（#2809，同 en）：等 webhook 推进
  // 期间显示，页面自动重新取数。
  "requester.jobDetail.orgCharging.title": "正在扣款",
  "requester.jobDetail.orgCharging.body":
    "正在向企业的付款方式扣款，稍后自动更新。",
  // 工单详情的验收区（#239）：只在待验收（evidenceSubmitted）时出现。
  "requester.jobDetail.acceptance.title": "对比照片并验收",
  // 已验收后的只读完工凭证块（#2437）：规范译名 terms.ts「Completion
  // Evidence」；小标题沿用 acceptance.before / .after / .note。
  "requester.jobDetail.completionEvidence.title": "完工凭证",
  "requester.jobDetail.acceptance.before": "开工前",
  "requester.jobDetail.acceptance.after": "完工后",
  "requester.jobDetail.acceptance.note": "完工说明",
  "requester.jobDetail.acceptance.submit": "确认验收",
  "requester.jobDetail.acceptance.confirmTitle": "确认验收",
  // t 不支持插值：金额在代码里拼在前半句后面。
  "requester.jobDetail.acceptance.payPrefix": "将向工人支付 ",
  "requester.jobDetail.acceptance.confirm": "确认",
  // Core 拒绝（已验收 / 状态已被别处推进）时的 409 文案，不回显英文 message。
  "requester.jobDetail.acceptance.conflict":
    "这一单当前无法在这里验收，刷新后查看最新状态。",
  // 定位核对（#1901，ADR 0017）：验收两栏照片下的距离行。{m} / {km} 由
  // 代码 split/join 填；估算是没有精确坐标时按 suburb 中心点的估算，
  // 不判定偏离。标记按译名表「定位偏离」（terms.ts，zh-CN 不写英文）。
  // 精确距离不提对比点：送货单取货 / 完工分别对比取货 / 送达地址。
  "requester.jobDetail.acceptance.checkDistance.exact.meters": "相距 {m} 米",
  "requester.jobDetail.acceptance.checkDistance.exact.km":
    "相距 {km} 公里",
  "requester.jobDetail.acceptance.checkDistance.estimate":
    "约 {km} 公里（按城区估算）",
  "requester.jobDetail.acceptance.checkDistance.mismatch": "定位偏离",
  // 签到进度卡（#3834，CHK-001/007）：工人已签到、还没交完工证据时显示
  // 签到时间与定位核对行；距离与 Mismatch 文案复用上面的 checkDistance.*。
  // 标题按译名表「Check-in → 到场签到」（terms.ts），与工人端签到区、
  // 运营端同一写法。
  "requester.jobDetail.checkIn.title": "到场签到",
  "requester.jobDetail.checkIn.time": "签到时间",
  // 验收卡里的打回表单（#768，GLOSSARY「Rework」：返工，不用「返修」）：
  // 理由 + 多选照片，提交后 Assignment 进入返工（Worker 重做后再交完工
  // 凭证）。照片错误文案与 Worker 完工表单共用 worker.assignment.error.photo.*。
  "requester.jobDetail.reject.title": "不满意？打回并要求返工",
  "requester.jobDetail.reject.reasonLabel": "打回理由",
  "requester.jobDetail.reject.photoLabel": "问题的照片",
  "requester.jobDetail.reject.submit": "打回并要求返工",
  // 第二轮（#990）：再提交会直接进 Dispute，不是返工。术语：Dispute
  // 保留英文，Operator 写「运营」。
  "requester.jobDetail.reject.disputeTitle": "提交 Dispute",
  "requester.jobDetail.reject.disputeHint":
    "这单已经打回返工过一次。再次提交会转为 Dispute，由运营裁决，裁决前不会放款。",
  "requester.jobDetail.reject.disputeSubmit": "提交 Dispute",
  // 打回撞上状态变化（已验收 / 已进过 Dispute）的 409 文案。
  "requester.jobDetail.reject.conflict":
    "这一单当前无法在这里打回，刷新后查看最新状态。",
  // 理由的字段错误码（parseStrictText 的三种）。
  "requester.jobDetail.reject.error.reason.required": "请填写打回理由。",
  "requester.jobDetail.reject.error.reason.invalidCharacters":
    "打回理由不能包含制表符、换行等控制字符。",
  "requester.jobDetail.reject.error.reason.tooLong":
    "打回理由不能超过 500 字。",
  // 打回记录（#1614）：Requester 自己的工单详情页按先后列出每一次打回的
  // 原因和照片。译名同打回表单（requester.jobDetail.reject.*）与 Worker 端
  // 的打回原因卡片（worker.assignment.lastRejection.*）：「打回」「打回照片」。
  "requester.jobDetail.rejections.title": "打回记录",
  "requester.jobDetail.rejections.rejectedAtPrefix": "打回时间：",
  "requester.jobDetail.rejections.photoAlt": "打回照片",
  // Grab 前的改价与取消（#394）：入口只对 open 的单显示。
  "requester.jobDetail.manage.title": "改价或取消",
  "requester.jobDetail.changePrice.label": "新的工单价格",
  "requester.jobDetail.changePrice.submit": "更新价格",
  // 路由层自有的两个改价字段错误码（#394）：parsePrice 的错误码复用
  // requester.postJob.error.*，这两个键是本页自己的。
  "requester.jobDetail.changePrice.error.priceUnchanged":
    "新价格与当前价格相同。",
  "requester.jobDetail.changePrice.error.priceIncreaseUnavailable":
    "在线支付尚未开放，暂时不能加价；可以降价或取消工单。",
  // 以 Organization 名义加价的权限与上限（#1038 决定 B、#867）：403 与
  // 400 各一条，不显示具体上限金额以外的组织信息。Organization 按译名表
  // 译「企业」（#3032）。
  "requester.jobDetail.changePrice.error.paymentNotAuthorized":
    "你没有使用企业付款方式加价的权限。",
  "requester.jobDetail.changePrice.error.paymentLimitExceeded":
    "加价后的总额超过你对企业单张付款的上限。",
  // 无付款权限的 Member 的加价提示（#3421，ADR 0010）：改价表单保留
  // 降价，提示常驻输入框下方；加价被拒的错误文案用上面的
  // paymentNotAuthorized。写法同 topUp.noPermission。
  "requester.jobDetail.changePrice.noIncreasePermission": "加价需要由有付款权限的成员操作",
  // 待补付（#2124，ADR 0018）：价格明细旁的徽章、到账后生效的新价格与
  // 去付款页的入口；金额行在下面的链接上方。Top-up 按术语表译「补付」
  //（#2123 的付款页同一口径）。
  "requester.jobDetail.topUp.pendingBadge": "待补付",
  "requester.jobDetail.topUp.payLink": "去付款",
  // 放弃补付（#2294，ADR 0018）：详情页的按钮与二次确认；stale 是补付
  // 期间降过价——不再给付款链接，只给放弃。abandonFailed 是放弃时 PI
  // 已扣款成功（不能作废，confirmTopUp 兜底）；abandonFirst 是加价撞上
  // 一笔已失效的待补付；pendingFirst 是加价撞上一笔未失效但目标价不同
  // 的待补付（PCH-007），文案带那笔的新价。
  "requester.jobDetail.topUp.abandon": "放弃补付",
  "requester.jobDetail.topUp.abandonConfirmTitle": "确定放弃这笔补付吗？",
  "requester.jobDetail.topUp.abandonConfirmBody":
    "将取消这笔待补付的付款，工单价格保持不变。",
  // 补付权限（#2353，ADR 0010）：没有付款权限的 Member 看到的提示，
  //「去付款」「放弃补付」两个按钮都不给；abandonConfirmAmount 是确认
  // 框里金额行的标签（金额由 <Money> 单独渲染，t 不支持插值）。
  "requester.jobDetail.topUp.noPermission": "需要由有付款权限的成员完成补付",
  "requester.jobDetail.topUp.abandonConfirmAmount": "待补付金额（含平台服务费和支付手续费）",
  // 确认框第二行（R5-18，#3021）：放弃后工单恢复到的价格（当前已付
  // 价格），金额由 <Money> 单独渲染。
  "requester.jobDetail.topUp.abandon.priceAfter": "放弃后的工单价格",
  "requester.jobDetail.topUp.stale": "价格已变，这笔补付已失效",
  "requester.jobDetail.topUp.abandonFailed": "这笔补付已经付款成功，无法放弃",
  "requester.jobDetail.topUp.abandonFirst": "已有一笔失效的待补付，请先放弃再改价",
  "requester.jobDetail.topUp.pendingFirst":
    "已有一笔改价到 {price} 的待补付，请先付款或放弃这笔补付后再改价",
  "requester.jobDetail.cancelJob.submit": "取消工单",
  "requester.jobDetail.cancelJob.confirmTitle": "取消这一单",
  // Grab 前取消的确认框正文：下面跟退款金额（工单价格、平台服务费，付过
  // 支付手续费时再加一行；分开展示，ADR 0004），标签都带「（退回）」
  //（#3808）。
  "requester.jobDetail.cancelJob.refundBody": "取消后将退还这一单已支付的金额：",
  // Grab 后取消的确认框正文（#784）：金额行复用 postGrabCancel 的标签
  //（与取消后的金额卡一致）；Call-out Fee 不译（GLOSSARY 的 Avoid）。
  // #2810：正文按「这次实际要付的 Call-out Fee 是否大于 0」选，不再按
  // 「是否已签到」——已签到但这次不付（签到不在 Time Window 内或没带
  // 定位）用第三段文案说明原因。支付手续费 Grab 后同样不退（ADR 0033
  // §6，#3020）。
  "requester.jobDetail.cancelJob.afterGrabBody":
    "工人还未签到，取消将退还这一单已托管的工单价格，平台服务费与支付手续费不退：",
  "requester.jobDetail.cancelJob.afterCheckInBody":
    "工人在时间窗口内且带定位签到，取消将支付本次上门的 Call-out Fee 给工人、退回余额，平台服务费与支付手续费不退：",
  "requester.jobDetail.cancelJob.afterCheckInNoCallOutBody":
    "工人已签到，但不是在时间窗口内带定位签到，这次不支付 Call-out Fee；取消将退还这一单已托管的工单价格，平台服务费与支付手续费不退：",
  // No-show 后取消的确认框正文（#2602，ADR 0022）：工人没有履约，
  // 平台服务费一并全额退（ADR 0004 边界 1 的例外）；支付手续费 No-show
  // 也全退（ADR 0033 §6，#3020）。下面跟退回金额（分开展示，ADR 0004）。
  "requester.jobDetail.cancelJob.noShowRefundBody":
    "工人已被判 No-show（未到场）。取消将全额退还这一单已支付的金额：",
  // 全退确认框的三行退款标签（#3808，REF-005 / REF-015）：Grab 前取消与
  // No-show 后取消都是三项全额退，共用这一组、都标明「退回」（Payment
  // Fee 标为退回见 #3020；净额为 0 的旧快照不出该行）。价格明细卡照旧
  // 用术语标签，不带后缀。
  "requester.jobDetail.cancelJob.jobPriceRefunded": "工单价格（退回）",
  "requester.jobDetail.cancelJob.serviceFeeRefunded":
    "平台服务费（退回）",
  "requester.jobDetail.cancelJob.paymentFeeRefunded":
    "支付手续费（退回）",
  // No-show 卡片（#2603）：工人被判 No-show 且 Job 仍是 grabbed 时显示。
  // 自动取消时限只做展示（判定后 2 小时与时间窗结束取较早者，#2602 的
  // noShowAutoCancelAt）；真到期由调度进程取消（#2553）。No-show 照
  // GLOSSARY 保留英文（同 worker.assignment.noShow.title）。退款金额两行
  // 照 ADR 0004 分开展示；refundNote 写明取消即全退，#3445 起按支付
  // 手续费净额是否大于 0 二选一（同 en，键名两份字典一致）。
  "requester.jobDetail.noShow.title": "工人已被判定 No-show（未到场）",
  "requester.jobDetail.noShow.titleOverturned": "No-show 判定已撤销",
  "requester.jobDetail.noShow.markedAt": "判定时间",
  "requester.jobDetail.noShow.autoCancelAt": "自动取消时限",
  "requester.jobDetail.noShow.refundNote":
    "取消后，工单价格与平台服务费将全额退还。",
  "requester.jobDetail.noShow.refundNoteWithPaymentFee":
    "取消后，工单价格、平台服务费和支付手续费将全额退还。",
  "requester.jobDetail.noShow.cancelAndRefund": "取消并全额退款",
  // 取消后的说明（#2684）：Job 已取消（手动或自动取消）时卡片只剩这句。
  // 用「将」：退款走 Stripe 异步到账，下方退款卡同时显示「退款处理中」。
  "requester.jobDetail.noShow.cancelledNote": "本单已取消，工单价格与平台服务费将全额退还。",
  // 收过支付手续费的单取消后改用下面这条（#3582）：与取消前的
  // refundNoteWithPaymentFee 同口径；手续费为 0 时沿用 cancelledNote。
  "requester.jobDetail.noShow.cancelledNoteWithPaymentFee":
    "本单已取消，工单价格、平台服务费和支付手续费将全额退还。",
  // 重新放出（#2660）：门槛满足时才显示的次要按钮；放出后 Job 回
  // open，其他 Worker 可以再抢单。
  "requester.jobDetail.noShow.reopen": "重新放出",
  // 延长重新放出（#2706）：门槛不满足但延长到 X（now + 宽限 + 60 分钟
  // 路程）就满足时的提示、结束时间输入框与「延长并重新放出」按钮；
  // 延长到上限（原结束时间 + 12 小时）也不够时只有 extendImpossible
  // 一句。时间串在服务端按阅读者语言拼好。
  "requester.jobDetail.noShow.extendHint": "延长到 {time} 之后即可重新放出",
  "requester.jobDetail.noShow.extendImpossible":
    "最多只能延长到 {time}，仍不够重新放出",
  "requester.jobDetail.noShow.extendEndLabel": "新的结束时间",
  "requester.jobDetail.noShow.extendInvalid": "结束时间无效",
  // 延长超上限（#2816 X11）：newEnd 晚于原结束时间 + 12 小时的 maxReopenEnd
  // 时，字段错误写明最晚能延到几点。{time} 是上限时刻（服务端按阅读者
  // 语言格式化），由调用方替换（t 不支持插值，写法同 extendHint 的 {time}）。
  "requester.jobDetail.noShow.extendTooLate": "最晚只能延到 {time}",
  "requester.jobDetail.noShow.extendReopen": "延长并重新放出",
  // 误判申诉成立后的卡片（#2734）：卡片只显示标记（与状态签共用
  // requester.status.noShowOverturned）、裁定时间一行与时间线，没有
  // 时限、退款和按钮。时间线两个节点的标签由 noShowTimelineItems 的
  // 调用方传入，key 与 Worker / Operator 字典各自独立。
  "requester.jobDetail.noShow.overturnedAt": "撤销时间",
  "requester.jobDetail.noShow.timelineNode": "No-show",
  "requester.jobDetail.noShow.timelineNode.appealUpheld": "申诉成立",
  // 发布时金额卡（#695 拆 4d-4）：Grab 前取消的单显示发布那一刻的价格。
  "requester.jobDetail.originalAmounts.title": "发布时金额",
  // 取消后的退款金额区标题。
  "requester.jobDetail.refund.title": "已退款",
  // 退款合计行（#3020）：取消确认框（全退路径）与已退款卡（三项全退
  // 齐全时）的合计，等于显示的退款分项之和。样式照 PriceBreakdown 的
  // 合计行。
  "requester.jobDetail.refundTotal": "退款合计",
  // 合计的两行拆分（#3718，REF-035 方案 A）：取消前有人在 Stripe 后台
  // 网关外退过款时，已退款卡合计下分出这两行，之和等于合计。
  "requester.jobDetail.refundTotal.platform": "平台已退",
  "requester.jobDetail.refundTotal.outsideStripe": "已在 Stripe 直接退回",
  // 退款已提交、网关还没退（或差额没退出去）的区（#1875）。
  "requester.jobDetail.refundProcessing.title": "退款处理中",
  "requester.jobDetail.refundProcessing.note":
    "退款已提交，通常几分钟到几个工作日到账。",
  // 差额记录是终止状态（#2335 拍板：推翻 #1852 的「差额按处理中显示」）：
  // 单独成卡，每行先出分录标签，再出已退与差额两个金额（fillTemplate
  // 填充，分开写不合并）。标题不与「已退款」/「退款处理中」相同。
  "requester.jobDetail.refundShortfall.title": "退款差额",
  "requester.jobDetail.refundShortfall.line":
    "已退 {refunded}，差额 {shortfall} 不会自动退回。",
  // Variation 退款卡（#3049，#3015 拆 2/4）：开始前放弃退回的 Variation
  // 三项与合计，按每次放弃一组。「Variation」「平台服务费」「支付手续
  // 费」按 GLOSSARY 译名；每行按网关结果显示已退 / 处理中，差额终态另
  // 标不自动退。合计行复用上面的 refundTotal。
  "requester.jobDetail.variationRefund.title": "Variation 退款",
  // #3308：行名与运营端放弃行对齐（「Variation 金额退款」等），不再带
  // 「追加」；待批准 Variation 区的「追加金额」是另一组键，不在本票范围。
  "requester.jobDetail.variationRefund.amountLabel": "Variation 金额",
  "requester.jobDetail.variationRefund.serviceFeeLabel": "Variation 平台服务费",
  "requester.jobDetail.variationRefund.paymentFeeLabel": "Variation 支付手续费",
  "requester.jobDetail.variationRefund.refundedLabel": "已退",
  "requester.jobDetail.variationRefund.processingLabel": "退款处理中",
  "requester.jobDetail.variationRefund.notAutoRefundedLabel": "不会自动退回",
  // 降价退款卡（#3702，REF-007/REF-051）：Grab 前降价立即退的差价，每次
  // 降价一组两行（支付手续费不退，ADR 0033 §6）。状态行复用上面
  // variationRefund 的三个状态文案，合计行复用 refundTotal。
  "requester.jobDetail.priceReductionRefund.title": "降价退款",
  "requester.jobDetail.priceReductionRefund.jobPriceLabel": "工单价格",
  "requester.jobDetail.priceReductionRefund.serviceFeeLabel": "平台服务费",
  // Grab 后取消的金额卡（#893）：金额全部取自账本，不用「结算」
  // （GLOSSARY 把 Settlement 列为 Avoid）；分行展示，不加合计
  // （ADR 0004 第 4 条）。
  "requester.jobDetail.postGrabCancel.title": "取消后的金额",
  "requester.jobDetail.postGrabCancel.refund": "退回工单价格",
  // 网关还没退（或差额没退出去）时的同一行（#1876）。
  "requester.jobDetail.postGrabCancel.refundProcessing": "工单价格退款处理中",
  // 差额记录的终态行（#2335）：不会自动退回的部分，与已退 / 处理中
  // 两行分开，各自带金额。
  "requester.jobDetail.postGrabCancel.refundShortfall":
    "工单价格差额（不会自动退回）",
  "requester.jobDetail.postGrabCancel.callOutFee": "Call-out Fee（付给工人）",
  "requester.jobDetail.postGrabCancel.serviceFeeKept": "平台服务费（不退）",
  // 支付手续费 Grab 后不退（ADR 0033 §6，#3020）：金额大于 0 才出该行。
  "requester.jobDetail.postGrabCancel.paymentFeeKept": "支付手续费（不退）",
  // 开工后 Abandonment 过期的单（#637）：提示 + 「重新发布」链接（带
  // ?from= 预填发布页）。提示里工单价格与平台服务费分开写、不合并成一
  // 个金额（ADR 0004）。网关还没退时用 processing 变体（#1876）。支付
  // 手续费 Grab 后不退（ADR 0033 §6，#3020）。
  // 付了支付手续费的单用带 {paymentFee} 金额的 *PaymentFee 变体；0（旧
  // 快照平台承担）用不提支付手续费的原文案。
  "requester.jobDetail.republish.hint":
    "工人在开工后放弃了这单，工单价格已退回，平台服务费不退；可以一键重新发布",
  "requester.jobDetail.republish.hintPaymentFee":
    "工人在开工后放弃了这单，工单价格已退回，平台服务费不退，支付手续费（{paymentFee}）也不退；可以一键重新发布",
  "requester.jobDetail.republish.hintProcessing":
    "工人在开工后放弃了这单，工单价格退款处理中，平台服务费不退；可以一键重新发布",
  "requester.jobDetail.republish.hintProcessingPaymentFee":
    "工人在开工后放弃了这单，工单价格退款处理中，平台服务费不退，支付手续费（{paymentFee}）也不退；可以一键重新发布",
  // 差额是终态（#2335）：partial 变体——已退与差额两个金额由页面用
  // fillTemplate 填充（分开写，不合并成一个总数）。
  "requester.jobDetail.republish.hintShortfall":
    "工人在开工后放弃了这单，工单价格已退 {refunded}，差额 {shortfall} 不会自动退回，平台服务费不退；可以一键重新发布",
  "requester.jobDetail.republish.hintShortfallPaymentFee":
    "工人在开工后放弃了这单，工单价格已退 {refunded}，差额 {shortfall} 不会自动退回，平台服务费不退，支付手续费（{paymentFee}）也不退；可以一键重新发布",
  "requester.jobDetail.republish.link": "重新发布",
  // 再发一单（#3095，ADR 0026：复制旧单预填替代草稿）：本人非过期单
  // 详情页的次级链接，打开发布页按旧单预填。
  "requester.jobDetail.copyJob.link": "再发一单",
  // 支付失败的单只读（#1414，#695 决定 Q2=A）：提示、「从我的单里隐藏」
  // 按钮、去发布页的链接；409 的冲突文案单独一条（不落到 editConflict）。
  "requester.jobDetail.paymentFailed.hint":
    "支付失败，这张单只读；要继续请重新发布一张新单。",
  "requester.jobDetail.paymentFailed.hide": "从我的单里隐藏",
  "requester.jobDetail.paymentFailed.newJob": "发布新单",
  "requester.jobDetail.paymentFailed.hideConflict":
    "这张单现在不能隐藏，请刷新页面。",
  "requester.jobDetail.payNow": "去付款",
  // 改价 / 取消撞上状态变化（409）的冲突文案；验收的见 acceptance.conflict。
  // 取消确认时阶段或价格已变（#784 审查、#3200）：页面已重读，按新金额再确认。
  "requester.jobDetail.cancelJob.stale":
    "打开页面后工单的状态或价格有变化，取消的金额可能不同。请查看更新后的金额再确认。",
  // 价格变化导致的取消落败（#3203、#3324）：与 stale 区分开，点明是价格变了。
  "requester.jobDetail.cancelJob.priceStale":
    "价格已变化，取消的金额可能不同。请查看更新后的金额再确认。",
  // 状态被并发请求改过导致的取消落败（CAN-024、#3828）：服务端重读了
  // Job，点明当前状态。{status} 是按阅读者语言取的状态徽章文案。
  "requester.jobDetail.cancelJob.statusStale":
    "工单当前状态是「{status}」，不能按刚才看到的金额取消。请查看更新后的内容再操作。",
  // 改价一侧的价格落败（#3435）：状态没变、只有价格变了，点明当前价，
  // 让发单方确认后再改。{price} 由页面按语言格式化。
  "requester.jobDetail.changePrice.priceStale":
    "价格刚刚被改为 {price}，请确认后再改价",
  "requester.jobDetail.editConflict":
    "这一单的状态已变化，无法在这里改价或取消，刷新后查看最新状态。",
  // 待批准 / 已回应的 Variation 区（#602）：追加金额与追加的平台服务费
  // 分开展示（ADR 0004 第 4 条），不合并成一个数。
  "requester.jobDetail.variation.title": "工人提出的 Variation",
  "requester.jobDetail.variation.amountLabel": "追加金额",
  "requester.jobDetail.variation.noteLabel": "追加说明",
  "requester.jobDetail.variation.serviceFeeLabel": "追加的平台服务费",
  // 批准后的几行（在价格明细下方）：#3012 起另有支付手续费一行（旧快照
  // 为 0 不显示）和本节小计——小计只合计本节、不并入上方「合计应付」，
  // 不复用 common.price.total（待批准卡已用 "Total due"）。
  "requester.jobDetail.variation.approvedAmountLabel": "已批准的追加金额",
  "requester.jobDetail.variation.subtotal": "小计",
  "requester.jobDetail.variation.approve": "批准",
  "requester.jobDetail.variation.reject": "拒绝",
  // 网关不支持追加扣款（paymentAvailable false）时待批准卡片的说明
  //（#1854，方案 C）。
  "requester.jobDetail.variation.approveUnavailable":
    "暂不支持在线批准追加付款。你可以拒绝，或者先通过聊天和工人沟通。",
  "requester.jobDetail.variation.approvedSection":
    "已批准的 Variation（另行扣款，不含在上方合计中）",
  // 已因开始前放弃而退款的那笔 Variation 的行标签（#3049）：金额与
  // 小计口径不变（#3014 只算当前 Assignment），标签只说明这笔已退款。
  "requester.jobDetail.variation.refundedByAbandonment":
    "已退款（工人开工前放弃）",
  "requester.jobDetail.variation.rejected": "已拒绝",
  // 最后一条 Variation 已过期（未付款）卡片的状态名与说明（#3761；状态
  // 名口径见 ADR 0018、#3760）：译名与运营端 disputeEvidence、通知里的
  // 口径一致，不跨命名空间复用。
  "requester.jobDetail.variation.expiredUnpaid": "已过期（未付款）",
  "requester.jobDetail.variation.expiredUnpaidBody":
    "因未在期限内付款，该 Variation 已过期",
  // 批准 / 拒绝撞上状态变化（409）的冲突文案（含满 2 小时视为已拒绝）。
  "requester.jobDetail.variation.conflict":
    "这条 Variation 已无法在这里回应，刷新后查看最新状态。",
  // 批准时超出累计上限的 409（#727、#643）：不是状态冲突，Variation 仍可拒绝。
  // #2162 起显示在待批准卡片内，文案说明超的是「已批准合计（含本笔）」。
  "requester.jobDetail.variation.capExceeded":
    "已批准的 Variation 加上这笔的合计会超过这单的价格，无法批准，可以选择拒绝。",
  // Dispute 裁决状态卡（#824）：三种状态的文案。拆分带金额的一条用前后缀
  // 键拼（t 不支持插值），写明平台服务费不退（ADR 0004：Grab 之后一律
  // 不退）；全退逐项列出退款构成（#3773）；三条都注明裁决为终局
  //（GLOSSARY「Dispute」）。
  "requester.jobDetail.dispute.title": "Dispute 裁决",
  "requester.jobDetail.dispute.awaitingOperator": "等待运营裁决",
  "requester.jobDetail.dispute.reworkOrdered": "已要求工人返工",
  "requester.jobDetail.dispute.resolvedPrefix": "裁决已确认：",
  "requester.jobDetail.dispute.resolved.payWorker": "全额付给工人。",
  // 全退（#3773，ACC-018）：引导句后逐项列出工单金额、平台服务费、支付
  // 手续费的退回情况，不再只写一句「全额退给你」。费用行是模板键，页面
  // 用 fillTemplate 填 amount；费用行标签沿用 common.term 的两个词。某项
  // 发布时就不收的，值用运营端那两条「不收」文案、不显示金额。
  "requester.jobDetail.dispute.resolved.refundRequester.intro":
    "全额退款，退款构成：",
  // 工单金额行（#3903）的标签。钱要等退款派发，值不再是「已退 {amount}」
  // 一句，而是按网关结果分格（文案复用 variationRefund 的三条状态与
  // refundTotal.outsideStripe）；标签也不沿用 common.term.jobPrice
  //（那是「工单价格」，别处仍要用）。
  "requester.jobDetail.dispute.resolved.jobAmountLabel": "工单金额",
  "requester.jobDetail.dispute.resolved.feeNotRefunded": "不退（{amount}）",
  "requester.jobDetail.dispute.resolved.splitPrefix": "按比例拆分（退给你 ",
  "requester.jobDetail.dispute.resolved.splitSuffix": "，平台服务费不退）。",
  "requester.jobDetail.dispute.final": "裁决为终局",
  // Rework 后 Worker 再交证据时，验收区里「确认」之外的另一个操作。
  "requester.jobDetail.dispute.escalate": "交运营终裁",
  // escalate 撞上状态变化（409，如 72 小时自动 Acceptance）的冲突文案。
  "requester.jobDetail.dispute.escalateConflict":
    "这一单已无法在这里交运营终裁，刷新后查看最新状态。",
  // 质保区块（#1542，#1484 拆 1/2）：已验收的 Job 显示质保到期日；列出
  // 这张 Assignment 的全部 Warranty Claim（#1543），没有未结束的 Claim
  // 且仍在质保期内时给发起表单。Warranty
  // Claim 在 GLOSSARY 没有中文译名，界面按 #1542 的代拍板写「返修申请」
  //（Rework 词条：返修指 Warranty Claim），不写「售后」「投诉」；Worker /
  // Job 用术语表的译名。
  "requester.jobDetail.warranty.title": "质保",
  "requester.jobDetail.warranty.endsOnPrefix": "质保到期日：",
  // 质保期已过、也没有未结束的 Claim：区块只剩到期日和这一句。
  "requester.jobDetail.warranty.ended": "质保期已结束。",
  // Guarantee 赔付已达每单上限（#3320）：仍在本单质保期内，但额度用尽，
  // 不再给发起返修申请的表单；提交时 Core 用同一个 isGuaranteeExhausted
  // 拒绝（#3647），两处口径一致。
  "requester.jobDetail.warranty.guaranteeExhausted":
    "本单的 Guarantee 额度已用完，不能再发起返修申请。",
  "requester.jobDetail.warranty.hint":
    "已完工的部分有问题？写明需要返修的地方，工人会在质保期内免费返修。",
  "requester.jobDetail.warranty.descriptionLabel": "需要返修的问题",
  "requester.jobDetail.warranty.submit": "发起返修申请",
  "requester.jobDetail.warranty.claimDescriptionTitle": "你发起的返修申请",
  "requester.jobDetail.warranty.statusLabel": "状态",
  "requester.jobDetail.warranty.raisedAtPrefix": "发起时间：",
  "requester.jobDetail.warranty.status.open": "等待工人回应",
  "requester.jobDetail.warranty.status.accepted": "工人已接受返修",
  "requester.jobDetail.warranty.status.repairSubmitted": "已提交返修，等待你确认",
  "requester.jobDetail.warranty.status.closed": "返修申请已关闭",
  "requester.jobDetail.warranty.status.refused": "工人拒绝返修",
  "requester.jobDetail.warranty.status.timedOut": "返修申请超时",
  "requester.jobDetail.warranty.status.guaranteed": "已由 Guarantee 赔付",
  // #3038：guaranteed 且对上了 Guarantee 赔付分录时，状态行带金额，
  // 下一行显示退款状态（口径同英文；#2975 方案 A：失败 / 作废待重派
  // 也算处理中）。status.guaranteed 保留：没对上分录时兜底。
  "requester.jobDetail.warranty.guaranteeRefund.amount":
    "已由 Guarantee 赔付 {amount}",
  // REC-012：退款处理中（含失败 / 作废）标题不写已退款；与 processing
  // 状态行的「退款处理中」刻意不同，e2e 按 exact 定位不撞车。
  "requester.jobDetail.warranty.guaranteeRefund.amountProcessing":
    "Guarantee 赔付 {amount} 退款处理中",
  "requester.jobDetail.warranty.guaranteeRefund.refunded": "已退回原支付方式",
  "requester.jobDetail.warranty.guaranteeRefund.processing": "退款处理中",
  // #3059：原路退款失败、财务已登记线下转账后的兜底通道。
  "requester.jobDetail.warranty.guaranteeRefund.offlineTransferred":
    "已通过线下转账退回",
  "requester.jobDetail.warranty.status.recoveryEscalated": "Recovery 追偿已升级",
  "requester.jobDetail.warranty.status.reassigned": "已改派其他工人返修",
  // #1595：另派的新 Worker 已提交返修，等 Requester 确认。
  "requester.jobDetail.warranty.status.reassignedRepairSubmitted":
    "另派返修已提交，等你确认",
  // 说明的字段错误码（parseStrictText 的三种）：不回显提交的说明。
  "requester.jobDetail.warranty.error.required": "请写明需要返修的问题。",
  "requester.jobDetail.warranty.error.invalidCharacters":
    "说明不能包含制表符、换行等控制字符。",
  "requester.jobDetail.warranty.error.tooLong": "说明不能超过 500 字。",
  // 发起撞上状态变化的 409：未验收 / 质保期已过 / 已有未结束的 Claim /
  // Guarantee 额度用尽（#3647）。
  "requester.jobDetail.warranty.conflict.notAccepted":
    "这一单还没有验收，暂时不能发起返修申请，刷新后查看最新状态。",
  "requester.jobDetail.warranty.conflict.periodEnded":
    "这一单的质保期已结束，不能再发起返修申请。",
  "requester.jobDetail.warranty.conflict.alreadyOpen":
    "这一单已经有一张进行中的返修申请，刷新后查看它的状态。",
  // 与 warranty.guaranteeExhausted 同文案：页面隐藏了入口，伪造 POST 撞上
  // 时也要有同样的说明（#3647）。
  "requester.jobDetail.warranty.conflict.guaranteeExhausted":
    "本单的 Guarantee 额度已用完，不能再发起返修申请。",
  // 确认返修完成（#1583，#1487 拆 2/2）：原 Worker 提交返修后，按钮出现
  // 在已提交返修的那条里；撞上状态变化的 409。
  "requester.jobDetail.warranty.confirmRepair": "确认返修完成",
  "requester.jobDetail.warranty.confirmConflict":
    "这张返修申请现在不能确认，刷新后查看最新状态。",
  // 返修凭证（#2804）：原 Worker 已提交返修的 Claim 在确认按钮上方显示
  // Worker 交的返修照片与说明（说明的译文走 TranslatedText，这里是标题
  // 和照片 alt）。
  "requester.jobDetail.warranty.repairEvidence": "返修凭证",
  "requester.jobDetail.warranty.repairNote": "返修说明",
  "requester.jobDetail.warranty.repairPhotoAlt": "返修照片",
  // 发起质保期 Dispute（#1978，#1335 拆 1/2）：refused / timedOut、还在
  // 质保期内且没有 Dispute 的 Claim 带「发起 Dispute」表单（说明加照片，
  // 与 Worker 发起 Dispute 同一套规则）；提交后这条 Claim 显示等待运营
  // 裁决（Operator 按术语表译「运营」，Dispute 不译）。
  "requester.jobDetail.warranty.dispute.statementLabel": "写明分歧所在（必填）",
  "requester.jobDetail.warranty.dispute.photoLabel": "添加照片（可选，最多 5 张）",
  "requester.jobDetail.warranty.dispute.submit": "发起 Dispute",
  "requester.jobDetail.warranty.dispute.pending": "已提交 Dispute，等待运营裁决",
  // 说明的字段错误码（与 Worker 发起 Dispute 同一套）：不回显提交的说明。
  "requester.jobDetail.warranty.dispute.error.statement.required":
    "请写明分歧所在。",
  "requester.jobDetail.warranty.dispute.error.statement.invalidCharacters":
    "说明包含无法保存的字符，请去掉特殊字符后重试。",
  "requester.jobDetail.warranty.dispute.error.statement.tooLong":
    "说明不能超过 500 字。",
  "requester.jobDetail.warranty.dispute.error.photo.tooMany":
    "最多添加 5 张照片。",
  "requester.jobDetail.warranty.dispute.error.photo.tooLarge":
    "有一张照片太大。",
  "requester.jobDetail.warranty.dispute.error.photo.invalid":
    "照片读取失败，请重新选择图片文件。",
  "requester.jobDetail.warranty.dispute.error.photo.notImage":
    "文件必须是 JPG、PNG、WebP 或 HEIC 图片。",
  // 发起撞上状态变化的 409：Claim 已不是可争议的状态（被别处处理、
  // 质保期已过或已有 Dispute）。
  "requester.jobDetail.warranty.dispute.conflict":
    "这张返修申请现在不能发起 Dispute，刷新后查看最新状态。",
  // 对接单 Worker 的 Favorite / Block 标记（#739，GLOSSARY「Favorite」
  //「Block」，不用「黑名单」「熟人」）：未标记时两个按钮；已标记时显示
  // 当前状态和「取消」（互斥，后写覆盖，UI 只有一个状态）。不带 Worker
  // 名字。
  "requester.jobDetail.workerMark.title": "这位工人",
  "requester.jobDetail.workerMark.markFavorite": "收藏这位工人",
  "requester.jobDetail.workerMark.markBlock": "拉黑这位工人",
  "requester.jobDetail.workerMark.markedFavorite": "已收藏",
  "requester.jobDetail.workerMark.markedBlock": "已拉黑",
  "requester.jobDetail.workerMark.unmark": "取消",
  // 标记 / 取消撞上 Assignment 变化（如 Abandonment 后回 open）的 409。
  "requester.jobDetail.workerMark.conflict":
    "这位工人已无法在这里标记，刷新后查看最新状态。",
  // 个人 Requester 的付款页（#1011，#520 拆）：三行金额的标签复用术语键
  // （common.term.*、common.price.total，同详情页的 priceLabels）。
  // #1012 起 Payment Element 与提示也走字典（提交按钮 / 提交中 / 通用
  // 错误 / 暂时无法付款）。
  "requester.pay.metaTitle": "支付这一单 · Worko",
  "requester.pay.title": "支付这一单",
  "requester.pay.description": "付款前请核对以下金额。",
  "requester.pay.submit": "立即支付",
  "requester.pay.submitting": "正在处理付款…",
  "requester.pay.error": "付款没有完成，请核对付款信息后重试。",
  "requester.pay.unavailable": "在线支付暂时不可用，请稍后再试。",
  // Top-up 补付分支（#2123，#1988 拆 1/3）：付款页带 ?topUp= 时显示差额
  // 与 Service Fee 差额两行（ADR 0004 分开列），标题与首次付款分开；
  // 译名按 GLOSSARY，Top-up 写「补付」，Service Fee 写「平台服务费」。
  "requester.pay.topUp.metaTitle": "补付差额 · Worko",
  "requester.pay.topUp.title": "补付差额",
  "requester.pay.topUp.amountLabel": "补付金额",
  "requester.pay.topUp.serviceFeeLabel": "补付的平台服务费",
  // #2125：这笔补付已不能付（PI 已取消 / 金额对不上 / 补付期间降过价）。
  "requester.pay.topUp.stale.title": "这笔补付已不能付款",
  "requester.pay.topUp.stale.body": "请放弃这笔补付后重新加价。",
  // #2280：Variation 的补付作废时不能提示重新加价（放弃补付救不回已批准
  // 的 Variation）。#3760 起批准后未付款的 Variation 会过期（ADR 0018），
  // 不再写「2 小时未付按拒绝处理」，按「已过期（未付款）」口径提示。
  "requester.pay.topUp.stale.variation.title": "这笔补付已失效",
  "requester.pay.topUp.stale.variation.body":
    "这笔补付已无法付款。该 Variation 已过期（未付款）。",
  // #3894：补付失效、但原因不是到期未付款时的宽泛正文，不写「已过期（未
  // 付款）」（译名按术语表：Job 写「工单」）。
  "requester.pay.topUp.stale.variation.bodyGeneric":
    "这笔补付已无法付款。请回到工单详情页查看当前状态。",
  // #3725（PAY-043）：失效说明复用上面的 stale 键（正文按 topUpKind 与
  // variationExpiredUnpaid 选），这里只加回 Job 详情页的链接文字。
  "requester.pay.topUp.expired.backToJob": "回到工单详情",
};

export default zhCN;
