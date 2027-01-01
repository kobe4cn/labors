// English dictionary, keys for Worker pages (worker.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "worker.shell.title": "Jobs",
  "worker.shell.navLabel": "Worker main navigation",
  // 可抢列表（#235）
  "worker.jobs.metaTitle": "Jobs · Worko",
  "worker.jobs.empty.title": "No open jobs right now",
  "worker.jobs.empty.description":
    "New jobs will appear here — check back soon.",
  // 资料未填全的引导（#1535）：按资料状态显示，不看列表是否为空。
  // 链接文字避开底栏的「Me」，避免页面级 exact 定位撞车。
  "worker.jobs.profileIncomplete.title": "Profile incomplete",
  "worker.jobs.profileIncomplete.body":
    "Your service area and Category decide which jobs you can see. Add them in your profile first.",
  "worker.jobs.profileIncomplete.link": "Complete your profile",
  // 被 Ban 的暂停接单提示（#2009）：「我的」页与接单列表（#2010）共用
  // WorkerBanNotice。理由是 Operator 写的原文，经 TranslatedText 纯文本
  // 渲染（#3533），所以这里只剩标签文字、不带 {reason} 占位符。
  "worker.ban.title": "Paused from grabbing new jobs",
  "worker.ban.until": "Until {date} (inclusive)",
  "worker.ban.untilLifted": "Until the platform lifts it",
  "worker.ban.reason": "Reason:",
  "worker.ban.body":
    "You can still sign in, finish the Assignments you already have, and view your earnings.",
  // 受限横幅的共用标题（#2815 X9）：Jobs 列表顶部的各条抢单受限——
  // Reliability 暂停、工作权利过期、Reliability 过低（#3030）——都用
  // 它；正文按原因拆好的三条键与 Job 详情共用（下面
  // grabRejected.suspended.*），标题避开 Ban 横幅的「Paused」说法。
  "worker.jobs.suspension.title": "Grabbing new jobs is temporarily limited",
  // 工作权利过期的受限横幅（#3030）：正文写明过期，链接去核验页更新；
  // 不带签证到期日（细节在核验页），标题共用上面的 suspension.title。
  "worker.jobs.notice.workRightsExpired":
    "Your work rights have expired, so you can't grab new jobs right now.",
  "worker.jobs.notice.workRightsExpiredLink": "Update your work rights",
  "worker.jobs.empty.incompleteTitle": "Finish your profile to see matched jobs",
  "worker.jobs.empty.incompleteDescription":
    "Add your home suburb and at least one Category in Me, then matched jobs will appear here.",
  // 卡片的大约距离（#1828，ADR 0009 / ADR 0017：suburb 中心点估算）。
  // 数字由 roundDistanceKm 取整后填入 {km}（t 不支持插值）；不足 1 km
  // 用 distanceUnder1（不带「~」，避免「~<1 km」这种别扭文案）。
  "worker.jobs.distance": "~{km} km",
  "worker.jobs.distanceUnder1": "<1 km",
  // 送货单（#1828）：距离按取货点算，卡片写明；另显示取货到送达的
  // 估算。{distance} 是同语言 formatDistanceKm 的结果（带「~」或「<1」）。
  "worker.jobs.distanceToPickup": "to pickup",
  "worker.jobs.pickupToDropoff": "Pickup to drop-off {distance}",
  // 卡片第二行的取货 / 送达区域标签（#2429，ADR 0019）：{area} 是
  // 「suburb, city」（t 不支持插值，渲染时 split/join）。
  "worker.jobs.pickupArea": "Pickup: {area}",
  "worker.jobs.dropoffArea": "Drop-off: {area}",
  // 列表的排序下拉（#1829 改下拉，#2621 拆 2/4）：compactLabel 是 select
  // 的可访问名（aria-label），选项用精简文案（中文不加「按」字头）。
  "worker.jobs.sort.compactLabel": "Sort",
  "worker.jobs.sort.option.start": "Start time",
  "worker.jobs.sort.option.distance": "Distance",
  // 列表 / 地图视图切换与地图视图（#2574，ADR 0020）：一次加齐，接 Leaflet
  // 的下一张子票不再改字典。占位符渲染时 split/join：{km} 半径公里数、
  // {count} 张数、{area} 区域名。attribution 是 LINZ 署名链接的文字，
  // attributionPrefix 是它前面的版权方。
  "worker.jobs.view.label": "View",
  "worker.jobs.view.list": "List",
  "worker.jobs.view.map": "Map",
  "worker.jobs.map.unavailableTitle": "Map unavailable",
  "worker.jobs.map.unavailableDescription":
    "The map can't be shown right now. The list still works.",
  "worker.jobs.map.attribution": "CC BY 4.0",
  "worker.jobs.map.attributionPrefix": "© Toitū Te Whenua LINZ",
  "worker.jobs.map.radiusLabel": "Radius",
  "worker.jobs.map.radiusOption": "{km} km",
  "worker.jobs.map.clusterLabel": "{count} jobs in {area}",
  // count=1 时用单数（#2599 review：英文单复数要正确）；中文没有单复数，两个键同文案。
  "worker.jobs.map.clusterLabelOne": "{count} job in {area}",
  // 合并聚合点的读屏与弹出框标题（#2737）：多个 suburb 并成一个合并点时
  // 用 {areas} 列成员区域。成员文案（areaText 的「suburb, city」）里已有
  // ", "，en 用 "; " 连接成员才不混淆；中文版用顿号（见 zh-CN/worker.ts）。
  "worker.jobs.map.mergedClusterLabel": "{count} jobs in {areas}",
  "worker.jobs.map.mergedAreaSeparator": "; ",
  // 地图标注按 Category 大类着色（#2724，父票 #2633）：group.* 的 5 个
  // 键由 app/worker/category-group.ts 的归类表引用，键名与 GroupKey 一一
  // 对应、名称照父票表格；other 是未知 / null Category 的默认大类。
  // markerLabel 是标注的可读文案（aria-label）：{count} 张数、{area}
  // 区域名、{groups} 大类名列表（顺序照归类表，groupSeparator 连接）。
  // 单数走 markerLabelOne（同 clusterLabelOne 的理由）；弹出框标题
  //（clusterLabel）不带大类名，不改。
  "worker.jobs.map.groupSeparator": ", ",
  "worker.jobs.map.group.movingDelivery": "Moving & delivery",
  "worker.jobs.map.group.cleaning": "Cleaning",
  "worker.jobs.map.group.outdoor": "Outdoor",
  "worker.jobs.map.group.repairInstall": "Repair & install",
  "worker.jobs.map.group.licensedTrades": "Licensed trades",
  "worker.jobs.map.group.other": "Other",
  // 图例的可访问名（#2725，地图框内顶部的大类图例）。
  "worker.jobs.map.legendLabel": "Job types",
  "worker.jobs.map.markerLabel": "{count} jobs in {area}: {groups}",
  "worker.jobs.map.markerLabelOne": "1 job in {area}: {groups}",
  "worker.jobs.map.closeCards": "Close",
  "worker.jobs.map.loading": "Loading map…",
  "worker.jobs.map.unplaced":
    "{count} jobs can't be placed on the map — see the list",
  // 距离说明（#2426）：排序切换上方一行注明估算口径，{area} 填当前常驻
  // 区域（「suburb, city」；t 不支持插值，渲染时 split/join）。没有常驻
  // 区域（没有 Worker 资料）时列表必为空、排序条不渲染，noHomeArea 并进
  // 资料未填全的 hint（复用 hint 里现成的 /worker/me 链接，不另放一个）。
  "worker.jobs.distanceNote":
    "Distances are estimated from your home area: {area}",
  "worker.jobs.distanceNote.noHomeArea":
    "Add your home address to see estimated distances.",
  // 「使用当前位置」（#2497，ADR 0020）：Worker 点了按钮浏览器才取定位
  // （进页不弹授权），拿到后距离与「按距离」排序改按当前位置算；卡片
  // 距离与说明行标注口径（distanceBasis.current，拼在距离文案后面）。
  "worker.jobs.useCurrentLocation": "Use current location",
  "worker.jobs.distanceBasis.current": "by current location",
  // 已用当前位置时的完整说明行与「改回常驻地址」按钮（#2566 / #2577）：
  // 只在挂载后、拿到定位时渲染；改回后说明行回到上面的 distanceNote。
  "worker.jobs.distanceNote.current":
    "Distances are estimated from your current location",
  "worker.jobs.useHomeLocation": "Use home address",
  // 拿不到定位（拒绝 / 不可用 / 超时 / 不支持）的一句提示（#2498）：常驻
  // 区域估算照旧，页面不报错；info Alert（role="status"）挂在按钮下。
  "worker.jobs.currentLocationFailed":
    "Couldn't get your location — distances are still estimated from your home area.",
  // 位置行（#2626）：可见短文案——左边当前依据（「Current location」）与
  // 右边小号按钮的可见文字。可访问名称（aria-label）保留完整文案
  //（上面的 useCurrentLocation / useHomeLocation），sr-only 完整句用
  // distanceNote*，都不动。
  "worker.jobs.location.current": "Current location",
  "worker.jobs.location.useCurrentShort": "Current location",
  "worker.jobs.location.useHomeShort": "Home address",
  // 工单详情（#235）：「抢单」是全站唯一的 accent 按钮
  "worker.jobDetail.metaTitle": "Job details · Worko",
  "worker.jobDetail.youReceive": "You receive",
  "worker.jobDetail.descriptionTitle": "Description",
  // Job 发布照片区块（#2268）：标题与每张图的 alt（带序号拼，写法同
  // requester.jobDetail.photoAlt）。
  "worker.jobDetail.photosTitle": "Photos",
  "worker.jobDetail.photoAlt": "Job photo",
  // 所需 Credential 列表的标题（#501）；空列表整块不显示。
  "worker.jobDetail.requiredCredentials": "Required credentials",
  "worker.jobDetail.grab": "Grab this job",
  "worker.jobDetail.taken": "Already grabbed",
  // Database-busy retry hint for grab under high concurrency (#3751):
  // lock-wait / pool-acquisition timeouts return 503 busy — not
  // "already grabbed", the button stays enabled.
  "worker.jobDetail.busy":
    "Too many people are grabbing right now. Please try again.",
  // 已取消 / 已过期的 Job（#1415）：不是被别人抢走，是这张单没法再抢。
  "worker.jobDetail.unavailable": "No longer available",
  // 本单 Worker 打开已 Grab 的 Job 详情（#578）：入口替代「已被抢走」
  "worker.jobDetail.viewMyAssignment": "View my assignment",
  "worker.jobDetail.backToList": "Back to jobs",
  // closed 视图（#3424）的一句说明：工人直链打开与自己无关、已不能抢的
  // 工单时，按精简 kind 取（taken / cancelled / expired）。
  "worker.jobDetail.closed.taken": "This job has been grabbed by someone else",
  "worker.jobDetail.closed.cancelled":
    "This job was cancelled and can no longer be grabbed",
  "worker.jobDetail.closed.expired":
    "This job has expired and can no longer be grabbed",
  // 质保期（#329）：抢单前显示 Category 快照的天数
  "worker.jobDetail.warranty": "Warranty",
  "worker.jobDetail.warrantyDaysUnit": "days",
  "worker.jobDetail.noWarranty": "No warranty",
  // 货物尺寸与重量（#689）：送货类 Job 的公开字段；译名与 requester
  // 发布表单（requester.postJob.field.*）一致。
  "worker.jobDetail.cargoSize": "Size",
  "worker.jobDetail.cargoWeight": "Weight",
  "worker.jobDetail.kgUnit": "kg",
  // Requester 评分（#593）：Grab 前展示聚合；数字由组件拼
  //（t 不支持插值，写法同 warrantyDaysUnit）。
  "worker.jobDetail.requesterRating": "Requester rating",
  // 评分条数按单复数显示（#3495）：count=1 用 One 键（同 clusterLabelOne 的做法）
  "worker.jobDetail.ratingCountUnitOne": "rating",
  "worker.jobDetail.ratingCountUnit": "ratings",
  "worker.jobDetail.noRating": "No ratings yet",
  "worker.jobDetail.requesterDisputeNotice":
    "This requester has a dispute record. Please confirm the requirements before grabbing.",
  // Grab 被平台限制拦下的原因（#483）：不带具体上限数值（t 不支持插值）。
  "worker.jobDetail.grabRejected.timeWindowOverlap":
    "You already have a job that overlaps this time window.",
  // 与本单时间重叠的提前说明（#3118）：在 Grab 按钮上方写明是哪一单。
  // {title} 是重叠单的标题（显示原文），{time} 是 loader 格式化好的
  // 时间窗口；多张时 {others} 是总数减一（避免 "1 other jobs"），zh 用
  // 总张数（overlapWarning.total），两个占位都由 fillTemplate 传入。
  "worker.jobDetail.overlapWarning.one":
    "Overlaps with a job you've grabbed: {title} ({time})",
  "worker.jobDetail.overlapWarning.many":
    "Overlaps with {title} and {others} other job(s) you've grabbed",
  "worker.jobDetail.grabRejected.concurrencyLimit":
    "You've reached your current tier's limit for jobs in progress.",
  // 缺少 Job 要求的 Credential（#624 / #501）：引导语，冒号后逐项列出
  // 缺少项的名称，再跟「去申请」链接。
  "worker.jobDetail.grabRejected.credentialMissing":
    "You don't have the credentials this job requires",
  // Reliability 拦截（#898，#2815 X9）：按暂停原因拆三条——窗口内计入
  // 的事件全是 Abandonment / 全是 No-show / 两种都有；Job 详情和 Jobs
  // 列表的受限横幅（#2815 X9）共用。{until} 是恢复接单的时刻
  //（suspendedUntil，页面用 fillTemplate 填服务端按 NZ 时区格式化好
  // 的文字）；不带分数与事件明细（详情看「我的」页的 Reliability
  // 卡片）。
  "worker.jobDetail.grabRejected.suspended.abandonment":
    "You've abandoned jobs too many times recently, so you can't grab new jobs until {until}.",
  "worker.jobDetail.grabRejected.suspended.noShow":
    "You've been marked a No-show too many times recently, so you can't grab new jobs until {until}.",
  "worker.jobDetail.grabRejected.suspended.mixed":
    "You've abandoned jobs and been marked a No-show too many times recently, so you can't grab new jobs until {until}.",
  "worker.jobDetail.grabRejected.reliabilityLow":
    "Your Reliability score is too low to grab jobs right now.",
  // 被 Ban（#1960）：通用说明，不带理由与到期日（t 不支持插值）。
  // #3307：en 与 Ban 横幅标题（worker.ban.title）同一套 paused 口径，
  // 不再写 banned。
  "worker.jobDetail.grabRejected.banned":
    "You've been paused from grabbing new jobs.",
  // Grab 时 Job 价格已变（#853）：不带具体价格（t 不支持插值），
  // 引导 Worker 看清新价格再抢。
  "worker.jobDetail.grabRejected.priceChanged":
    "The price has changed. Please review the new price before grabbing.",
  // 本 Job 已判 No-show（#2659）：重新放出后原 Worker 再抢被拒。
  "worker.jobDetail.grabRejected.noShowOnThisJob":
    "You were marked a No-show on this job and can't grab it again.",
  // 绕过禁用按钮提交被拒、原因与事先评估相同（#3061，#3031 部分 1）：
  // 原受限提示上方的一行纯文本（不是 alert），原因由下面那条提示说明。
  // #3307：不以冒号结尾（冒号后没有内容是 #3154 的遗留问题），写成
  // 指向下方原因的完整句子。
  "worker.jobDetail.grabRejected.submitted":
    "Grab not accepted. See the reason below.",
  "worker.jobDetail.applyCredentials": "Apply for credentials",
  // 只缺 Equipment 时的说明卡（#2808，UAT4 X4）：这张单对 Worker 仍不可
  // 见（可抢列表不出现、Grab 404），说明卡只列缺的 Equipment 与补充
  // 入口，不带 Job 的标题、描述、价格、地址。
  "worker.jobDetail.equipmentMissing.title": "Equipment required",
  "worker.jobDetail.equipmentMissing.body":
    "This job needs the following equipment. Add it to your profile to see and grab the job:",
  "worker.jobDetail.equipmentMissing.link": "Add equipment",
  // Assignment 详情（#235 最小版：标题 + 状态 + 时间窗口）
  "worker.assignment.metaTitle": "Assignment · Worko",
  "worker.assignment.backToAssignments": "Back to my assignments",
  // 被发单方取消（#3027）：徽章文案（withdrawn 且 Job 已 cancelled、不是
  // 工人自己的退出路径）；Call-out 行的 {amount} 由调用方替换（t 不支持
  // 插值，写法同 checkIn.opensAt 的 {time}），金额是账本实付、与收入页
  // 同源，只 Grab 未签到被取消时不显示这一行。
  "worker.assignment.status.cancelledByRequester": "Cancelled by requester",
  // 免责退出（#3130）：徽章文案（withdrawn 且 Job 已 cancelled、
  // variations[].withdrawnAt 有值）；徽章下的 Call-out 行与被发单方取消
  // 共用下一行的 worker.assignment.cancelled.callOut。
  "worker.assignment.status.withdrewPenaltyFree":
    "Withdrawn without penalty · Job cancelled",
  "worker.assignment.cancelled.callOut":
    "Call-out Fee {amount} credited to your earnings",
  // 到场签到 / 完工凭证（#320）
  "worker.assignment.checkIn.title": "Check in",
  "worker.assignment.checkIn.photoLabel": "Photo before starting",
  "worker.assignment.checkIn.submit": "Check in",
  // 签到未开放时的提示（#1619，GLOSSARY「Check-in」）：{time} 由调用方
  // 替换（t 不支持插值，写法同 workerOpenPhase.opensInMinutes 的 {minutes}）。
  "worker.assignment.checkIn.opensAt": "Check-in opens at {time}",
  // 签到未开放时 Alert 的正文（#2425）：解释为什么现在不能拍照、签到。
  "worker.assignment.checkIn.notOpenReason":
    "Check-in opens 1 hour before the time window starts. You can take the start photo and check in then.",
  // 迟到提示（#2816 X10）：Time Window 开始后、No-show 截止前仍未签到。
  // {time} 是 No-show 截止时刻（noShowDeadline，服务端按 NZ 时间格式化），
  // 由调用方替换（t 不支持插值，写法同 checkIn.opensAt 的 {time}）。
  "worker.assignment.checkIn.lateHint":
    "You're late — check in before {time}",
  // 重新放出的单（#3063）：Job 判 No-show 后重新放出、新工人 Grab 到，
  // 并不迟到——提示只报签到截止时刻，不带 late；{time} 同 lateHint
  // 由调用方替换。
  "worker.assignment.checkIn.deadlineHint": "Check in before {time}",
  // No-show（#2550）：任务详情状态卡、时间线节点与截止后签到被拒的固定
  // 提示。{n} 由调用方用 RELIABILITY_CONFIG 的扣分替换（t 不支持插值），
  // 分数不写死在文案里。
  "worker.assignment.noShow.title": "Marked as No-show",
  // 误判申诉成立（#2769）：卡标题换「已撤销」口气；维持 / 未申诉仍用上面的 title。
  "worker.assignment.noShow.titleOverturned": "No-show overturned",
  "worker.assignment.noShow.markedAtLabel": "Marked at",
  "worker.assignment.noShow.deduction": "Reliability −{n}",
  "worker.assignment.noShow.timelineNode": "No-show",
  // 时间线「申诉成立」节点（#2729）：No-show 误判申诉成立后紧跟的 done
  // 节点，标签由 noShowTimelineItems 的调用方传入。
  "worker.assignment.noShow.timelineNode.appealUpheld": "Appeal upheld",
  "worker.assignment.noShow.checkInPastDeadline":
    "The Check-in deadline has passed.",
  // No-show 申诉（#2622）：状态卡上的申诉表单与「申诉处理中」。说明的
  // 文本规则与 Dispute 发起同一套（dispute-form 的
  // parseDisputeStatementText），错误码只给固定文案，不带提交值（说明
  // 含隐私内容）。来源列的「No-show 申诉」在 operator-disputes 字典。
  "worker.assignment.noShow.appeal.button": "Appeal (I was actually there)",
  "worker.assignment.noShow.appeal.statementLabel":
    "Explain why the No-show mark is wrong (required)",
  "worker.assignment.noShow.appeal.pending": "Appeal under review",
  // 申诉期限（#2671）：判定后 7 天内可申诉，过期后申诉表单换成这行说明。
  "worker.assignment.noShow.appeal.windowClosed":
    "The No-show appeal window has closed (appeals must be made within 7 days).",
  // 判定撤销（#2677 验收）：撤销说明替换红色的 Reliability −40 行（完整
  // 口径待产品确认，状态签与时间线暂不标注）。
  "worker.assignment.noShow.overturned":
    "No-show overturned, Reliability deduction refunded.",
  "worker.assignment.noShow.appeal.error.statement.required":
    "Please explain why this No-show mark is wrong.",
  "worker.assignment.noShow.appeal.error.statement.invalidCharacters":
    "The description contains characters that cannot be saved. Remove special characters and try again.",
  "worker.assignment.noShow.appeal.error.statement.tooLong":
    "The description must be 500 characters or fewer.",
  "worker.assignment.evidence.title": "Completion evidence",
  "worker.assignment.evidence.photoLabel": "Completion photos",
  // 完工最少张数的提交前提示（#2419）：{n} 由调用方按 Category 快照的
  // minPhotos 替换（t 不支持插值，写法同 checkIn.opensAt 的 {time}）。
  "worker.assignment.evidence.minPhotos":
    "This category requires at least {n} completion photos.",
  "worker.assignment.evidence.noteLabel": "Note",
  "worker.assignment.evidence.submit": "Submit evidence",
  // 现场拍照输入（#411）：「已拍 N 张」拆成前后两段，数字单独渲染
  //（t 不支持插值，写法同 warrantyDaysUnit）。后缀按单复数分两个 key
  //（字典值不许空白串，en 不能用空后缀占位）；zh-CN 两份相同。
  "worker.assignment.photo.take": "Take photo",
  "worker.assignment.photo.takeAnother": "Take another photo",
  "worker.assignment.photo.takenCountPrefix": "Photos taken: ",
  "worker.assignment.photo.takenCountSuffixSingular": " photo",
  "worker.assignment.photo.takenCountSuffix": " photos",
  // Hint when one selection exceeds the cap (#3311): {n} is the cap (= the
  // number of kept photos); the placeholder appears twice and every
  // occurrence is replaced (i18n/template).
  "worker.assignment.photo.truncated":
    "Up to {n} photos; kept the first {n}.",
  // 已提交内容的展示区
  "worker.assignment.beforePhoto.title": "Photo before starting",
  "worker.assignment.submittedEvidence.title": "Submitted evidence",
  // 最近一次打回（#1173）：Requester 打回后 Worker 详情页的原因卡片
  "worker.assignment.lastRejection.title": "Rejection reason",
  "worker.assignment.lastRejection.photoAlt": "Rejection photo",
  // 定位（#40）：只在采集成功时提交；拿不到时照常提交
  "worker.assignment.location.hint":
    "We'll try to capture your location when you submit. If it's unavailable, the submission still goes through.",
  "worker.assignment.location.locating": "Getting location…",
  // 提交前的 Location Mismatch 确认（#1903，ADR 0017 只提示不拦截）：
  // 距离超过 500 米才弹，确认后照常提交。{m} 是取整后的米数，代码
  // split/join 填；对比点可能是取货或送达地址，正文不写死「Job 地址」
  // 之外的地点。标记按译名表译「Location Mismatch」（terms.ts）。
  "worker.assignment.location.mismatch.title": "Location Mismatch",
  "worker.assignment.location.mismatch.body":
    "Your location is about {m} m from the Job address. Are you on site?",
  // {km} 由 formatExactDistance 填（≥1000 m 时换用这条，一位小数）
  "worker.assignment.location.mismatch.bodyKm":
    "Your location is about {km} km from the Job address. Are you on site?",
  // Delivery Assignment completion evidence off-site copy (#3324): names
  // the drop-off address; check-in still uses body / bodyKm above.
  "worker.assignment.location.mismatch.bodyDropoff":
    "Your location is about {m} m from the drop-off address. Are you on site?",
  "worker.assignment.location.mismatch.bodyDropoffKm":
    "Your location is about {km} km from the drop-off address. Are you on site?",
  "worker.assignment.location.mismatch.confirm": "Yes, I'm on site",
  "worker.assignment.location.mismatch.cancel": "Cancel",
  // 字段错误与 409：文案不带任何提交值（定位是隐私数据）
  "worker.assignment.error.location.invalid":
    "We couldn't read the location. Please submit again.",
  "worker.assignment.error.note.required": "Please describe the work done.",
  "worker.assignment.error.note.invalidCharacters":
    "The note contains characters that can't be saved.",
  "worker.assignment.error.note.tooLong": "The note must be 2000 characters or fewer.",
  "worker.assignment.error.photo.required": "Please choose at least one photo.",
  "worker.assignment.error.photo.invalid": "The photo field is invalid.",
  "worker.assignment.error.photo.notImage":
    "The file must be a JPG, PNG, WebP or HEIC image.",
  "worker.assignment.error.photo.tooMany": "At most 10 photos.",
  "worker.assignment.error.photo.tooLarge": "Each photo must be 10 MB or smaller.",
  // Core 拒绝照片证据（#404）：不拼提交值。tooFew 的文案带本类别最少
  // 张数（#2419）：{n} 由调用方按 Category 快照的 minPhotos 替换。
  "worker.assignment.error.photo.tooFew":
    "Not enough photos. This category requires at least {n} photos. Please retake them.",
  "worker.assignment.error.photo.capturedOutOfWindow":
    "The photos were taken outside the allowed time. Please retake them.",
  "worker.assignment.error.photo.capturedAtMissing":
    "The photos are missing their capture time. Please retake them.",
  "worker.assignment.error.conflict":
    "This assignment can no longer accept this. Please refresh the page.",
  "worker.assignment.error.intent": "Unknown form submission.",
  // Acceptance 之后显示质保到期日（#329）
  "worker.assignment.warrantyEndsAt": "Warranty ends",
  // 返修区块（#1569，#1486 拆 2/3）：已验收的 Assignment 列出这个单的
  // 全部 Warranty Claim（含已结束的），open 的那张给「接受返修」「拒绝」。
  // 标题与状态一律写完整的「Warranty Claim」，不单独写 Claim（GLOSSARY
  //「Dispute」把它列为要避免的词）。九种状态名是 Worker 视角，各一条：
  // 键的齐全由 app/worker/warranty-claim-status.ts 的 Record 保证。
  "worker.assignment.warranty.title": "Warranty Claim",
  "worker.assignment.warranty.descriptionLabel": "What needs fixing",
  "worker.assignment.warranty.statusLabel": "Status",
  "worker.assignment.warranty.raisedAtPrefix": "Requested on ",
  "worker.assignment.warranty.status.open": "Waiting for your response",
  "worker.assignment.warranty.status.accepted": "Repair in progress",
  "worker.assignment.warranty.status.repairSubmitted":
    "Repair submitted, waiting for the requester's review",
  "worker.assignment.warranty.status.closed": "Warranty Claim closed",
  "worker.assignment.warranty.status.refused": "Warranty Claim refused",
  "worker.assignment.warranty.status.timedOut": "Warranty Claim timed out",
  "worker.assignment.warranty.status.guaranteed":
    "Refunded under the Guarantee",
  "worker.assignment.warranty.status.recoveryEscalated":
    "Recovery of the refund escalated",
  "worker.assignment.warranty.status.reassigned":
    "Repair reassigned to another worker",
  "worker.assignment.warranty.accept": "Accept repair",
  "worker.assignment.warranty.refuse": "Refuse",
  // 提交返修（#1582）：原 Worker 返修中，做完后提交、等 Requester 确认。
  "worker.assignment.warranty.submitRepair": "Submit repair",
  // 回应 / 提交返修撞上状态变化的 409：这张 Claim 的状态已经变了（重复
  // 提交、页面过期）。专用文案显示在返修区块里，不用
  // worker.assignment.error.conflict。
  "worker.assignment.warranty.conflict":
    "This Warranty Claim has already been answered. Refresh the page to see its latest status.",
  "worker.assignment.warranty.submitConflict":
    "This Warranty Claim can't be submitted right now. Refresh the page to see its latest status.",
  // 返修表单（#2925）：accepted 的 Claim 上提交照片（必填）和说明
  //（选填）；photoAlt 与提交后的两个小标题共用 repair.* 前缀。
  "worker.assignment.warranty.repair.photoLabel": "Repair photos",
  "worker.assignment.warranty.repair.noteLabel": "Repair note",
  "worker.assignment.warranty.repair.noteHint":
    "Optional. A short description of what you fixed helps the requester review.",
  "worker.assignment.warranty.repair.photoAlt": "Repair photo",
  "worker.assignment.warranty.repair.photoTitle": "Submitted repair photos",
  "worker.assignment.warranty.repair.noteTitle": "Repair note",
  // 张数上限写 5（MAX_REPAIR_PHOTOS）：通用的 worker.assignment.error.photo
  // .tooMany 写的是 10 张（完工凭证的档），不能复用。
  "worker.assignment.warranty.repair.error.photo.required":
    "Please choose at least one repair photo.",
  "worker.assignment.warranty.repair.error.photo.invalid":
    "The photo field is invalid.",
  "worker.assignment.warranty.repair.error.photo.notImage":
    "The file must be a JPG, PNG, WebP or HEIC image.",
  "worker.assignment.warranty.repair.error.photo.tooMany": "At most 5 photos.",
  "worker.assignment.warranty.repair.error.photo.tooLarge":
    "Each photo must be 10 MB or smaller.",
  // 说明与打回理由同一套规则（≤500 字符，MAX_CLAIM_DESCRIPTION_LENGTH）。
  "worker.assignment.warranty.repair.error.note.invalidCharacters":
    "The note contains characters that cannot be saved.",
  "worker.assignment.warranty.repair.error.note.tooLong":
    "The note must be 500 characters or fewer.",
  // Assignment 详情的地址卡片（#577）：Acceptance 之前是完整地址
  "worker.assignment.address": "Address",
  // 送货类 Assignment（#690）：Check-in 就是取货（GLOSSARY「Check-in」），
  // 区块标题 / 按钮 / 照片标签换成取货；取货后的照片卡与取货时间、
  // Acceptance 之前的提货单号与送达地址。尺寸 / 重量 / kg 复用 #689 的
  // worker.jobDetail.cargoSize / cargoWeight / kgUnit，不另加键。
  "worker.assignment.pickUp.title": "Pick up",
  "worker.assignment.pickUp.submit": "Pick up",
  // 取货未开放时的提示（#1619）：{time} 由调用方替换，写法同 checkIn.opensAt。
  "worker.assignment.pickUp.opensAt": "Pick-up opens at {time}",
  // 取货未开放时 Alert 的正文（#2425）：写法同 checkIn.notOpenReason。
  "worker.assignment.pickUp.notOpenReason":
    "Pick-up opens 1 hour before the time window starts. You can take the pickup photo and pick up then.",
  "worker.assignment.pickUp.photoLabel": "Photo at pickup",
  "worker.assignment.pickupPhoto.title": "Photo at pickup",
  "worker.assignment.pickedUpAt": "Picked up",
  "worker.assignment.pickupReference": "Pickup reference",
  "worker.assignment.dropoffAddress": "Drop-off address",
  // 在地图中打开（#1522）：详细地址旁跳转 Google Maps 的链接。不带用途的
  // openInMaps 给非送货单（只有一个地址）和返修单页用；送货单的取货、
  // 送达各写明用途（EXE-008，#3833），读屏软件靠链接名称区分。
  "worker.assignment.openInMaps": "Open in Maps",
  "worker.assignment.openPickupInMaps": "Open pickup in Maps",
  "worker.assignment.openDropoffInMaps": "Open drop-off in Maps",
  // 提出 Variation（#399）：追加金额 + 说明，待 Requester 批准
  "worker.assignment.variation.title": "Propose a variation",
  "worker.assignment.variation.amountLabel": "Additional amount (NZD)",
  "worker.assignment.variation.noteLabel": "What's the extra work?",
  "worker.assignment.variation.submit": "Send for approval",
  "worker.assignment.variation.pending.title": "Variation awaiting approval",
  "worker.assignment.variation.pending.hint":
    "You can submit completion evidence once the requester responds.",
  "worker.assignment.variation.pending.amountLabel": "Additional amount",
  "worker.assignment.variation.pending.noteLabel": "Details",
  // 最后一条 Variation 被拒（含超时视为拒绝，#403 拆 2/2）：被拒提示、
  // 免责退出按钮与 Call-out Fee 预算（金额由 loader formatNzd 后拼接）。
  "worker.assignment.variation.rejected.title": "Variation rejected",
  "worker.assignment.variation.rejected.timeoutHint":
    "The requester didn't respond within 2 hours, so this variation is treated as rejected.",
  // 最后一条 Variation 到期未付款（#3763）：Requester 批准后未在期限内
  // 付款（expiredUnpaid，业务处理同拒绝，ADR 0018）；免责退出按钮由页面
  // 按 rejectedVariation 显隐（#3762 放开 Core 后才出现）。
  "worker.assignment.variation.expiredUnpaid.title": "Expired (unpaid)",
  "worker.assignment.variation.expiredUnpaid.hint":
    "The requester didn't pay in time. This extra work won't be paid — please don't continue.",
  // 最后一条 Variation 已批准（#1780）：卡片与被拒卡片同规则只在
  // checkedIn 显示，金额由 loader formatNzd 后拼接。
  "worker.assignment.variation.approved.title": "Variation approved",
  "worker.assignment.variation.approved.amountLabel": "Additional amount",
  // 实得金额卡（#3735 WRK-065）：已结算单的工人实得金额与构成，合计与
  // 分项金额由 loader formatNzd，分项标签复用 worker.earnings.list.
  // breakdown.*（按单列表同一套，两处口径对得上）。
  "worker.assignment.earned.title": "Amount to you",
  "worker.assignment.earned.total": "Total",
  "worker.assignment.variation.withdraw.submit": "Withdraw without penalty",
  "worker.assignment.variation.withdraw.callOutFee":
    "Call-out Fee for withdrawing:",
  "worker.assignment.variation.withdraw.noCallOutFee":
    "No Call-out Fee is paid for withdrawing.",
  // VAR-006（#3758）确认框：正文写明两条后果（不能再交完工凭证、Job
  // 取消；上门费说明复用上面两句）。confirm 文案故意不同于触发按钮
  // submit——e2e 按 role + name 定位，不能撞上两个同名按钮。
  "worker.assignment.variation.withdraw.confirmTitle":
    "Withdraw without penalty?",
  "worker.assignment.variation.withdraw.confirmBody":
    "After withdrawing you won't be able to submit completion evidence, and the job will be cancelled.",
  "worker.assignment.variation.withdraw.confirm": "Confirm withdrawal",
  "worker.assignment.variation.withdraw.cancel": "Cancel",
  "worker.assignment.variation.error.amount.invalidPrice":
    "Enter a valid amount.",
  "worker.assignment.variation.error.amount.priceNotPositive":
    "The amount must be more than zero.",
  "worker.assignment.variation.error.amount.priceTooHigh":
    "The amount is above the limit.",
  "worker.assignment.variation.error.amount.cumulativeCapExceeded":
    "This change is too big. Ask the Requester to post a new Job.",
  "worker.assignment.variation.error.note.required":
    "Please describe the extra work.",
  "worker.assignment.variation.error.note.invalidCharacters":
    "The note contains characters that can't be saved.",
  "worker.assignment.variation.error.note.tooLong":
    "The note must be 1000 characters or fewer.",
  // 拿不到英文译文时拒绝提交（#932，#809 决定 A）的说明字段提示。
  "worker.assignment.variation.error.note.englishUnavailable":
    "The English version could not be created right now. Please try again later.",
  // Worker 放弃这单（#631 Abandonment 6/9）：确认对话框按时间分档的
  // Reliability 扣减文案（afterStart 档要写明 Job 会过期）。
  "worker.assignment.abandon.submit": "Abandon this assignment",
  "worker.assignment.abandon.confirmTitle": "Abandon this assignment?",
  "worker.assignment.abandon.confirm": "Abandon this assignment",
  "worker.assignment.abandon.cancel": "Cancel",
  "worker.assignment.abandon.severity.light":
    "Abandoning now will take a light deduction from your Reliability score.",
  "worker.assignment.abandon.severity.heavy":
    "Abandoning now will take a heavy deduction from your Reliability score.",
  "worker.assignment.abandon.severityChanged":
    "The consequences of abandoning have changed since you opened this page. Please review and confirm again.",
  "worker.assignment.abandon.severity.afterStart":
    "Abandoning now will take the heaviest deduction from your Reliability score, and this job will expire.",
  // Worker 发起 Dispute（#1213）：首次被打回后对裁决有异议时提交说明
  // 与辅证照片（0–5 张），提交后单子转 disputed、表单消失。错误码只给
  // 固定文案，不带提交值（说明与照片都可能含隐私内容）。
  "worker.assignment.dispute.raise.title": "Raise a dispute",
  "worker.assignment.dispute.raise.statementLabel":
    "Describe what went wrong (required)",
  "worker.assignment.dispute.raise.photoLabel":
    "Add photos (optional, up to 5)",
  "worker.assignment.dispute.raise.submit": "Submit dispute",
  "worker.assignment.dispute.raise.error.statement.required":
    "Please describe what went wrong.",
  "worker.assignment.dispute.raise.error.statement.invalidCharacters":
    "The description contains characters that cannot be saved. Remove special characters and try again.",
  "worker.assignment.dispute.raise.error.statement.tooLong":
    "The description must be 500 characters or fewer.",
  "worker.assignment.dispute.raise.error.photo.tooMany":
    "You can add up to 5 photos.",
  "worker.assignment.dispute.raise.error.photo.tooLarge":
    "One of the photos is too large.",
  "worker.assignment.dispute.raise.error.photo.invalid":
    "The photos couldn't be read. Please choose image files again.",
  "worker.assignment.dispute.raise.error.photo.notImage":
    "The file must be a JPG, PNG, WebP or HEIC image.",
  // Worker 视角的 Dispute 裁决状态卡（#1214）：等待 / 返工 / 三种已确认
  // 结果。带金额的一条用前后缀键拼（t 不支持插值，写法同 requester 侧）；
  // 已确认的三条都注明裁决为终局（GLOSSARY「Dispute」）。
  "worker.assignment.dispute.status.title.awaiting":
    "Waiting for the Operator's decision",
  "worker.assignment.dispute.status.title.rework": "Rework ordered",
  "worker.assignment.dispute.status.title.resolved": "Decision confirmed",
  "worker.assignment.dispute.status.resolved.payWorker":
    "The full amount goes to you.",
  "worker.assignment.dispute.status.resolved.refundRequester":
    "The full amount goes back to the requester.",
  "worker.assignment.dispute.status.resolved.splitPrefix":
    "The amount was split (you get ",
  "worker.assignment.dispute.status.resolved.splitSuffix": ").",
  "worker.assignment.dispute.status.final": "This decision is final.",
  // 卡里的 Dispute 说明小标题（#1330）：Worker 自己发起 Dispute 时写的
  // 说明，按阅读者语言显示译文（「机器翻译」「查看原文」用 common）。
  "worker.assignment.dispute.status.statementTitle": "Your dispute statement",
  // 我的工单列表（#300）：进行中 / 已完成两个分段
  "worker.assignments.metaTitle": "My assignments · Worko",
  "worker.assignments.title": "My assignments",
  "worker.assignments.inProgress": "In progress",
  "worker.assignments.completed": "Completed",
  "worker.assignments.empty.inProgress": "No assignments in progress yet",
  "worker.assignments.empty.completed": "No completed assignments yet",
  // 我的工单：放弃成功后（?abandoned=1）的成功提示（#631 6/9）
  "worker.assignments.abandoned": "Assignment abandoned.",
  // 我的工单：未结 Recovery 余额提示（#334，金额由 Money 渲染）
  "worker.assignments.recovery.title": "Outstanding Recovery balance",
  "worker.assignments.recovery.body":
    "This amount will be recovered from your future payouts:",
  // 我的工单列表：「质保待处理」徽章（#1570）——这一单有等 Worker 回应的
  // Warranty Claim（只认 open 状态，与详情页返修区块的状态文案不同义）
  "worker.assignments.warrantyPending": "Warranty Claim pending",
  // 我的工单列表：No-show 徽章（#2551）——被判 No-show 的单不再显示成
  // Withdrawn；GLOSSARY「No-show」中文也保留英文，不写「缺席 / 未到场」
  "worker.assignments.noShow": "No-show",
  // No-show 误判申诉成立的徽章：任务详情标题旁（#2729）与「我的工单」
  // 列表卡片（#2730）——撤销后的文案，色调与图标仍沿用 withdrawn。不复用
  // operator-dispute-evidence 的同义文案（那边带扣分说明，语境不同）。
  "worker.assignments.noShowOverturned": "No-show overturned (appeal upheld)",
  // Worker 设置页（#384）：类目 / 设备 / Service Area（常驻 suburb + 半径）
  "worker.me.metaTitle": "My settings · Worko",
  "worker.me.title": "My settings",
  "worker.me.description":
    "Your categories, equipment and service area decide which jobs you can see.",
  "worker.me.section.serviceArea": "Service area",
  "worker.me.section.categories": "Categories",
  "worker.me.section.equipment": "Equipment",
  "worker.me.field.homeSuburb": "Home suburb",
  "worker.me.field.homeCity": "City",
  // 城区选择（#2460）：水合后城市换下拉、城区换可过滤 combobox 的新文案
  "worker.me.field.homeCityPlaceholder": "Choose a city",
  "worker.me.field.homeSuburbFilterHelp":
    "Choose a city first, then type to filter suburbs",
  "worker.me.field.homeSuburbNoMatch": "No matching suburb",
  "worker.me.field.homeSuburbOptions": "Suburb options",
  "worker.me.field.radiusKm": "Service radius (km)",
  "worker.me.field.radiusKmHelp":
    "You'll see jobs whose suburb is within this distance of your home suburb.",
  "worker.me.save": "Save",
  "worker.me.saving": "Saving…",
  "worker.me.saved": "Saved.",
  // 错误码 → 文案：不带任何提交值（常驻 suburb 是位置隐私数据）
  "worker.me.error.required": "Please fill in this field.",
  "worker.me.error.invalidCharacters":
    "This field contains characters that can't be saved.",
  "worker.me.error.tooLong": "This must be 100 characters or fewer.",
  "worker.me.error.invalid": "This value is invalid.",
  "worker.me.error.outOfRange":
    "The radius must be a whole number from 1 to 200.",
  "worker.me.error.notFound": "We couldn't find this suburb and city combination.",
  // 短信推送卡片（#651、#1178）：免打扰时段与每日上限，全部留空 = 不限；
  // 打回通知同样遵守免打扰与上限为 0 不发（不计入每日次数）
  "worker.me.sms.section": "Text alerts",
  "worker.me.sms.description":
    "We'll text you when a new job matches you. Set quiet hours (24-hour HH:MM, e.g. 22:00) and a daily cap; leave everything empty for no limits. Rework notices are texted too, except during quiet hours or when your daily cap is 0.",
  "worker.me.sms.field.quietStart": "Quiet hours start",
  "worker.me.sms.field.quietEnd": "Quiet hours end",
  "worker.me.sms.field.dailySmsLimit": "Daily text limit",
  "worker.me.sms.save": "Save",
  "worker.me.sms.saved": "Alert settings saved.",
  // 短信偏好表单的错误码（#651）：invalid / invalidTime / limitOutOfRange /
  // pairRequired 来自表单解析，profileRequired 来自 action（先填资料）
  "worker.me.error.invalidTime": "Enter a time in 24-hour HH:MM format (00:00–23:59).",
  "worker.me.error.limitOutOfRange":
    "The daily limit must be a whole number from 0 to 50.",
  "worker.me.error.pairRequired":
    "Set both the quiet hours start and end, or leave both empty.",
  "worker.me.error.profileRequired":
    "Fill in your service area, categories and equipment above before setting text alerts.",
  // 收款银行账户卡片（#1306，ADR 0015）：Payout 打到的新西兰银行账户，
  // 保存后页面只回显掩码。示例账号用全 0，页面上不会出现真实数字段。
  // 错误码来自 app/worker/bank-account.ts 的两个校验，由 action 按字段回。
  "worker.me.bank.section": "Bank account for payouts",
  "worker.me.bank.description":
    "Your Payout is transferred to this New Zealand bank account. Enter the account number as BB-bbbb-AAAAAAA-SSS, for example 00-0000-0000000-000. After you save, only part of the number is shown.",
  "worker.me.bank.field.accountName": "Account name",
  "worker.me.bank.field.accountNumber": "Bank account number",
  "worker.me.bank.current": "Currently saved",
  "worker.me.bank.none": "No bank account yet.",
  "worker.me.bank.save": "Save",
  "worker.me.bank.saved": "Bank account saved.",
  "worker.me.error.invalidBankAccount":
    "Enter the bank account number as BB-bbbb-AAAAAAA-SSS, for example 00-0000-0000000-000 (digits only).",
  "worker.me.error.invalidAccountName": "Enter the account name (1–50 characters).",
  // #1606（#1511 拆 3/3）：位数对了、但银行代码或支行号不在登记范围内。
  // 文案是固定文字，不回显 Worker 填的账号（ADR 0015）。
  "worker.me.error.unknownBankBranch":
    "This bank / branch number doesn't exist. Please check it.",
  // Tier 卡片（#489）：四档名称沿用 #481 的约定；数字由组件拼
  //（t 不支持插值，写法同 warranty 的「文案 + 数值」）。
  "worker.me.tier.section": "Tier",
  "worker.me.tier.current": "Current tier",
  "worker.me.tier.newcomer": "Newcomer",
  "worker.me.tier.skilled": "Skilled",
  "worker.me.tier.senior": "Senior",
  "worker.me.tier.certified": "Certified",
  "worker.me.tier.completedJobs": "Completed jobs",
  "worker.me.tier.averageRating": "Average rating",
  "worker.me.tier.noRating": "No ratings yet",
  "worker.me.tier.ratingCount": "Number of ratings",
  "worker.me.tier.maxConcurrent": "Concurrent job limit",
  "worker.me.tier.next": "Next tier",
  "worker.me.tier.jobsShortBefore": "You still need to complete",
  "worker.me.tier.jobsShortAfter": "more jobs",
  "worker.me.tier.minAverageRating": "Your average rating needs to reach",
  "worker.me.tier.requiresCredential": "A platform-verified Credential is required",
  "worker.me.tier.reachedTop": "You've reached the highest tier.",
  // Reliability 卡片（#635）：分数、抢单阈值与逐条扣分记录；带日期的句子
  // 按 Before 拆键（t 不支持插值，写法同 tier 的 jobsShort）。
  "worker.me.reliability.section": "Reliability",
  "worker.me.reliability.score": "Reliability score",
  "worker.me.reliability.minScoreToGrab": "Minimum score to grab",
  "worker.me.reliability.factors": "Deductions",
  "worker.me.reliability.empty": "No deductions yet.",
  "worker.me.reliability.light": "Light abandonment",
  "worker.me.reliability.heavy": "Heavy abandonment",
  "worker.me.reliability.afterStart": "Abandonment after the start",
  "worker.me.reliability.disputeLoss": "Dispute lost",
  // Recovery 扣分（#1048）：拒绝返修 / 返修超时，原因照 warranty 的 cause。
  "worker.me.reliability.recoveryRefused": "Warranty repair refused",
  "worker.me.reliability.recoveryTimedOut": "Warranty repair timed out",
  // No-show（#2548）：中文正文也直接用 No-show（GLOSSARY），分数不写进文案。
  "worker.me.reliability.noShow": "No-show",
  // Overturned no-show row (#3311): the deduction is refunded in full; {n}
  // is the refunded amount (fillTemplate; same wording as
  // operator.workers.detail.reliability.overturned).
  "worker.me.reliability.overturned": "Overturned, {n} points refunded",
  "worker.me.reliability.suspendedBefore": "You can't grab new jobs until",
  "worker.me.reliability.low":
    "Your Reliability score is too low to grab jobs.",
  // 「我的 Credential」链接与提醒标记（#761）：标记在有记录处于提醒期或
  //（未续期的）过期时出现。
  "worker.me.credentialsLink": "My credentials",
  "worker.me.credentialsAttention": "Needs attention",
  // 收入页（#686 拆 1/3）：汇总五个数与本人的 Payout 记录。Recovery
  // 措辞参照 worker.assignments.recovery.*；转账中与行状态的说法照运营
  // 侧 operator.payouts.lineStatus.*（#1705），卡片名不与已有卡重名。
  "worker.earnings.metaTitle": "Earnings · Worko",
  "worker.earnings.title": "Earnings",
  "worker.earnings.locked": "Locked in assignments",
  "worker.earnings.payable": "Ready for payout",
  "worker.earnings.inTransfer": "In transfer",
  "worker.earnings.recoveryOutstanding": "Outstanding Recovery",
  "worker.earnings.paidTotal": "Total paid out",
  "worker.earnings.recovery.title": "Outstanding Recovery balance",
  "worker.earnings.recovery.next": "Your next payout will deduct:",
  "worker.earnings.payouts.title": "Payout history",
  "worker.earnings.payouts.column.date": "Date",
  "worker.earnings.payouts.column.amount": "Amount paid",
  "worker.earnings.payouts.column.recovered": "Recovered",
  "worker.earnings.payouts.column.status": "Status",
  "worker.earnings.payouts.status.pending": "Pending transfer",
  "worker.earnings.payouts.status.paid": "Transferred",
  "worker.earnings.payouts.empty": "No payouts yet.",
  "worker.earnings.payouts.emptyDescription":
    "Each payout will appear here with its date and amount paid.",
  // 按单列表（#1706）：每个 Assignment 一行的资金状态。徽章 label 从
  // fundStatus.* 取（ADR 0004：没有 Retention 状态）。
  "worker.earnings.list.title": "Funds by assignment",
  "worker.earnings.list.column.job": "Job",
  "worker.earnings.list.column.amount": "Amount to you",
  "worker.earnings.list.column.status": "Status",
  "worker.earnings.list.empty": "No assignments yet.",
  "worker.earnings.list.emptyDescription":
    "Each assignment will appear here with its funds status.",
  // 行内分项（#2811、#3446）：非 0 的分项逐行列在该行金额下方，之和等于
  // 行金额；返修费与 Dispute 裁决从「其他调整」里拆出来单独成项。
  "worker.earnings.list.breakdown.jobPrice": "Job price",
  "worker.earnings.list.breakdown.variation": "Variation",
  "worker.earnings.list.breakdown.callOutFee": "Call-out Fee",
  "worker.earnings.list.breakdown.repairFee": "Repair fee",
  "worker.earnings.list.breakdown.dispute": "Dispute ruling",
  "worker.earnings.list.breakdown.other": "Other adjustments",
  // 行金额是这一单进账的金额（#2811）：分项之和等于行金额；Recovery 扣回
  // 在打款批次里扣，不在按单列表里。#3446 起说明里写明返修费与 Dispute
  // 裁决的含义。
  "worker.earnings.list.note":
    "The amount on each row is what you will receive for that assignment; the items under it add up to it. Repair fee is what the platform Guarantee pays a reassigned worker for a warranty repair. Dispute ruling is what an operator awarded you when settling a dispute. Recovery deductions (taken in the payout batch) and Additional Bonuses are not listed per assignment and are counted only in the totals above.",
  "worker.earnings.fundStatus.locked": "Locked",
  "worker.earnings.fundStatus.payable": "Ready for payout",
  "worker.earnings.fundStatus.inTransfer": "In transfer",
  "worker.earnings.fundStatus.paid": "Paid out",
} as const;
