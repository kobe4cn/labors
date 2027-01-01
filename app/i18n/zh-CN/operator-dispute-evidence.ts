// 简体中文字典，运营后台 Dispute 证据页的键（operator.disputeEvidence.*），
// 与 en/operator-dispute-evidence.ts 的键集合一致（Record<keyof typeof
// enOperatorDisputeEvidence, string> 强制齐全）。术语按译名约定：Dispute、
// Variation 保留英文；「打回 / 返工」同 requester.jobDetail.reject.* 的
// 译名（#1115）；「完工凭证」同 worker.assignment.evidence.*（说明文字
// 叫「完工说明」）。Assignment 状态名复用 common.status.*。
import enOperatorDisputeEvidence from "../en/operator-dispute-evidence";

const zhCN: Record<keyof typeof enOperatorDisputeEvidence, string> = {
  "operator.disputeEvidence.metaTitle": "Dispute 证据 · Worko",
  "operator.disputeEvidence.title": "Dispute 证据",
  "operator.disputeEvidence.description":
    "这单工单裁决所需的只读历史：完工凭证、打回、Variation、Dispute 说明与聊天。",
  "operator.disputeEvidence.backToList": "返回 Dispute 列表",
  "operator.disputeEvidence.section.evidence": "完工凭证",
  // 定位（#1523）：「到场签到」按译名表（Check-in）；「在地图中打开」
  // 「未提供定位」与 Worker 详情页、照片水印同一文案。
  "operator.disputeEvidence.section.location": "定位",
  "operator.disputeEvidence.location.checkIn": "到场签到",
  "operator.disputeEvidence.location.completion": "完工",
  "operator.disputeEvidence.location.openInMaps": "在地图中打开",
  "operator.disputeEvidence.location.none": "未提供定位",
  // 定位核对（#1902）：与对比点（Job 地址；送货单完工对比送达地址）的
  // 距离与偏离标记，文案同 Requester 验收区（#1901），行内不写对比点是
  // 什么。标记按译名表译「定位偏离」（terms.ts，zh-CN 不写英文）。
  "operator.disputeEvidence.location.exactMeters": "相距 {m} 米",
  "operator.disputeEvidence.location.exactKm": "相距 {km} 公里",
  "operator.disputeEvidence.location.estimate": "约 {km} 公里（按城区估算）",
  "operator.disputeEvidence.location.mismatch": "定位偏离",
  "operator.disputeEvidence.section.ruling": "裁决状态",
  "operator.disputeEvidence.section.rework": "打回",
  "operator.disputeEvidence.section.variations": "Variation",
  "operator.disputeEvidence.section.dispute": "Dispute 说明",
  "operator.disputeEvidence.section.chat": "聊天记录",
  "operator.disputeEvidence.empty.evidence": "还没有提交完工凭证。",
  "operator.disputeEvidence.empty.rework": "这单没有被打回过。",
  "operator.disputeEvidence.empty.variations": "这单没有提出过 Variation。",
  "operator.disputeEvidence.empty.dispute": "还没有 Dispute 记录或说明。",
  // #2805：两次打回发起、没有 Dispute 记录的单，「Dispute 说明」回落到
  // Requester 第二次打回（Open a Dispute）时填的原因，上方出这行标注。
  // 术语按译名表：Requester 译「发单方」。
  "operator.disputeEvidence.dispute.fromRequesterRejection":
    "发单方发起时填写的原因",
  "operator.disputeEvidence.empty.chat": "这单还没有聊天消息。",
  "operator.disputeEvidence.rework.evidencePhotos": "打回时的完工照片",
  "operator.disputeEvidence.ruling.status.none": "未裁决",
  "operator.disputeEvidence.ruling.status.pendingFinance": "待财务确认",
  "operator.disputeEvidence.ruling.status.resolved": "已结案",
  "operator.disputeEvidence.ruling.status.reworkOrdered": "已要求返工",
  "operator.disputeEvidence.ruling.submittedBy": "提交人",
  "operator.disputeEvidence.ruling.submittedAt": "提交时间",
  "operator.disputeEvidence.ruling.confirmedBy": "确认人",
  "operator.disputeEvidence.ruling.confirmedAt": "确认时间",
  // #1350：Requester 交终裁的留痕（#1349 写入），有值才渲染。
  "operator.disputeEvidence.ruling.escalatedBy": "交终裁人",
  "operator.disputeEvidence.ruling.escalatedAt": "交终裁时间",
  "operator.disputeEvidence.ruling.empty": "—",
  // 裁决表单（#1293 资金类；#1294 要求 Rework；#1295 财务确认）：普通
  // 运营与财务都能提交，只有财务能确认资金类裁决。百分比是 Worker 份额，
  // 最多两位小数。
  "operator.disputeEvidence.ruling.verdict": "裁决内容",
  "operator.disputeEvidence.ruling.workerShare": "工人份额",
  "operator.disputeEvidence.ruling.reworkHint":
    "这单 Dispute 曾被要求返工，现重新回到 Dispute 中，仍待最终裁决。",
  // #2398：Rework 满 48 小时未重交自动退回 disputed，没有交终裁留痕，
  // 页面改显示这条提示（与 reworkHint 互斥）。
  "operator.disputeEvidence.ruling.reworkExpiredHint":
    "返工期限已过，已退回运营终裁。",
  // #1294 起 form.kindLabel 覆盖 Rework 选项，不再只是资金类，故从
  // 「资金类裁决」改为「裁决」（与 en 的 "Ruling" 同步）；Rework 相关
  // 译名不变，仍用「返工」。
  "operator.disputeEvidence.form.kindLabel": "裁决",
  "operator.disputeEvidence.form.kind.payWorker": "全付工人",
  "operator.disputeEvidence.form.kind.refundRequester": "全退发单方",
  "operator.disputeEvidence.form.kind.split": "按比例拆分",
  "operator.disputeEvidence.form.kind.rework": "要求返工（Rework）",
  "operator.disputeEvidence.form.workerPercent": "工人份额（%）",
  "operator.disputeEvidence.form.workerPercentHelp":
    "大于 0、小于 100，最多两位小数，余下的部分退给发单方。全付请选「全付工人」，全退请选「全退发单方」。",
  "operator.disputeEvidence.form.preview.base": "拆分基数",
  "operator.disputeEvidence.form.preview.worker": "工人得到",
  "operator.disputeEvidence.form.preview.requester": "退给发单方",
  // 「恶意发起」勾选框与理由框（#1323，GLOSSARY「Bad-faith Flag」）：只
  // 随资金类裁决出现；理由只作审计记录，不展示给工人和发单方（#439 只
  // 做中性提示）。术语按译名表：Worker 译「工人」、Requester 译「发单方」。
  "operator.disputeEvidence.form.badFaith.label": "标记恶意发起",
  "operator.disputeEvidence.form.badFaith.help":
    "给这单的发单方记一条恶意发起标记。理由只作审计记录，不展示给工人和发单方。",
  "operator.disputeEvidence.form.badFaith.reason": "恶意发起理由",
  "operator.disputeEvidence.form.badFaith.reasonHelp":
    "纯文本，最多 500 字，不能含制表符或换行。",
  // 理由的字段错误码（parseStrictText 的三种，#2175）：裁决表单与撤销
  // 理由表单（#1324 拆 3/3）共用这一组键。措辞中性（#1324 拆 3/3）：
  // 两个表单的主语不同（打标记的理由 / 撤销的理由），文案不带具体
  // 主语，共用才不串味；#2175 原措辞照
  // requester.jobDetail.reject.error.reason.*，已废弃。
  "operator.disputeEvidence.badFaithReason.error.required": "请填写理由。",
  "operator.disputeEvidence.badFaithReason.error.invalidCharacters":
    "理由不能包含制表符、换行等控制字符。",
  "operator.disputeEvidence.badFaithReason.error.tooLong":
    "理由不能超过 500 字。",
  // Bad-faith Flag 卡片（#2174，GLOSSARY「Bad-faith Flag」）：展示这单
  // 发单方（组织单就是 orgId）的标记 / 撤销记录与当前状态。理由只作审计
  // 记录，不展示给工人和发单方（#439 只做中性提示）。没有记录时只出
  // 「未标记」状态与空态文案，不出表格；标记中时卡片里出撤销表单
  //（#1324 拆 3/3）。
  "operator.disputeEvidence.section.badFaith": "恶意发起标记",
  "operator.disputeEvidence.badFaith.status.flagged": "已标记",
  "operator.disputeEvidence.badFaith.status.clear": "未标记",
  "operator.disputeEvidence.badFaith.column.action": "动作",
  "operator.disputeEvidence.badFaith.column.operator": "操作人",
  "operator.disputeEvidence.badFaith.column.at": "时间",
  "operator.disputeEvidence.badFaith.column.reason": "理由",
  "operator.disputeEvidence.badFaith.action.flag": "标记",
  "operator.disputeEvidence.badFaith.action.revoke": "撤销",
  "operator.disputeEvidence.badFaith.empty": "暂无标记与撤销记录。",
  // 驳回记录卡片（#3670，DSP-012）：这单每次财务确认被驳回的留痕，按
  // 发生顺序，第六列是驳回原因（#3815），没有原因的留痕显示固定的
  // 空值文案；被驳回的裁决复用裁决文案（种类与拆分比例）。表头用
  // 「驳回人 / 驳回时间」而不是 Bad-faith 表的「操作人 / 时间」：两表
  // 同页，e2e 定位与否定断言要先限定在卡片内，不同词少踩坑（「原因」
  // 两表同名，只能靠限定卡片区分）。用「驳回」，与 confirm.reject
  // 「驳回裁决」一致；「打回」是 Rework 区块的词。
  "operator.disputeEvidence.section.verdictRejections": "驳回记录",
  "operator.disputeEvidence.verdictRejections.empty": "暂无驳回记录。",
  "operator.disputeEvidence.verdictRejections.column.rejectedBy": "驳回人",
  "operator.disputeEvidence.verdictRejections.column.rejectedAt": "驳回时间",
  "operator.disputeEvidence.verdictRejections.column.verdict": "被驳回的裁决",
  "operator.disputeEvidence.verdictRejections.column.submittedBy": "提交人",
  "operator.disputeEvidence.verdictRejections.column.submittedAt": "提交时间",
  "operator.disputeEvidence.verdictRejections.column.reason": "原因",
  "operator.disputeEvidence.verdictRejections.reason.none": "—（未记录原因）",
  // 撤销表单（#1324 拆 3/3）：标记中时出现在卡片里；理由的帮助文案与
  // 裁决表单共用（form.badFaith.reasonHelp）。成功提示经重定向后的 URL
  // 参数带回（多实例约束下成功提示不进进程内存）。
  "operator.disputeEvidence.badFaith.revoke.title": "撤销这条标记",
  "operator.disputeEvidence.badFaith.revoke.reason": "撤销理由",
  "operator.disputeEvidence.badFaith.revoke.submit": "撤销标记",
  "operator.disputeEvidence.badFaith.revoke.saving": "撤销中",
  "operator.disputeEvidence.badFaith.revoke.success":
    "已撤销标记，该发单方回到未标记状态。",
  // No-show 误判裁定（#2694，GLOSSARY「No-show」）：kind = noShow 的
  // 记录只有这两个裁定选项，提交走 resolveNoShowAppeal、一步结案——
  // 没有财务确认步骤，结案区不显示确认人两行，裁定标签读 noShowVerdict
  //（不读 verdictKind）。
  "operator.disputeEvidence.noShow.form.kindLabel": "No-show 申诉裁定",
  "operator.disputeEvidence.noShow.kind.noShowOverturned":
    "误判成立（撤销 No-show）",
  "operator.disputeEvidence.noShow.kind.noShowUpheld":
    "误判不成立（维持 No-show）",
  "operator.disputeEvidence.noShow.form.submit": "提交 No-show 裁定",
  "operator.disputeEvidence.noShow.form.saving": "提交中",
  "operator.disputeEvidence.noShow.verdict.noShowOverturned":
    "误判成立，No-show 已撤销",
  "operator.disputeEvidence.noShow.verdict.noShowUpheld":
    "误判不成立，维持 No-show",
  "operator.disputeEvidence.form.submit": "提交裁决",
  "operator.disputeEvidence.form.saving": "提交中",
  "operator.disputeEvidence.form.error.invalid_kind": "请选择一种裁决。",
  "operator.disputeEvidence.form.error.invalid_percent":
    "工人份额请填大于 0、小于 100 的百分比，最多两位小数。",
  // 只留给 core 的兜底路径（#2175：理由的错误在路由层按错误码逐个报，
  // 这条走不到的路径保留笼统文案）。
  "operator.disputeEvidence.form.error.badFaithReasonInvalid":
    "理由包含不允许的字符或过长。",
  "operator.disputeEvidence.form.error.conflict":
    "这单 Dispute 的裁决已被确认、或已被驳回或改过、或已不在 Dispute 中，请刷新页面查看最新状态。",
  // 撤销特有的冲突键（#1324 拆 3/3）：与裁决的 conflict 分开——两个表单
  // 同页，提示不能混用。
  "operator.disputeEvidence.form.error.revokeConflict":
    "该发单方已不在标记状态，无法撤销，请刷新页面查看最新状态。",
  "operator.disputeEvidence.confirm.submit": "确认裁决",
  "operator.disputeEvidence.confirm.title": "确认裁决",
  "operator.disputeEvidence.confirm.verdict": "裁决内容：",
  "operator.disputeEvidence.confirm.saving": "确认中",
  "operator.disputeEvidence.confirm.button": "确认结案",
  "operator.disputeEvidence.confirm.object": "工单：",
  "operator.disputeEvidence.confirm.hint":
    "确认后会按这条裁决写账本并结案，不可撤销。",
  "operator.disputeEvidence.confirm.selfSubmitted":
    "你提交的裁决需要另一位财务确认。",
  "operator.disputeEvidence.confirm.reject": "驳回裁决",
  "operator.disputeEvidence.confirm.rejecting": "驳回中",
  "operator.disputeEvidence.confirm.rejectHint":
    "驳回后裁决回到未裁决，由运营重新提交；驳回不动钱。",
  "operator.disputeEvidence.confirm.invalidSubmittedAt":
    "这次操作没有带上页面打开时记录的提交时刻，请刷新页面后重试。",
  // 驳回原因（#3814）：必填，填了才能点「驳回裁决」。原因是单行文本，
  // 换行等控制字符服务端会拒，帮助文字先写明（textarea 会引着人按回车）。
  "operator.disputeEvidence.confirm.rejectReason": "驳回原因",
  "operator.disputeEvidence.confirm.rejectReasonHelp":
    "必填。只能写一行，不能换行。",
  "operator.disputeEvidence.confirm.rejectReasonCount": "{count}/{max} 字",
  "operator.disputeEvidence.confirm.rejectReasonTooLongHint":
    "已超过 {max} 字，请删短后再驳回。",
  "operator.disputeEvidence.confirm.rejectReason.error.required":
    "请填写驳回原因。",
  "operator.disputeEvidence.confirm.rejectReason.error.invalidCharacters":
    "驳回原因含不允许的字符：请写成一行，不要换行、制表符或不可见字符。",
  "operator.disputeEvidence.confirm.rejectReason.error.tooLong":
    "驳回原因最多 {max} 字。",
  "operator.disputeEvidence.variationStatus.pending": "待批准",
  "operator.disputeEvidence.variationStatus.approved": "已批准",
  "operator.disputeEvidence.variationStatus.rejected": "已拒绝",
  // #3760：已批准但回应窗口内未付款而自动关闭；业务处理同拒绝（ADR 0018）。
  "operator.disputeEvidence.variationStatus.expiredUnpaid": "已过期（未付款）",
};

export default zhCN;
