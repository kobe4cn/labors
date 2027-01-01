// 简体中文字典，Worker 页面的键（worker.*），与 en/worker.ts 的键集合一致
//（Record<keyof typeof enWorker, string> 强制齐全；全量键在 index.ts 合并处校验）。
import enWorker from "../en/worker";

const zhCN: Record<keyof typeof enWorker, string> = {
  "worker.shell.title": "可抢工单",
  "worker.shell.navLabel": "工人主导航",
  // 可抢列表（#235）
  "worker.jobs.metaTitle": "抢单 · Worko",
  "worker.jobs.empty.title": "现在没有可抢的工单",
  "worker.jobs.empty.description": "新工单会出现在这里，记得常回来看看。",
  // 资料未填全的引导（#1535）：键与 en/worker.ts 一一对应。
  "worker.jobs.profileIncomplete.title": "资料未填全",
  "worker.jobs.profileIncomplete.body":
    "服务区域和 Category 决定你能看到哪些工单，先去「我的」填好资料。",
  "worker.jobs.profileIncomplete.link": "去完善资料",
  // 被 Ban 的暂停接单提示（#2009），键与 en/worker.ts 一一对应。
  "worker.ban.title": "已被平台暂停接单",
  "worker.ban.until": "到 {date}（含当天）",
  "worker.ban.untilLifted": "直到平台解除",
  "worker.ban.reason": "理由：",
  // 「Assignment」按译名表写中文（terms.test.ts 会拦英文术语写回）。
  "worker.ban.body": "你仍可以登录、做完手上的工单、查看收入。",
  // 受限横幅的共用标题（#2815 X9；#3030 起工作权利过期、Reliability
  // 过低两种受限也用它），键与 en/worker.ts 一一对应；正文与 Job 详情
  // 共用，标题避开 Ban 横幅的「暂停接单」说法。
  "worker.jobs.suspension.title": "接单受限",
  // 工作权利过期的受限横幅（#3030），键与 en/worker.ts 一一对应。
  "worker.jobs.notice.workRightsExpired": "你的工作权利已过期，暂时不能抢单。",
  "worker.jobs.notice.workRightsExpiredLink": "去更新工作权利",
  "worker.jobs.empty.incompleteTitle": "先完成资料才能看到匹配的工单",
  "worker.jobs.empty.incompleteDescription":
    "去「我的」填写常驻区并至少勾选一个 Category，匹配的工单就会出现在这里。",
  // 卡片的大约距离（#1828，键与 en/worker.ts 一一对应）。
  "worker.jobs.distance": "约 {km} km",
  "worker.jobs.distanceUnder1": "<1 km",
  "worker.jobs.distanceToPickup": "到取货点",
  "worker.jobs.pickupToDropoff": "取货到送达{distance}",
  // 卡片第二行的取货 / 送达区域标签（#2429），键与 en/worker.ts 一一
  // 对应；区域串是数据（suburb、城市名），不翻译。
  "worker.jobs.pickupArea": "取货：{area}",
  "worker.jobs.dropoffArea": "送达：{area}",
  // 列表的排序下拉（#1829 改下拉，#2621 拆 2/4），键与 en/worker.ts 一一
  // 对应。原文案「按开始时间」前面再加「排序：」读着别扭，用精简键。
  "worker.jobs.sort.compactLabel": "排序",
  "worker.jobs.sort.option.start": "开始时间",
  "worker.jobs.sort.option.distance": "距离",
  // 列表 / 地图视图切换与地图视图（#2574），键与 en/worker.ts 一一对应。
  "worker.jobs.view.label": "视图",
  "worker.jobs.view.list": "列表",
  "worker.jobs.view.map": "地图",
  "worker.jobs.map.unavailableTitle": "地图暂不可用",
  "worker.jobs.map.unavailableDescription": "地图暂时无法显示，列表照常可用。",
  "worker.jobs.map.attribution": "CC BY 4.0",
  "worker.jobs.map.attributionPrefix": "© Toitū Te Whenua LINZ",
  "worker.jobs.map.radiusLabel": "半径",
  "worker.jobs.map.radiusOption": "{km} 公里",
  "worker.jobs.map.clusterLabel": "{area} 有 {count} 张单",
  // 中文没有单复数，与 clusterLabel 同文案；英文版用单数（见 en/worker.ts）。
  "worker.jobs.map.clusterLabelOne": "{area} 有 {count} 张单",
  // 合并聚合点的读屏与弹出框标题（#2737）：{areas} 列成员区域、顿号连接
  //（en 是 "; "，成员里已有 ", "，见 en/worker.ts）；区域列表在前、单数
  // 在后，与单 suburb 的「{area} 有 {count} 张单」语序一致。
  "worker.jobs.map.mergedClusterLabel": "{areas}共有 {count} 张单",
  "worker.jobs.map.mergedAreaSeparator": "、",
  // 地图标注按 Category 大类着色（#2724），键与 en/worker.ts 一一对应；
  // 大类名称照父票表格。markerLabel 是标注的可读文案（aria-label），
  // {groups} 填大类名列表，用顿号连接（groupSeparator）。
  "worker.jobs.map.groupSeparator": "、",
  "worker.jobs.map.group.movingDelivery": "运输搬运",
  "worker.jobs.map.group.cleaning": "清洁",
  "worker.jobs.map.group.outdoor": "户外园艺",
  "worker.jobs.map.group.repairInstall": "维修安装",
  "worker.jobs.map.group.licensedTrades": "持证工种",
  "worker.jobs.map.group.other": "其他",
  // 图例的可访问名（#2725，地图框内顶部的大类图例）。
  "worker.jobs.map.legendLabel": "类型图例",
  "worker.jobs.map.markerLabel": "{area} 有 {count} 张单：{groups}",
  "worker.jobs.map.markerLabelOne": "{area} 有 {count} 张单：{groups}",
  "worker.jobs.map.closeCards": "关闭",
  "worker.jobs.map.loading": "地图加载中…",
  "worker.jobs.map.unplaced": "{count} 张单的区域没法标在地图上，请在列表里查看",
  // 距离说明（#2426），键与 en/worker.ts 一一对应。
  "worker.jobs.distanceNote": "距离按你的常驻地址估算：{area}",
  "worker.jobs.distanceNote.noHomeArea": "填写常驻地址后才能估算距离。",
  // 「使用当前位置」（#2497），键与 en/worker.ts 一一对应。
  "worker.jobs.useCurrentLocation": "使用当前位置",
  "worker.jobs.distanceBasis.current": "按当前位置",
  // 已用当前位置时的说明行与「改回常驻地址」（#2566 / #2577），键与
  // en/worker.ts 一一对应。
  "worker.jobs.distanceNote.current": "距离按你的当前位置估算",
  "worker.jobs.useHomeLocation": "改回常驻地址",
  // 拿不到定位的一句提示（#2498），键与 en/worker.ts 一一对应。
  "worker.jobs.currentLocationFailed": "没拿到当前位置，距离仍按常驻地址估算。",
  // 位置行（#2626）：可见短文案，键与 en/worker.ts 一一对应；可访问名称
  // （aria-label）保留完整文案（上面的 useCurrentLocation /
  // useHomeLocation），sr-only 完整句用 distanceNote*，都不动。
  "worker.jobs.location.current": "当前位置",
  "worker.jobs.location.useCurrentShort": "当前位置",
  "worker.jobs.location.useHomeShort": "改回常驻地址",
  // 工单详情（#235）：「抢单」是全站唯一的 accent 按钮
  "worker.jobDetail.metaTitle": "工单详情 · Worko",
  "worker.jobDetail.youReceive": "到手金额",
  "worker.jobDetail.descriptionTitle": "工作内容",
  // Job 发布照片区块（#2268）：标题与每张图的 alt（带序号拼，写法同
  // requester.jobDetail.photoAlt）。
  "worker.jobDetail.photosTitle": "照片",
  "worker.jobDetail.photoAlt": "工单照片",
  // 所需 Credential 列表的标题（#501）；空列表整块不显示。
  "worker.jobDetail.requiredCredentials": "所需 Credential",
  "worker.jobDetail.grab": "抢单",
  "worker.jobDetail.taken": "已被抢走",
  // 高并发抢同一单的数据库繁忙（#3751）：锁等待 / 池取连接超时的落败方
  // 拿 503 busy——不是「已被抢走」，按钮保持可点，提示稍后再试。
  "worker.jobDetail.busy": "抢单人数过多，系统繁忙，请稍后重试",
  // 已取消 / 已过期的 Job（#1415）：不是被别人抢走，是这张单没法再抢。
  "worker.jobDetail.unavailable": "已无法抢单",
  // 本单 Worker 打开已 Grab 的 Job 详情（#578）：入口替代「已被抢走」
  "worker.jobDetail.viewMyAssignment": "查看我的工单",
  "worker.jobDetail.backToList": "返回抢单",
  // closed 视图（#3424）的一句说明：工人直链打开与自己无关、已不能抢的
  // 工单时，按精简 kind 取（taken / cancelled / expired）。
  "worker.jobDetail.closed.taken": "这个工单已被别人抢走",
  "worker.jobDetail.closed.cancelled": "这个工单已取消，不能再抢",
  "worker.jobDetail.closed.expired": "这个工单已过期，不能再抢",
  // 质保期（#329）：抢单前显示 Category 快照的天数
  "worker.jobDetail.warranty": "质保",
  "worker.jobDetail.warrantyDaysUnit": "天",
  "worker.jobDetail.noWarranty": "无质保",
  // 货物尺寸与重量（#689）：译名与 requester 发布表单一致。
  "worker.jobDetail.cargoSize": "货物尺寸",
  "worker.jobDetail.cargoWeight": "重量",
  "worker.jobDetail.kgUnit": "kg",
  // Requester 评分（#593）：数字由组件拼（写法同 warrantyDaysUnit）。
  "worker.jobDetail.requesterRating": "发单方评分",
  "worker.jobDetail.ratingCountUnitOne": "条评分",
  "worker.jobDetail.ratingCountUnit": "条评分",
  "worker.jobDetail.noRating": "暂无评分",
  "worker.jobDetail.requesterDisputeNotice":
    "该发单方有 Dispute 记录，请确认要求后再抢单",
  // Grab 被平台限制拦下的原因（#483）；Tier／时间窗口沿用既有译名，
  // 不带具体上限数值（t 不支持插值）。
  "worker.jobDetail.grabRejected.timeWindowOverlap":
    "你已有与这张单时间窗口重叠的进行中工单。",
  // 与本单时间重叠的提前说明（#3118）：在抢单按钮上方写明是哪一单。
  // {title} 是重叠工单的标题（显示原文），{time} 是 loader 格式化好的
  // 时间窗口；多张时 {total} 是重叠总张数，en 用总数减一
  // （overlapWarning.others），两个占位都由 fillTemplate 传入。
  "worker.jobDetail.overlapWarning.one":
    "与你已接的「{title}」时间重叠（{time}）",
  "worker.jobDetail.overlapWarning.many":
    "与你已接的「{title}」等 {total} 单时间重叠",
  "worker.jobDetail.grabRejected.concurrencyLimit":
    "你进行中的工单数已达到当前等级的同时接单上限。",
  // 缺少 Job 要求的 Credential（#624 / #501）：引导语，冒号后逐项列出
  // 缺少项的名称，再跟「去申请」链接。
  "worker.jobDetail.grabRejected.credentialMissing":
    "你没有这张单要求的 Credential",
  // Reliability 拦截（#898，#2815 X9）：按暂停原因拆三条——窗口内计入
  // 的事件全是 Abandonment / 全是 No-show / 两种都有；Job 详情和 Jobs
  // 列表的受限横幅共用。{until} 是恢复接单的时刻（suspendedUntil，
  // 页面用 fillTemplate 填服务端按 NZ 时区格式化好的文字）；不带分数
  // 与事件明细（详情看「我的」页的 Reliability 卡片）。No-show 照译名
  // 表保留英文。
  "worker.jobDetail.grabRejected.suspended.abandonment":
    "你近期多次放弃工单，到 {until} 恢复接单。",
  "worker.jobDetail.grabRejected.suspended.noShow":
    "你近期多次被判定 No-show，到 {until} 恢复接单。",
  "worker.jobDetail.grabRejected.suspended.mixed":
    "你近期多次放弃工单或被判定 No-show，到 {until} 恢复接单。",
  "worker.jobDetail.grabRejected.reliabilityLow":
    "你的 Reliability 分数过低，暂时不能抢单。",
  // 被 Ban（#1960）：通用说明，不带理由与到期日（t 不支持插值）。
  "worker.jobDetail.grabRejected.banned": "你的账号已被平台暂停接单。",
  // Grab 时 Job 价格已变（#853）：不带具体价格（t 不支持插值），
  // 引导 Worker 看清新价格再抢。
  "worker.jobDetail.grabRejected.priceChanged":
    "价格已变更，请确认新价格后再抢。",
  // 本 Job 已判 No-show（#2659）：重新放出后原 Worker 再抢被拒；
  // No-show 照 GLOSSARY 保留英文。
  "worker.jobDetail.grabRejected.noShowOnThisJob":
    "你在这张工单上已被判定 No-show（未到场），不能再抢这单。",
  // 绕过禁用按钮提交被拒、原因与事先评估相同（#3061，#3031 部分 1）：
  // 原受限提示上方的一行纯文本（不是 alert），原因由下面那条提示说明。
  // #3307：不以冒号结尾（冒号后没有内容是 #3154 的遗留问题），写成
  // 指向下方原因的完整句子。
  "worker.jobDetail.grabRejected.submitted": "抢单未成功，原因见下方提示。",
  "worker.jobDetail.applyCredentials": "去申请 Credential",
  // 只缺 Equipment 时的说明卡（#2808，UAT4 X4）：这张单对 Worker 仍不可
  // 见（可抢列表不出现、Grab 404），说明卡只列缺的 Equipment 与补充
  // 入口，不带 Job 的标题、描述、价格、地址。
  "worker.jobDetail.equipmentMissing.title": "需要 Equipment",
  "worker.jobDetail.equipmentMissing.body":
    "这张单需要以下 Equipment，在资料里补充后就能查看和抢单：",
  "worker.jobDetail.equipmentMissing.link": "去补充 Equipment",
  // Assignment 详情（#235 最小版：标题 + 状态 + 时间窗口）
  "worker.assignment.metaTitle": "我的工单 · Worko",
  "worker.assignment.backToAssignments": "返回我的工单",
  // 被发单方取消（#3027）：徽章文案（withdrawn 且 Job 已 cancelled、不是
  // 工人自己的退出路径）；Call-out 行的 {amount} 由调用方替换（t 不支持
  // 插值，写法同 checkIn.opensAt 的 {time}），金额是账本实付、与收入页
  // 同源，只 Grab 未签到被取消时不显示这一行。
  "worker.assignment.status.cancelledByRequester": "发单方已取消",
  // 免责退出（#3130）：徽章文案（withdrawn 且 Job 已 cancelled、
  // variations[].withdrawnAt 有值）；徽章下的 Call-out 行与被发单方取消
  // 共用下一行的 worker.assignment.cancelled.callOut。
  "worker.assignment.status.withdrewPenaltyFree": "已免责退出 · 工单已取消",
  "worker.assignment.cancelled.callOut": "Call-out Fee：{amount} 已计入收入",
  // 到场签到 / 完工凭证（#320）
  "worker.assignment.checkIn.title": "到场签到",
  "worker.assignment.checkIn.photoLabel": "开工前照片",
  "worker.assignment.checkIn.submit": "提交签到",
  // 签到未开放时的提示（#1619，GLOSSARY「Check-in」）：{time} 由调用方
  // 替换（t 不支持插值，写法同 workerOpenPhase.opensInMinutes 的 {minutes}）。
  "worker.assignment.checkIn.opensAt": "可在 {time} 后签到",
  // 签到未开放时 Alert 的正文（#2425）：解释为什么现在不能拍照、签到。
  "worker.assignment.checkIn.notOpenReason":
    "签到在时间窗口开始前 1 小时开放，届时才能拍开工照片并签到。",
  // 迟到提示（#2816 X10）：时间窗口开始后、No-show 截止前仍未签到。
  // {time} 是 No-show 截止时刻（noShowDeadline，服务端按 NZ 时间格式化），
  // 由调用方替换（t 不支持插值，写法同 checkIn.opensAt 的 {time}）。
  "worker.assignment.checkIn.lateHint": "已迟到，请在 {time} 前签到",
  // 重新放出的单（#3063）：Job 判 No-show 后重新放出、新工人 Grab 到，
  // 并不迟到——提示只报签到截止时刻，不含「迟到」；{time} 同 lateHint
  // 由调用方替换。
  "worker.assignment.checkIn.deadlineHint": "请在 {time} 前签到",
  // No-show（#2550）：任务详情状态卡、时间线节点与截止后签到被拒的固定
  // 提示。{n} 由调用方用 RELIABILITY_CONFIG 的扣分替换（t 不支持插值），
  // 分数不写死在文案里。Check-in 按译名表译成「签到」，No-show 保留英文
  //（GLOSSARY，同 worker.me.reliability.noShow）。
  "worker.assignment.noShow.title": "已判定 No-show",
  // 误判申诉成立（#2769）：卡标题换「已撤销」口气；维持 / 未申诉仍用上面的 title。
  "worker.assignment.noShow.titleOverturned": "No-show 已撤销",
  "worker.assignment.noShow.markedAtLabel": "判定时间",
  "worker.assignment.noShow.deduction": "Reliability −{n}",
  "worker.assignment.noShow.timelineNode": "已判定 No-show",
  // 时间线「申诉成立」节点（#2729）：No-show 误判申诉成立后紧跟的 done
  // 节点，标签由 noShowTimelineItems 的调用方传入。
  "worker.assignment.noShow.timelineNode.appealUpheld": "申诉成立",
  "worker.assignment.noShow.checkInPastDeadline":
    "签到截止时间已过",
  // No-show 申诉（#2622）：状态卡上的申诉表单与「申诉处理中」。说明的
  // 文本规则与 Dispute 发起同一套（dispute-form 的
  // parseDisputeStatementText），错误码只给固定文案，不带提交值。
  // 来源列的「No-show 申诉」在 operator-disputes 字典。
  "worker.assignment.noShow.appeal.button": "申诉（我实际到场了）",
  "worker.assignment.noShow.appeal.statementLabel": "说明误判原因（必填）",
  "worker.assignment.noShow.appeal.pending": "申诉处理中",
  // 申诉期限（#2671）：判定后 7 天内可申诉，过期后申诉表单换成这行说明。
  "worker.assignment.noShow.appeal.windowClosed":
    "No-show 申诉期已过（判定后 7 天内可申诉）",
  // 判定撤销（#2677 验收）：撤销说明替换红色的 Reliability −40 行（完整
  // 口径待产品确认，状态签与时间线暂不标注）。
  "worker.assignment.noShow.overturned": "No-show 已撤销，Reliability 扣分已退回",
  "worker.assignment.noShow.appeal.error.statement.required":
    "请说明为什么这次 No-show 判错了。",
  "worker.assignment.noShow.appeal.error.statement.invalidCharacters":
    "说明里有无法保存的特殊字符，请删掉后再提交。",
  "worker.assignment.noShow.appeal.error.statement.tooLong":
    "说明最多 500 字。",
  "worker.assignment.evidence.title": "提交完工凭证",
  "worker.assignment.evidence.photoLabel": "完工照片",
  // 完工最少张数的提交前提示（#2419）：{n} 由调用方按 Category 快照的
  // minPhotos 替换（t 不支持插值，写法同 checkIn.opensAt 的 {time}）。
  "worker.assignment.evidence.minPhotos": "本类目至少需要 {n} 张完工照片。",
  "worker.assignment.evidence.noteLabel": "完工说明",
  "worker.assignment.evidence.submit": "提交完工凭证",
  // 现场拍照输入（#411）：「已拍 N 张」拆成前后两段，数字单独渲染
  //（t 不支持插值，写法同 warrantyDaysUnit）。后缀按单复数分两个 key
  //（en 的字典值不许空白串）；zh-CN 两份相同。
  "worker.assignment.photo.take": "拍照",
  "worker.assignment.photo.takeAnother": "再拍一张",
  "worker.assignment.photo.takenCountPrefix": "已拍 ",
  "worker.assignment.photo.takenCountSuffixSingular": " 张",
  "worker.assignment.photo.takenCountSuffix": " 张",
  // 一次选择超过上限的提示（#3311）：{n} 填上限（= 保留的张数），同一
  // 占位符出现两次全替换（i18n/template）。
  "worker.assignment.photo.truncated": "最多 {n} 张，已保留前 {n} 张",
  // 已提交内容的展示区
  "worker.assignment.beforePhoto.title": "开工前照片",
  "worker.assignment.submittedEvidence.title": "已提交的完工凭证",
  // 最近一次打回（#1173）：Requester 打回后 Worker 详情页的原因卡片；
  // 「打回理由」同 requester.jobDetail.reject.reasonLabel 的译名（#1115）
  "worker.assignment.lastRejection.title": "打回理由",
  "worker.assignment.lastRejection.photoAlt": "打回照片",
  // 定位（#40）：只在采集成功时提交；拿不到时照常提交
  "worker.assignment.location.hint":
    "提交时会尝试获取你的定位；拒绝或获取失败时将不带定位提交。",
  "worker.assignment.location.locating": "正在获取定位…",
  // 提交前的定位偏离确认（#1903，ADR 0017 只提示不拦截）：距离超过
  // 500 米才弹，确认后照常提交。{m} 是取整后的米数，代码 split/join 填；
  // 对比点可能是取货或送达地址。标记按译名表「定位偏离」（terms.ts），
  // 不夹英文。
  "worker.assignment.location.mismatch.title": "定位偏离",
  "worker.assignment.location.mismatch.body":
    "你的定位离工单地址约 {m} 米，确认在现场吗？",
  // {km} 由 formatExactDistance 填（≥1000 m 时换用这条，一位小数）
  "worker.assignment.location.mismatch.bodyKm":
    "你的定位离工单地址约 {km} 公里，确认在现场吗？",
  // 送货单（isDelivery）完工凭证偏离时的正文（#3324）：点明对比点是送达
  // 地址；签到仍用上面的 body / bodyKm（对比点是取货或工单地址）。
  "worker.assignment.location.mismatch.bodyDropoff":
    "你的定位离送达地址约 {m} 米，确认在现场吗？",
  "worker.assignment.location.mismatch.bodyDropoffKm":
    "你的定位离送达地址约 {km} 公里，确认在现场吗？",
  "worker.assignment.location.mismatch.confirm": "确认在现场",
  "worker.assignment.location.mismatch.cancel": "取消",
  // 字段错误与 409：文案不带任何提交值（定位是隐私数据）
  "worker.assignment.error.location.invalid": "定位读取失败，请重新提交。",
  "worker.assignment.error.note.required": "请填写完工说明。",
  "worker.assignment.error.note.invalidCharacters": "说明里有无法保存的字符。",
  "worker.assignment.error.note.tooLong": "说明最多 2000 字。",
  "worker.assignment.error.photo.required": "请至少选择一张照片。",
  "worker.assignment.error.photo.invalid": "照片字段无效。",
  "worker.assignment.error.photo.notImage": "文件必须是 JPG、PNG、WebP 或 HEIC 图片。",
  "worker.assignment.error.photo.tooMany": "最多 10 张照片。",
  "worker.assignment.error.photo.tooLarge": "每张照片不超过 10 MB。",
  // Core 拒绝照片证据（#404）：不拼提交值。tooFew 的文案带本类别最少
  // 张数（#2419）：{n} 由调用方按 Category 快照的 minPhotos 替换。
  "worker.assignment.error.photo.tooFew": "照片张数不够，本类目至少需要 {n} 张，请补拍。",
  "worker.assignment.error.photo.capturedOutOfWindow":
    "照片的拍摄时间不在允许范围内，请重拍。",
  "worker.assignment.error.photo.capturedAtMissing": "照片缺少拍摄时间，请重拍。",
  "worker.assignment.error.conflict": "当前状态不能再进行这个操作，请刷新页面。",
  "worker.assignment.error.intent": "未知的表单提交。",
  // Acceptance 之后显示质保到期日（#329）
  "worker.assignment.warrantyEndsAt": "质保到期日",
  // 返修区块（#1569，#1486 拆 2/3）：Warranty Claim 在 GLOSSARY 没有中文
  // 译名，界面按 Rework 词条写「返修」（专指 Warranty Claim；打回重做叫
  //「返工」），不写「售后」「投诉」。Worker / Requester 用术语表的译名；
  // 拒绝后的状态不单独写「已拒绝」（只用于 Variation 被拒）。
  "worker.assignment.warranty.title": "返修",
  "worker.assignment.warranty.descriptionLabel": "需要返修的问题",
  "worker.assignment.warranty.statusLabel": "状态",
  "worker.assignment.warranty.raisedAtPrefix": "发起时间：",
  "worker.assignment.warranty.status.open": "等待你回应",
  "worker.assignment.warranty.status.accepted": "返修中",
  "worker.assignment.warranty.status.repairSubmitted": "已提交返修，等待对方确认",
  "worker.assignment.warranty.status.closed": "返修申请已关闭",
  "worker.assignment.warranty.status.refused": "已拒绝返修",
  "worker.assignment.warranty.status.timedOut": "返修申请超时",
  "worker.assignment.warranty.status.guaranteed": "已由 Guarantee 赔付",
  "worker.assignment.warranty.status.recoveryEscalated": "Recovery 追偿已升级",
  "worker.assignment.warranty.status.reassigned": "已改派其他工人返修",
  "worker.assignment.warranty.accept": "接受返修",
  "worker.assignment.warranty.refuse": "拒绝",
  // 提交返修（#1582）：原 Worker 返修中，做完后提交、等对方确认。
  "worker.assignment.warranty.submitRepair": "提交返修",
  // 回应 / 提交返修撞上状态变化的 409：这张返修申请的状态已经变了
  // （重复提交、页面过期）。专用文案显示在返修区块里，不用
  // worker.assignment.error.conflict。
  "worker.assignment.warranty.conflict":
    "这张返修申请已经回应过了，刷新页面查看最新状态。",
  "worker.assignment.warranty.submitConflict":
    "这张返修申请现在不能提交，刷新页面查看最新状态。",
  // 返修表单（#2925）：返修中的那张上提交照片（必填）和说明（选填）；
  // photoAlt 与提交后的两个小标题共用 repair.* 前缀。
  "worker.assignment.warranty.repair.photoLabel": "返修照片",
  "worker.assignment.warranty.repair.noteLabel": "返修说明",
  "worker.assignment.warranty.repair.noteHint":
    "选填。简单说明修了什么，方便对方确认。",
  "worker.assignment.warranty.repair.photoAlt": "返修照片",
  "worker.assignment.warranty.repair.photoTitle": "已提交的返修照片",
  "worker.assignment.warranty.repair.noteTitle": "返修说明",
  // 张数上限写 5（MAX_REPAIR_PHOTOS）：通用的 worker.assignment.error.photo
  // .tooMany 写的是 10 张（完工凭证的档），不能复用。
  "worker.assignment.warranty.repair.error.photo.required": "请至少选择一张返修照片。",
  "worker.assignment.warranty.repair.error.photo.invalid": "照片字段无效。",
  "worker.assignment.warranty.repair.error.photo.notImage": "文件必须是 JPG、PNG、WebP 或 HEIC 图片。",
  "worker.assignment.warranty.repair.error.photo.tooMany": "最多 5 张照片。",
  "worker.assignment.warranty.repair.error.photo.tooLarge": "每张照片不超过 10 MB。",
  // 说明与打回理由同一套规则（≤500 字符，MAX_CLAIM_DESCRIPTION_LENGTH）。
  "worker.assignment.warranty.repair.error.note.invalidCharacters": "说明里有无法保存的字符。",
  "worker.assignment.warranty.repair.error.note.tooLong": "说明最多 500 字。",
  // Assignment 详情的地址卡片（#577）：Acceptance 之前是完整地址
  "worker.assignment.address": "地址",
  // 送货类 Assignment（#690）：Check-in 就是取货；提货单号按 GLOSSARY
  // 译名（同 requester.postJob.field.pickupReference），送达地址同
  // requester.postJob.section.dropoffAddress。
  "worker.assignment.pickUp.title": "取货",
  "worker.assignment.pickUp.submit": "取货",
  // 取货未开放时的提示（#1619）：{time} 由调用方替换，写法同 checkIn.opensAt。
  "worker.assignment.pickUp.opensAt": "可在 {time} 后取货",
  // 取货未开放时 Alert 的正文（#2425）：写法同 checkIn.notOpenReason。
  "worker.assignment.pickUp.notOpenReason":
    "取货在时间窗口开始前 1 小时开放，届时才能拍取货照片并取货。",
  "worker.assignment.pickUp.photoLabel": "取货照片",
  "worker.assignment.pickupPhoto.title": "取货照片",
  "worker.assignment.pickedUpAt": "取货时间",
  "worker.assignment.pickupReference": "提货单号",
  "worker.assignment.dropoffAddress": "送达地址",
  // 在地图中打开（#1522）：详细地址旁跳转 Google Maps 的链接。不带用途的
  // openInMaps 给非送货单（只有一个地址）和返修单页用；送货单的取货、
  // 送达各写明用途（EXE-008，#3833），读屏软件靠链接名称区分。
  "worker.assignment.openInMaps": "在地图中打开",
  "worker.assignment.openPickupInMaps": "在地图中打开取货地址",
  "worker.assignment.openDropoffInMaps": "在地图中打开送达地址",
  // 提出 Variation（#399）：追加金额 + 说明，待 Requester 批准（术语不译，同 Tier）
  "worker.assignment.variation.title": "提出 Variation",
  "worker.assignment.variation.amountLabel": "追加金额（NZD）",
  "worker.assignment.variation.noteLabel": "追加内容说明",
  "worker.assignment.variation.submit": "提交待批准",
  "worker.assignment.variation.pending.title": "Variation 待批准",
  "worker.assignment.variation.pending.hint": "发单方回应后才能提交完工凭证。",
  "worker.assignment.variation.pending.amountLabel": "追加金额",
  "worker.assignment.variation.pending.noteLabel": "追加说明",
  // 最后一条 Variation 被拒（含超时视为拒绝，#403 拆 2/2）：被拒提示、
  // 免责退出按钮与 Call-out Fee 预算（金额由 loader formatNzd 后拼接）。
  "worker.assignment.variation.rejected.title": "Variation 已被拒绝",
  "worker.assignment.variation.rejected.timeoutHint":
    "发单方未在 2 小时内回应，这条 Variation 超时视为拒绝。",
  // 最后一条 Variation 到期未付款（#3763）：Requester 批准后未在期限内
  // 付款（expiredUnpaid，业务处理同拒绝，ADR 0018）；免责退出按钮由页面
  // 按 rejectedVariation 显隐（#3762 放开 Core 后才出现）。
  "worker.assignment.variation.expiredUnpaid.title": "已过期（未付款）",
  "worker.assignment.variation.expiredUnpaid.hint":
    "发单方未在期限内付款，这部分追加工作不会付款，请勿继续。",
  // 最后一条 Variation 已批准（#1780）：卡片与被拒卡片同规则只在
  // checkedIn 显示，金额由 loader formatNzd 后拼接。
  "worker.assignment.variation.approved.title": "Variation 已批准",
  "worker.assignment.variation.approved.amountLabel": "追加金额",
  // 实得金额卡（#3735 WRK-065）：已结算单的工人实得金额与构成，合计与
  // 分项金额由 loader formatNzd，分项标签复用 worker.earnings.list.
  // breakdown.*（按单列表同一套，两处口径对得上）。
  "worker.assignment.earned.title": "到手金额",
  "worker.assignment.earned.total": "合计",
  "worker.assignment.variation.withdraw.submit": "免责退出",
  "worker.assignment.variation.withdraw.callOutFee":
    "本次退出可得的 Call-out Fee：",
  "worker.assignment.variation.withdraw.noCallOutFee":
    "本次退出不支付 Call-out Fee。",
  // VAR-006（#3758）确认框（en 同块）：confirm 文案故意不同于触发按钮，
  // e2e 按 role + name 定位不能撞上两个同名按钮。
  "worker.assignment.variation.withdraw.confirmTitle": "确认免责退出？",
  "worker.assignment.variation.withdraw.confirmBody":
    "退出后不能再提交完工凭证，工单也会转为已取消。",
  "worker.assignment.variation.withdraw.confirm": "确认退出",
  "worker.assignment.variation.withdraw.cancel": "取消",
  "worker.assignment.variation.error.amount.invalidPrice": "请输入有效的金额。",
  "worker.assignment.variation.error.amount.priceNotPositive": "金额必须大于 0。",
  "worker.assignment.variation.error.amount.priceTooHigh": "金额超出上限。",
  "worker.assignment.variation.error.amount.cumulativeCapExceeded": "改动太大，请让发单方另发一张工单。",
  "worker.assignment.variation.error.note.required": "请填写追加内容说明。",
  "worker.assignment.variation.error.note.invalidCharacters": "说明里有无法保存的字符。",
  "worker.assignment.variation.error.note.tooLong": "说明最多 1000 字。",
  "worker.assignment.variation.error.note.englishUnavailable":
    "暂时无法生成英文版本，请稍后重试。",
  // Worker 放弃这单（#631 Abandonment 6/9）：确认对话框按时间分档的
  // Reliability 扣减文案（afterStart 档要写明 Job 会过期）。
  "worker.assignment.abandon.submit": "放弃这单",
  "worker.assignment.abandon.confirmTitle": "放弃这单？",
  "worker.assignment.abandon.confirm": "放弃这单",
  "worker.assignment.abandon.cancel": "取消",
  "worker.assignment.abandon.severity.light": "现在放弃会轻度扣减你的 Reliability 分数。",
  "worker.assignment.abandon.severity.heavy": "现在放弃会重度扣减你的 Reliability 分数。",
  "worker.assignment.abandon.severityChanged":
    "打开页面后放弃的后果已经变化，请重新查看并确认。",
  "worker.assignment.abandon.severity.afterStart":
    "现在放弃会按最重一档扣减 Reliability 分数，这张工单也会过期。",
  // Worker 发起 Dispute（#1213）：首次被打回后对裁决有异议时提交说明
  // 与辅证照片（0–5 张），提交后单子转 disputed、表单消失。Dispute 按
  // 译名约定保留英文（#1115）。错误码只给固定文案，不带提交值。
  "worker.assignment.dispute.raise.title": "发起 Dispute",
  "worker.assignment.dispute.raise.statementLabel": "说明哪里有问题（必填）",
  "worker.assignment.dispute.raise.photoLabel": "附照片（可选，最多 5 张）",
  "worker.assignment.dispute.raise.submit": "提交 Dispute",
  "worker.assignment.dispute.raise.error.statement.required":
    "请说明哪里有问题。",
  "worker.assignment.dispute.raise.error.statement.invalidCharacters":
    "说明里有无法保存的特殊字符，请删掉后再提交。",
  "worker.assignment.dispute.raise.error.statement.tooLong":
    "说明最多 500 字。",
  "worker.assignment.dispute.raise.error.photo.tooMany":
    "照片最多 5 张。",
  "worker.assignment.dispute.raise.error.photo.tooLarge":
    "有照片太大，无法上传。",
  "worker.assignment.dispute.raise.error.photo.invalid":
    "照片读取失败，请重新选择图片文件。",
  "worker.assignment.dispute.raise.error.photo.notImage":
    "文件必须是 JPG、PNG、WebP 或 HEIC 图片。",
  // Worker 视角的 Dispute 裁决状态卡（#1214）：译名按统一译名表
  //（运营 / 发单方 / 返工，Dispute 保留英文）。拆分金额用前后缀键拼。
  "worker.assignment.dispute.status.title.awaiting": "等待运营裁决",
  "worker.assignment.dispute.status.title.rework": "已要求返工",
  "worker.assignment.dispute.status.title.resolved": "裁决已确认",
  "worker.assignment.dispute.status.resolved.payWorker": "全额付给你。",
  "worker.assignment.dispute.status.resolved.refundRequester":
    "全额退给发单方。",
  "worker.assignment.dispute.status.resolved.splitPrefix": "按比例拆分（你得 ",
  "worker.assignment.dispute.status.resolved.splitSuffix": "）。",
  "worker.assignment.dispute.status.final": "裁决为终局",
  // 卡里的 Dispute 说明小标题（#1330）：Worker 自己发起 Dispute 时写的
  // 说明。
  "worker.assignment.dispute.status.statementTitle": "你提交的 Dispute 说明",
  // 我的工单列表（#300）：进行中 / 已完成两个分段
  "worker.assignments.metaTitle": "我的工单 · Worko",
  "worker.assignments.title": "我的工单",
  "worker.assignments.inProgress": "进行中",
  "worker.assignments.completed": "已完成",
  "worker.assignments.empty.inProgress": "还没有进行中的工单",
  "worker.assignments.empty.completed": "还没有已完成的工单",
  // 我的工单：放弃成功后（?abandoned=1）的成功提示（#631 6/9）
  "worker.assignments.abandoned": "已放弃这单。",
  // 我的工单：未结 Recovery 余额提示（#334，金额由 Money 渲染）
  "worker.assignments.recovery.title": "待扣回金额",
  "worker.assignments.recovery.body": "这笔欠款会从你之后的打款里扣回：",
  // 我的工单列表：「质保待处理」徽章（#1570）——这一单有等 Worker 回应的
  // Warranty Claim（只认 open 状态，与详情页返修区块的状态文案不同义）
  "worker.assignments.warrantyPending": "返修申请待处理",
  // 我的工单列表：No-show 徽章（#2551）——被判 No-show 的单不再显示成
  // 「已退出」；No-show 照 GLOSSARY 保留英文（同 worker.me.reliability.noShow）
  "worker.assignments.noShow": "No-show",
  // No-show 误判申诉成立的徽章：任务详情标题旁（#2729）与「我的工单」
  // 列表卡片（#2730）——撤销后的文案，色调与图标仍沿用 withdrawn。
  "worker.assignments.noShowOverturned": "No-show 已撤销（申诉成立）",
  // Worker 设置页（#384）：类目 / 设备 / Service Area（常驻 suburb + 半径）
  "worker.me.metaTitle": "我的设置 · Worko",
  "worker.me.title": "我的设置",
  "worker.me.description": "你的类目、设备与接单范围决定你能看到哪些工单。",
  "worker.me.section.serviceArea": "接单范围",
  "worker.me.section.categories": "类目",
  "worker.me.section.equipment": "设备",
  "worker.me.field.homeSuburb": "常驻城区",
  "worker.me.field.homeCity": "城市",
  // 城区选择（#2460）：水合后城市换下拉、城区换可过滤 combobox 的新文案
  "worker.me.field.homeCityPlaceholder": "选择城市",
  "worker.me.field.homeSuburbFilterHelp": "先选城市，再输入城区名筛选",
  "worker.me.field.homeSuburbNoMatch": "没有匹配的城区",
  "worker.me.field.homeSuburbOptions": "城区选项",
  "worker.me.field.radiusKm": "接单半径（km）",
  "worker.me.field.radiusKmHelp":
    "工单城区距你的常驻城区在这个距离内时，你才能看到它。",
  "worker.me.save": "保存",
  "worker.me.saving": "正在保存…",
  "worker.me.saved": "已保存。",
  // 错误码 → 文案：不带任何提交值（常驻 suburb 是位置隐私数据）
  "worker.me.error.required": "请填写这个字段。",
  "worker.me.error.invalidCharacters": "这个字段里有无法保存的字符。",
  "worker.me.error.tooLong": "不能超过 100 个字符。",
  "worker.me.error.invalid": "这个值无效。",
  "worker.me.error.outOfRange": "半径必须是 1 到 200 的整数。",
  "worker.me.error.notFound": "查不到这个城区和城市的组合。",
  // 短信推送卡片（#651、#1178）：免打扰时段与每日上限，全部留空 = 不限；
  // 打回通知同样遵守免打扰与上限为 0 不发（不计入每日次数）
  "worker.me.sms.section": "短信推送",
  "worker.me.sms.description":
    "有匹配你的新工单时我们会发短信通知。可设置免打扰时段（24 小时制 HH:MM，如 22:00）和每日短信上限，全部留空表示不限。打回返工通知也会发短信，但在免打扰时段内或每日上限为 0 时不发。",
  "worker.me.sms.field.quietStart": "免打扰开始",
  "worker.me.sms.field.quietEnd": "免打扰结束",
  "worker.me.sms.field.dailySmsLimit": "每日短信上限",
  "worker.me.sms.save": "保存",
  "worker.me.sms.saved": "推送设置已保存。",
  // 短信偏好表单的错误码（#651）：invalid / invalidTime / limitOutOfRange /
  // pairRequired 来自表单解析，profileRequired 来自 action（先填资料）
  "worker.me.error.invalidTime": "请输入 24 小时制的 HH:MM 时刻（00:00–23:59）。",
  "worker.me.error.limitOutOfRange": "每日上限必须是 0 到 50 的整数。",
  "worker.me.error.pairRequired": "免打扰的开始和结束要同时填写，或同时留空。",
  "worker.me.error.profileRequired":
    "请先在上方填好接单范围、类目和设备，再设置短信推送。",
  // 收款银行账户卡片（#1306，ADR 0015）：Payout → 打款；示例账号用全 0。
  "worker.me.bank.section": "收款银行账户",
  "worker.me.bank.description":
    "打款会转到这个新西兰银行账户。账号按 BB-bbbb-AAAAAAA-SSS 的格式填写，例如 00-0000-0000000-000。保存后页面只显示部分账号。",
  "worker.me.bank.field.accountName": "收款户名",
  "worker.me.bank.field.accountNumber": "银行账号",
  "worker.me.bank.current": "已保存的账户",
  "worker.me.bank.none": "尚未填写银行账户。",
  "worker.me.bank.save": "保存",
  "worker.me.bank.saved": "银行账户已保存。",
  "worker.me.error.invalidBankAccount":
    "请按 BB-bbbb-AAAAAAA-SSS 的格式填写银行账号，例如 00-0000-0000000-000（只用数字）。",
  "worker.me.error.invalidAccountName": "请填写收款户名（1–50 个字符）。",
  // #1606（#1511 拆 3/3）：位数对了、但银行代码或支行号不在登记范围内。
  "worker.me.error.unknownBankBranch": "这个银行 / 支行号不存在，请核对。",
  // Tier 卡片（#489）：四档名称沿用 #481 的约定（新人、熟练、资深、认证）；
  // 数字由组件拼（t 不支持插值，写法同 warranty 的「文案 + 数值」）。
  "worker.me.tier.section": "等级",
  "worker.me.tier.current": "当前等级",
  "worker.me.tier.newcomer": "新人",
  "worker.me.tier.skilled": "熟练",
  "worker.me.tier.senior": "资深",
  "worker.me.tier.certified": "认证",
  "worker.me.tier.completedJobs": "完成单数",
  "worker.me.tier.averageRating": "平均分",
  "worker.me.tier.noRating": "暂无评分",
  "worker.me.tier.ratingCount": "评分条数",
  "worker.me.tier.maxConcurrent": "同时接单上限",
  "worker.me.tier.next": "下一档",
  "worker.me.tier.jobsShortBefore": "还差",
  "worker.me.tier.jobsShortAfter": "单",
  "worker.me.tier.minAverageRating": "平均分需达到",
  "worker.me.tier.requiresCredential": "需要平台核验的 Credential",
  "worker.me.tier.reachedTop": "已达最高档。",
  // Reliability 卡片（#635）：分数、抢单阈值与逐条扣分记录；带日期的句子
  // 按 Before 拆键（t 不支持插值，写法同 tier 的 jobsShort）。
  "worker.me.reliability.section": "Reliability",
  "worker.me.reliability.score": "Reliability 分数",
  "worker.me.reliability.minScoreToGrab": "抢单要求的最低分数",
  "worker.me.reliability.factors": "扣分记录",
  "worker.me.reliability.empty": "暂无扣分记录。",
  "worker.me.reliability.light": "轻度放弃",
  "worker.me.reliability.heavy": "重度放弃",
  "worker.me.reliability.afterStart": "开工后放弃",
  "worker.me.reliability.disputeLoss": "Dispute 败诉",
  // Recovery 扣分（#1048）：拒绝返修 / 返修超时，原因照 warranty 的 cause。
  "worker.me.reliability.recoveryRefused": "拒绝返修",
  "worker.me.reliability.recoveryTimedOut": "返修超时",
  // No-show（#2548）：中文正文也直接用 No-show（GLOSSARY），分数不写进文案。
  "worker.me.reliability.noShow": "No-show",
  // No-show 申诉成立的撤销行（#3311）：分值已如数退还，{n} 填退还的
  // 分数（fillTemplate；措辞同 operator.workers.detail.reliability.overturned）。
  "worker.me.reliability.overturned": "已撤销，已还 {n} 分",
  "worker.me.reliability.suspendedBefore": "暂停抢单至",
  "worker.me.reliability.low": "Reliability 过低，暂时不能抢单。",
  // 「我的 Credential」链接与提醒标记（#761）：标记在有记录处于提醒期或
  //（未续期的）过期时出现。
  "worker.me.credentialsLink": "我的 Credential",
  "worker.me.credentialsAttention": "需要处理",
  // 收入页（#686 拆 1/3）：汇总五个数与本人的 Payout 记录。说法按
  // GLOSSARY「资金」一节：锁定中 / 待打款 / 未结 Recovery / 已打款累计；
  // 转账中与行状态的说法照运营侧 operator.payouts.lineStatus.*（#1705）。
  // Recovery 措辞参照 worker.assignments.recovery.*。
  "worker.earnings.metaTitle": "收入 · Worko",
  "worker.earnings.title": "收入",
  "worker.earnings.locked": "锁定中",
  "worker.earnings.payable": "待打款",
  "worker.earnings.inTransfer": "转账中",
  "worker.earnings.recoveryOutstanding": "未结 Recovery",
  "worker.earnings.paidTotal": "已打款累计",
  "worker.earnings.recovery.title": "待扣回金额",
  "worker.earnings.recovery.next": "下一次打款将扣回：",
  "worker.earnings.payouts.title": "打款记录",
  "worker.earnings.payouts.column.date": "日期",
  "worker.earnings.payouts.column.amount": "实付金额",
  "worker.earnings.payouts.column.recovered": "本次扣回",
  "worker.earnings.payouts.column.status": "状态",
  "worker.earnings.payouts.status.pending": "待转账",
  "worker.earnings.payouts.status.paid": "已转账",
  "worker.earnings.payouts.empty": "还没有打款记录",
  "worker.earnings.payouts.emptyDescription":
    "每次打款的日期和实付金额会列在这里。",
  // 按单列表（#1706）：每个 Assignment 一行的资金状态。徽章按译名表：
  // 已锁定 / 待打款 / 转账中 / 已打款（转账中的说法与 #1705 一致）；
  // ADR 0004：没有 Retention 状态。
  "worker.earnings.list.title": "按单资金状态",
  "worker.earnings.list.column.job": "工单",
  "worker.earnings.list.column.amount": "到手金额",
  "worker.earnings.list.column.status": "状态",
  "worker.earnings.list.empty": "还没有接的单",
  "worker.earnings.list.emptyDescription":
    "每个接过的工单会和它的资金状态一起列在这里。",
  // 行内分项（#2811、#3446）：非 0 的分项逐行列在该行金额下方，之和等于
  // 行金额；术语按 terms.ts：Variation、Call-out Fee、Dispute 保留英文；
  // 返修费是 Warranty Claim 改派场景的费用（GLOSSARY：返修指 Warranty
  // Claim），从「其他调整」里拆出来单独成项。
  "worker.earnings.list.breakdown.jobPrice": "工单价格",
  "worker.earnings.list.breakdown.variation": "Variation",
  "worker.earnings.list.breakdown.callOutFee": "Call-out Fee",
  "worker.earnings.list.breakdown.repairFee": "返修费",
  "worker.earnings.list.breakdown.dispute": "Dispute 裁决",
  "worker.earnings.list.breakdown.other": "其他调整",
  // 行金额是这一单进账的金额（#2811）：分项之和等于行金额；Recovery 扣回
  // 在打款批次里扣，不在按单列表里。#3446 起说明里写明返修费与 Dispute
  // 裁决的含义。
  "worker.earnings.list.note":
    "每行金额是这一单进账的金额，下方分项相加等于行金额。返修费是质保返修改派给其他工人时由平台 Guarantee 出资支付的费用；Dispute 裁决是运营就 Dispute 作出裁决后判给你的金额。Recovery 扣回（在打款批次里扣）和 Additional Bonus 不在按单列表里，只计入上方汇总。",
  "worker.earnings.fundStatus.locked": "已锁定",
  "worker.earnings.fundStatus.payable": "待打款",
  "worker.earnings.fundStatus.inTransfer": "转账中",
  "worker.earnings.fundStatus.paid": "已打款",
};

export default zhCN;
