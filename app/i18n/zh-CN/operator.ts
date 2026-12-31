// 简体中文字典，Operator 运营后台的键（operator.*），与 en/operator.ts 的
// 键集合一致（Record<keyof typeof enOperator, string> 强制齐全）。
// Call-out Fee、Service Fee 等术语按 GLOSSARY 译名约定处理；Category 按术语表当专有词。
import enOperator from "../en/operator";

const zhCN: Record<keyof typeof enOperator, string> = {
  "operator.shell.navLabel": "运营主导航",
  "operator.user.operator-2": "运营 2",
  "operator.categories.metaTitle": "Category · Worko",
  "operator.categories.title": "Category",
  "operator.categories.description": "平台维护的工单 Category，按列表顺序展示。",
  "operator.categories.column.name": "Category",
  "operator.categories.column.callOutFee": "Call-out Fee",
  "operator.categories.column.minPhotos": "最少照片",
  "operator.categories.column.warrantyDays": "质保期（天）",
  "operator.categories.column.serviceFee": "平台服务费",
  "operator.categories.column.evidenceType": "完工凭证",
  "operator.categories.column.priceGuide": "参考价",
  "operator.categories.column.status": "状态",
  "operator.categories.column.edit": "操作",
  "operator.categories.empty": "还没有 Category。",
  "operator.categories.edit": "编辑",
  // Service Fee 列，跟随全局的 Category（#3028）：显示当前生效的全局费率，
  // 库里残留的列值不透出（供以后切回单独设置时回填）。
  "operator.categories.serviceFee.followsGlobal": "跟随全局（当前 {rate}）",
  // 列表单元格的缩短写法（#3383）：整句放单元格 title，完整说明不丢。
  "operator.categories.feeFollowsGlobalShort": "全局 · {rate}",
  // Payment Fee 列（#3046）：列名与费率页 operator.feeRates.column.paymentFee
  // 的中文一致（「支付手续费」）。
  "operator.categories.column.paymentFee": "支付手续费",
  "operator.categories.paymentFee.followsGlobal": "跟随全局（当前 {rate}）",
  // Category 编辑页（#180）
  "operator.categoryEdit.metaTitle": "编辑 Category · Worko",
  "operator.categoryEdit.description":
    "修改只影响之后发布的工单；已发布的工单仍按发布时保存的参数计算。",
  "operator.categoryEdit.section.parameters": "参数",
  "operator.categoryEdit.field.callOutFee": "Call-out Fee",
  "operator.categoryEdit.field.minPhotos": "最少照片",
  "operator.categoryEdit.field.priceGuideMin": "参考价（下限）",
  "operator.categoryEdit.field.priceGuideMax": "参考价（上限）",
  "operator.categoryEdit.field.priceGuideHelp": "两端都留空表示该 Category 不设参考价。",
  "operator.categoryEdit.field.warrantyDays": "质保期（天）",
  "operator.categoryEdit.field.noShowGraceMinutes": "No-show 宽限（分钟）",
  // #2666：说明文字写死 0–240（t 不支持插值）；上限在 core/no-show.ts 的
  // MAX_NO_SHOW_GRACE_MINUTES，render 测试断言文案含这个数字防两边漂移。
  // No-show 照 GLOSSARY 保留英文，Worker 译「工人」（同 operator.openPhases）。
  "operator.categoryEdit.field.noShowGraceHelp":
    "工人抢单后，超过时间窗口开始时间加上这个分钟数仍未签到，系统判为 No-show。取值范围 0 到 240 分钟。",
  "operator.categoryEdit.field.feePercent": "平台服务费（百分比）",
  "operator.categoryEdit.field.feeFixed": "平台服务费（固定额）",
  // Service Fee 区块（#2935，ADR 0033 第 7 条）：财务单选「跟随全局 /
  // 自定义 / 不收」（#3426 补不收档），选自定义才显示两个输入框；普通
  // 运营只读当前费率。
  // #3308：选项叫法与支付手续费区块统一（「自定义」，不再叫「单独设置」）。
  "operator.categoryEdit.field.serviceFee": "平台服务费",
  "operator.categoryEdit.feeMode.global": "跟随全局",
  "operator.categoryEdit.feeMode.custom": "自定义",
  // #3426「不收」档：与支付手续费 off 不同，服务费不收没有「平台承担」
  // 的对方——平台只是不收，措辞用短的。
  "operator.categoryEdit.feeMode.off": "不收",
  "operator.categoryEdit.feeMode.globalRatePrefix": "当前全局费率：",
  "operator.categoryEdit.feeReadonly.followsGlobal": "跟随全局：",
  "operator.categoryEdit.feeReadonly.custom": "自定义：",
  "operator.categoryEdit.feeReadonly.off": "不收",
  // 支付手续费区块（#3045）：财务单选「跟随全局 / 自定义 / 关闭」，
  // 选自定义才显示两个输入框；普通运营只读实际生效值。
  "operator.categoryEdit.field.paymentFee": "支付手续费",
  "operator.categoryEdit.field.paymentFeePercent": "支付手续费（百分比）",
  "operator.categoryEdit.field.paymentFeeFixed": "支付手续费（固定额）",
  "operator.categoryEdit.paymentFeeMode.global": "跟随全局",
  "operator.categoryEdit.paymentFeeMode.custom": "自定义",
  // 与费率页 paymentFee off 的措辞一致（不收，平台承担）。
  "operator.categoryEdit.paymentFeeMode.off": "不收（平台承担）",
  "operator.categoryEdit.paymentFeeMode.globalRatePrefix": "当前全局费率：",
  "operator.categoryEdit.paymentFeeReadonly.followsGlobal": "跟随全局：",
  "operator.categoryEdit.paymentFeeReadonly.custom": "自定义：",
  "operator.categoryEdit.paymentFeeReadonly.off": "不收（平台承担）",
  "operator.categoryEdit.field.evidenceType": "完工凭证",
  "operator.categoryEdit.save": "保存修改",
  "operator.categoryEdit.saving": "保存中…",
  // 停用 / 重新启用（#337）：停用后不能用于发布新 Job，已有 Job 不受影响。
  "operator.categoryEdit.section.status": "状态",
  "operator.categoryEdit.statusHelp":
    "停用后不能再选该 Category 发布新工单；已发布的工单不受影响。",
  "operator.categoryEdit.deactivate": "停用",
  "operator.categoryEdit.activate": "启用",
  "operator.categoryEdit.error.invalid": "输入不合法。",
  "operator.categoryEdit.error.outOfRange": "超出允许的范围。",
  // #2666：No-show 宽限分钟数的 invalid / outOfRange 都用这条，报错写明范围。
  "operator.categoryEdit.error.noShowGraceMinutes": "请输入 0 到 240 之间的整数",
  "operator.categoryEdit.error.priceGuideIncomplete": "区间要两端都填，或两端都留空。",
  "operator.categoryEdit.error.priceGuideOrder": "下限不能高于上限。",
  // 接单所需 Credential（#719）：下拉与 400 固定文案（不带回提交原文）。
  "operator.categoryEdit.field.requiredCredential": "接单所需 Credential",
  "operator.categoryEdit.requiredCredential.none": "不要求",
  "operator.categoryEdit.requiredCredential.inactiveSuffix": "（已停用）",
  "operator.categoryEdit.error.requiredCredential": "请从列表中选择 Credential 类型。",
  // 费率修改记录（#3054，ADR 0033）：编辑页底部的只读历史，只财务可见
  // （loader 只在 finance 时下发 feeChanges）。值写法与 paymentFeeReadonly
  // 现有译名一致，但另建 feeHistory 键——旧值也可能是平台服务费，不复用
  // 只读文案的键。
  "operator.categoryEdit.feeHistory.title": "费率修改记录",
  "operator.categoryEdit.feeHistory.empty": "暂无修改记录",
  "operator.categoryEdit.feeHistory.column.at": "时间",
  "operator.categoryEdit.feeHistory.column.field": "项目",
  "operator.categoryEdit.feeHistory.column.change": "旧值 → 新值",
  "operator.categoryEdit.feeHistory.column.operator": "操作人",
  "operator.categoryEdit.feeHistory.value.global": "跟随全局",
  "operator.categoryEdit.feeHistory.value.customPrefix": "自定义：",
  "operator.categoryEdit.feeHistory.value.off": "不收（平台承担）",
  // Category 新增页（#364）。参数字段的标签和错误码复用
  // operator.categoryEdit.*；Category 按术语表保留英文。
  "operator.categoryNew.metaTitle": "新增 Category · Worko",
  "operator.categoryNew.title": "新增 Category",
  "operator.categoryNew.description":
    "新建的 Category 立即启用并排在现有 Category 最后，发布工单时马上可以选中。",
  "operator.categoryNew.section.identity": "标识",
  "operator.categoryNew.field.id": "Key（id）",
  "operator.categoryNew.field.idHelp":
    "小写字母、数字和连字符，最多 64 个字符；用作页面地址的一部分，创建后不能改。",
  "operator.categoryNew.field.nameEn": "名称（英文）",
  "operator.categoryNew.field.nameZhCn": "名称（简体中文）",
  "operator.categoryNew.field.nameHelp": "至少填一种语言。",
  "operator.categoryNew.create": "创建 Category",
  "operator.categoryNew.creating": "创建中…",
  "operator.categoryNew.error.invalid":
    "只能用小写字母、数字和连字符（最多 64 个字符）。",
  "operator.categoryNew.error.reserved": "这个 key 是保留字。",
  "operator.categoryNew.error.duplicate": "这个 id 已经存在。",
  "operator.categoryNew.error.nameRequired": "至少填一种语言的名称。",
  "operator.categoryNew.error.nameInvalid": "名称含有不被支持的字符。",
  "operator.categoryNew.error.nameTooLong": "名称不能超过 80 个字符。",
  // Credential 类型维护页（#493，Credential 2/11）：列表、新增表单与
  // 启用 / 停用按钮；导航入口由 #14 的最后一张子票接上。
  "operator.credentialTypes.metaTitle": "Credential 类型 · Worko",
  "operator.credentialTypes.title": "Credential 类型",
  "operator.credentialTypes.description":
    "维护工人可以持有的 Credential 类型；停用只是不再被新使用，不会删除。",
  "operator.credentialTypes.column.id": "Key（id）",
  "operator.credentialTypes.column.nameEn": "名称（英文）",
  "operator.credentialTypes.column.nameZhCn": "名称（简体中文）",
  "operator.credentialTypes.column.status": "状态",
  "operator.credentialTypes.column.actions": "操作",
  "operator.credentialTypes.empty": "还没有 Credential 类型。",
  "operator.credentialTypes.section.new": "新增 Credential 类型",
  "operator.credentialTypes.field.id": "Key（id）",
  "operator.credentialTypes.field.idHelp":
    "小写字母、数字和连字符，最多 64 个字符；用于引用该类型，创建后不能改。",
  "operator.credentialTypes.field.nameEn": "名称（英文）",
  "operator.credentialTypes.field.nameZhCn": "名称（简体中文）",
  "operator.credentialTypes.field.nameHelp": "两种语言都要填。",
  "operator.credentialTypes.create": "新增类型",
  "operator.credentialTypes.creating": "新增中…",
  "operator.credentialTypes.deactivate": "停用",
  "operator.credentialTypes.activate": "启用",
  "operator.credentialTypes.error.invalid":
    "只能用小写字母、数字和连字符（最多 64 个字符）。",
  "operator.credentialTypes.error.reserved": "这个 key 是保留字。",
  "operator.credentialTypes.error.duplicate": "这个 id 已经存在。",
  "operator.credentialTypes.error.nameRequired": "两种语言的名称都要填。",
  "operator.credentialTypes.error.nameInvalid": "名称含有不被支持的字符。",
  "operator.credentialTypes.error.nameTooLong": "名称不能超过 80 个字符。",
  // Credential 审核队列（#497，Credential 6/11）：待审核申请，通过要填
  // 到期日，驳回不填；导航入口由 #14 的最后一张子票接上。
  "operator.credentials.metaTitle": "Credential 审核 · Worko",
  "operator.credentials.title": "Credential 审核",
  "operator.credentials.description":
    "工人提交的待审核 Credential 申请，按提交时间从早到晚排。",
  "operator.credentials.typesLink": "Credential 类型",
  "operator.credentials.column.worker": "工人",
  "operator.credentials.column.type": "Credential",
  "operator.credentials.column.licence": "执照号",
  "operator.credentials.column.submittedAt": "提交时间",
  "operator.credentials.column.photo": "照片",
  "operator.credentials.field.expiry": "到期日",
  "operator.credentials.field.expiryHelp":
    "格式 YYYY-MM-DD，按新西兰日期理解，当天整天有效。",
  "operator.credentials.field.reason": "驳回理由",
  "operator.credentials.reasonHelp": "工人会看到这条理由。",
  "operator.credentials.approve": "通过",
  "operator.credentials.approving": "通过中…",
  "operator.credentials.reject": "驳回",
  "operator.credentials.rejecting": "驳回中…",
  "operator.credentials.empty": "没有待审核的申请。",
  "operator.credentials.emptyDescription": "新的申请会出现在这里等待审核。",
  "operator.credentials.error.expiryInvalid":
    "请填晚于今天的日期，格式 YYYY-MM-DD。",
  "operator.credentials.error.reasonMissing": "请填写驳回理由。",
  "operator.credentials.error.reasonTooLong": "驳回理由不能超过 500 个字符。",
  "operator.credentials.error.invalidCharacters": "请删除控制字符或不可见字符。",
  "operator.credentials.error.notPending": "这条申请已经被审核过了。",
  "operator.credentials.error.notFound": "这条申请已经不存在。",
  "operator.evidence.pickup-delivery": "取货 + 送达照片",
  "operator.evidence.before-after": "前后对比照片",
  // 列表单元格的短标签（#3383）：完整标签放单元格 title，编辑 / 新增页
  // 仍用上面的 operator.evidence.*。
  "operator.categories.evidenceShort.pickup-delivery": "取送照片",
  "operator.categories.evidenceShort.before-after": "前后对比",
  // Tier 规则页（#603，Rating、Tier 与 Grab 限制 6a/11）：表单解析在
  // app/operator/tier-form.ts，页面与路由在后一张子票，这里只加文案；
  // navLink 给 #485（Operator 外壳导航）用。
  "operator.tiers.metaTitle": "Tier 规则 · Worko",
  "operator.tiers.title": "Tier 规则",
  "operator.tiers.description":
    "设置四个工人 Tier 各自的晋升条件与并发接单上限。",
  "operator.tiers.navLink": "Tier 规则",
  "operator.tiers.tier.newcomer": "新人",
  "operator.tiers.tier.skilled": "熟练",
  "operator.tiers.tier.senior": "资深",
  "operator.tiers.tier.certified": "认证",
  "operator.tiers.column.minCompletedJobs": "最少完成单数",
  "operator.tiers.column.minAverageRating": "最低平均分",
  "operator.tiers.column.requiresCredential": "是否要求 Credential",
  "operator.tiers.column.maxConcurrentAssignments": "并发上限",
  "operator.tiers.field.minAverageRatingHelp": "留空表示该档不看平均分。",
  "operator.tiers.error.invalid": "输入不合法。",
  "operator.tiers.error.outOfRange": "超出允许的范围。",
  "operator.tiers.error.newcomerLocked": "新人是兜底 Tier，不能设门槛。",
  "operator.tiers.error.notMonotonic": "高一档的门槛不能低于低一档。",
  // 打款页 1/3（#374）：统计卡、历史表格与财务门禁；批次抽屉在后续子票。
  // 2/3（#375）加执行按钮与确认弹窗。5/10（#1309，ADR 0015）去掉网关未接入
  // 提示和「测试打款」徽章：生产环境也能执行打款、生成「待转账」批次，
  // 缺银行账户的 Worker 单独列出。
  "operator.payouts.metaTitle": "打款与对账 · Worko",
  "operator.payouts.title": "打款与对账",
  "operator.payouts.description":
    "把所有已验收、未打款的工单价格一次打给对应工人。",
  "operator.payouts.stat.payableTotal": "待打款总额",
  "operator.payouts.stat.workerCount": "待打款工人",
  "operator.payouts.stat.lastPayoutAt": "上次打款",
  "operator.payouts.placeholder": "—",
  "operator.payouts.history.title": "打款历史",
  "operator.payouts.column.time": "时间",
  "operator.payouts.column.runBy": "执行人",
  "operator.payouts.column.workers": "工人数",
  // 历史表格原来的「总金额」一列（#1443）拆成已转账、待转账、转账失败
  // 三列，表头直接复用下面 operator.payouts.lineStatus.* 的文案。
  "operator.payouts.column.batch": "批次",
  "operator.payouts.empty": "还没有打款记录",
  "operator.payouts.emptyDescription": "这里会列出每次打款的时间和金额。",
  // 执行打款（#375）：按钮、二次确认弹窗与 action 错误提示。弹窗和确认
  // 按钮显示实付金额（扣除 Recovery 后，等于批次合计，#375 人工决定 2）；
  // 应付 / 扣回 / 实付三行固定显示（#2812），没有扣回时扣回行是 -NZ$0.00。
  "operator.payouts.run": "执行打款",
  "operator.payouts.runLoading": "打款中…",
  "operator.payouts.nothingToPay": "还没有待打款余额。",
  "operator.payouts.confirm.title": "确认打款",
  "operator.payouts.confirm.workers": "打款工人：",
  "operator.payouts.confirm.payableTotal": "应付总额：",
  "operator.payouts.confirm.recoveredTotal": "扣回 Recovery：",
  "operator.payouts.confirm.payPrefix": "实付总额：",
  "operator.payouts.confirm.buttonPrefix": "确认打款 ",
  // 确认弹窗的工人明细表（#3329，POUT-037）：每人显示名、笔数（本批将
  // 覆盖的收入分录数，POUT-006：转账失败冲回与 Recovery 冲回不计）、
  // 实付金额；底部合计与上面的汇总、确认按钮一致。
  "operator.payouts.confirm.column.worker": "工人",
  "operator.payouts.confirm.column.entries": "笔数",
  "operator.payouts.confirm.column.amount": "实付金额",
  "operator.payouts.confirm.linesTotal": "合计",
  // 有应付但没有银行账户的 Worker（ADR 0015）：不进本次批次，也不计入
  // 上面的数字；页面只列名字。
  "operator.payouts.missingBankAccount.title": "缺银行账户",
  "operator.payouts.missingBankAccount.description":
    "这些工人有待打款余额，但没有填写银行账户，不计入本次打款；补填后随下一次打款一起转出。",
  "operator.payouts.error.nothingToPay":
    "当前没有待打款余额，可能已有人完成了本次打款，请刷新查看最新批次。",
  "operator.payouts.error.payoutChanged": "打款金额已变化，请重新确认",
  "operator.payouts.error.payoutFailed": "打款失败，请查看日志后重试。",
  // 批次抽屉（#376）：按 Worker 的实付金额，底部是三项合计（#1443，人决定
  // 方案 B）：「实付合计」只算登记为已转账的行，待转账与转账失败的行各
  // 有自己的合计，与历史表格的三列一致。关闭按钮复用 common.ui.close。
  "operator.payouts.drawer.title": "打款明细",
  "operator.payouts.drawer.column.worker": "工人",
  "operator.payouts.drawer.column.paid": "实付",
  "operator.payouts.drawer.column.recovered": "扣回",
  "operator.payouts.drawer.total": "实付合计",
  "operator.payouts.drawer.totalPending": "待转账合计",
  "operator.payouts.drawer.totalFailed": "转账失败合计",
  // 批次行的转账状态（#1307）：财务登记结果（#1311）前是「待转账」；
  // #1307 之前的批次没有状态，显示「—」。
  "operator.payouts.lineStatus.header": "状态",
  "operator.payouts.lineStatus.pending": "待转账",
  "operator.payouts.lineStatus.paid": "已转账",
  "operator.payouts.lineStatus.failed": "转账失败",
  // 发放 Additional Bonus 表单（#1020 拆 3/3，#1223）：财务 Operator 用
  // 平台自有资金单笔手动发放（ADR 0006），不属于任何工单价格（ADR 0004
  // 边界 2）。Worker id 用文本框输入（#161 decided，没有工人列表接口）；
  // 「Additional Bonus」按术语表保留英文（同上面「扣回 Recovery」的写法）。
  "operator.payouts.bonus.title": "发放 Additional Bonus",
  "operator.payouts.bonus.description":
    "用平台自有资金单笔发放奖励，不属于任何工单价格。",
  "operator.payouts.bonus.workerId": "工人 id",
  "operator.payouts.bonus.workerIdHelp": "工人的账号 id，例如 worker-1。",
  "operator.payouts.bonus.amount": "金额（NZD）",
  "operator.payouts.bonus.amountHelp": "在 NZ$0.01 到 NZ$1,000 之间。",
  "operator.payouts.bonus.reason": "原因",
  // 原因框的字数计数与超长提示（POUT-022，照打款登记的写法）：{count} /
  // {max} 占位符由页面替换（t() 不支持插值）；计数按 trim 后的长度，与
  // action 的 reasonTooLong 校验同口径。
  "operator.payouts.bonus.reasonCount": "{count}/{max} 字",
  "operator.payouts.bonus.reasonTooLongHint": "原因超过 {max} 字上限，请删减后再发放。",
  "operator.payouts.bonus.submit": "发放奖励",
  "operator.payouts.bonus.submitting": "发放中…",
  "operator.payouts.bonus.success": "已发放 Additional Bonus。",
  "operator.payouts.bonus.error.amount": "请输入 NZ$0.01 到 NZ$1,000 之间的金额。",
  "operator.payouts.bonus.error.reason": "请填写发放原因。",
  "operator.payouts.bonus.error.reasonTooLong":
    "原因超过 {max} 字上限，本次没有发放。请删减原因后重新发放。",
  "operator.payouts.bonus.error.workerNotFound":
    "找不到这个工人 id，请核对后重试。",
  "operator.payouts.bonus.error.invalidIntent":
    "表单提交不正确，请刷新页面后重试。",
  "operator.payouts.bonus.error.duplicate":
    "这笔奖励已经发放过，请刷新页面后重试。",
  // Recovery 处理页（#1026，ADR 0012）：有未结欠款的工人一行一条；
  // 核销 / 收回 / 催收中对应 RecoveryActionKind，译名按 ADR 0012。
  // 抽屉里每种处理各一个表单。"Recovery" 保留英文（同 worker.ts）。
  "operator.recoveries.metaTitle": "Recovery 处理 · Worko",
  "operator.recoveries.title": "Recovery 处理",
  "operator.recoveries.description":
    "有未结 Recovery 欠款的工人，以及每笔欠款最近一次的处理记录。",
  "operator.recoveries.column.worker": "工人",
  "operator.recoveries.column.outstanding": "未结欠款",
  "operator.recoveries.column.latest": "最新处理",
  "operator.recoveries.column.actions": "操作",
  "operator.recoveries.placeholder": "—",
  "operator.recoveries.empty": "没有未结的 Recovery 欠款。",
  "operator.recoveries.emptyDescription": "工人被记了 Recovery 欠款后会出现在这里。",
  "operator.recoveries.kind.write_off": "核销",
  "operator.recoveries.kind.collection": "收回",
  "operator.recoveries.kind.collecting": "催收中",
  "operator.recoveries.action": "处理",
  "operator.recoveries.drawer.title": "处理欠款",
  "operator.recoveries.drawer.outstanding": "未结欠款：",
  "operator.recoveries.form.amount": "金额",
  "operator.recoveries.form.reason": "原因",
  "operator.recoveries.form.writeOff": "核销",
  "operator.recoveries.form.collection": "登记收回",
  "operator.recoveries.form.collecting": "标为催收中",
  "operator.recoveries.form.saving": "保存中…",
  "operator.recoveries.form.reasonRequired": "请填写原因。",
  "operator.recoveries.form.reasonInvalidCharacters": "原因包含不允许的字符。",
  "operator.recoveries.form.reasonTooLong": "原因过长。",
  "operator.recoveries.error.invalid_amount": "请输入大于零的金额（元），如 20.00。",
  "operator.recoveries.error.invalid_reason": "请填写原因。",
  "operator.recoveries.error.exceeds_outstanding":
    "金额超过未结欠款，请刷新后按最新余额填写。",
  "operator.recoveries.error.no_outstanding":
    "该工人目前没有未结欠款，请刷新列表。",
  "operator.recoveries.error.invalid_worker": "没有这个工人的欠款记录，请刷新列表。",
  "operator.recoveries.error.invalid_kind": "未知的处理类型，请刷新后重试。",
  // 侧栏品牌旁的小标签（#573）：外壳只展示传入的文字。
  "operator.shell.badge": "运营",
};

export default zhCN;
