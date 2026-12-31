// English dictionary, page-shared keys under `common.*`.
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  // Language switcher
  "common.switcher.lang": "Language",
  // 只用于 noscript 退路（#2440）
  "common.switcher.submit": "Switch",
  // 选项显示语言自身的名称，不随界面语言翻译（#2440）
  "common.switcher.option.en": "English",
  "common.switcher.option.zh-CN": "中文",
  "common.lang.en": "English",
  "common.lang.zh-CN": "简体中文",
  // Punctuation（标点也走字典，避免英文界面出现全角符号）
  "common.punct.colon": ": ",
  "common.punct.openParen": " (",
  "common.punct.closeParen": ")",
  // Dev users
  "common.user.requester-1": "Requester 1",
  "common.user.worker-1": "Worker 1",
  "common.user.worker-2": "Worker 2",
  "common.user.operator-1": "Operator 1",
  "common.user.unknown": "Unknown user",
  // Roles
  "common.role.requester": "Requester",
  "common.role.worker": "Worker",
  "common.role.operator": "Operator",
  // Shared UI
  "common.ui.loading": "Loading",
  // Domain terms（译名表见 #39 sandcastle:decided）
  "common.term.job": "Job",
  "common.term.grab": "Grab",
  "common.term.assignment": "Assignment",
  "common.term.checkIn": "Check-in",
  "common.term.beforePhoto": "Before Photo",
  "common.term.completionEvidence": "Completion Evidence",
  "common.term.acceptance": "Acceptance",
  "common.term.accept": "Accept",
  "common.term.jobPrice": "Job price",
  "common.term.serviceFee": "Service Fee",
  "common.term.paymentFee": "Payment Fee",
  "common.term.payout": "Payout",
  "common.term.timeWindow": "Time Window",
  // Job statuses
  "common.status.open": "Open",
  "common.status.grabbed": "Grabbed",
  "common.status.checkedIn": "Checked in",
  // 送货类的 Check-in 文案（Worker 详情页时间线 / 徽章用，#1060）：
  // 非送货类仍用 checkedIn。
  "common.status.pickedUp": "Picked up",
  "common.status.evidenceSubmitted": "Evidence submitted",
  "common.status.accepted": "Accepted",
  "common.status.paidOut": "Paid out",
  "common.status.cancelled": "Cancelled",
  "common.status.expired": "Expired",
  // Assignment 被打回：与时间线节点 rejectedByRequester 同词（#1259）；
  // 「Rejected」只用于 Variation 被拒、Credential 被驳回。
  "common.status.rejected": "Sent back",
  // Timeline 的额外节点（#1174）：打回与第二次打回直接转 Dispute。
  "common.status.rejectedByRequester": "Sent back",
  "common.status.handedToOperator": "Referred to Operator for a decision",
  "common.status.disputed": "In dispute",
  // Dispute 结案徽章（#2163，#956 拆）：资金裁决确认结案后的共用徽章状态，
  // 文案与 operator.disputeEvidence.ruling.status.resolved 一致。
  "common.status.disputeResolved": "Resolved",
  "common.status.reworkPending": "Rework pending",
  "common.status.withdrawn": "Withdrawn",
  "common.status.pendingPayment": "Awaiting payment",
  "common.status.paymentFailed": "Payment failed",
  // Price
  "common.price.total": "Total due",
  // Dev UI showcase page (/dev/ui)
  "common.devUi.title": "UI components",
  "common.devUi.section.buttons": "Buttons",
  "common.devUi.section.cards": "Cards",
  "common.devUi.section.icons": "Icons",
  "common.devUi.section.form": "Form",
  "common.devUi.section.status": "Status",
  "common.devUi.section.money": "Money",
  "common.devUi.sample.save": "Save",
  "common.devUi.sample.cancel": "Cancel",
  "common.devUi.sample.skip": "Skip",
  "common.devUi.sample.delete": "Delete",
  "common.devUi.card.note":
    "One card per topic: white background, 1px border, 12px radius.",
  "common.devUi.field.jobTitle": "Job title",
  "common.devUi.field.jobTitle.help": "Workers see this line first.",
  "common.devUi.field.suburb": "Suburb",
  "common.devUi.field.suburb.error": "Choose a suburb from the list.",
  "common.devUi.field.phone": "Contact phone",
  "common.devUi.field.details": "Job details",
  "common.devUi.field.category": "Category",
  // UI 基础第四片（#56）：Layout / Timeline / DataTable / Dialog 示例
  "common.ui.cancel": "Cancel",
  "common.ui.close": "Close",
  // UI 基础第五片（#57）：应用外壳的图标按钮 / 折叠与用户菜单文案
  "common.ui.collapseSidebar": "Collapse sidebar",
  "common.ui.expandSidebar": "Expand sidebar",
  "common.ui.notifications": "Notifications",
  "common.ui.language": "Language",
  "common.ui.userMenu": "Account menu",
  "common.ui.signOut": "Sign out",
  // 内容翻译（#806，#28 拆）：TranslatedText 的标记与展开原文入口。
  "common.translation.machineTranslated": "Machine translated",
  "common.translation.showOriginal": "Show original",
  // #809 拆 3/3：带英文版本的 Variation（说明原文不是英文）以英文为
  // 准的标注，与收起原文的外层展开区标题。
  "common.translation.englishBinding": "The English version is binding.",
  "common.translation.original": "Original",
  "common.devUi.section.layout": "Layout",
  "common.devUi.section.timeline": "Timeline",
  "common.devUi.section.table": "Data table",
  "common.devUi.section.dialog": "Dialog",
  "common.devUi.pageHeader.title": "My jobs",
  "common.devUi.pageHeader.description":
    "Everything you have posted, newest first.",
  "common.devUi.pageHeader.action": "Post a job",
  "common.devUi.empty.title": "No jobs yet",
  "common.devUi.empty.description":
    "Post your first job and workers can grab it.",
  "common.devUi.empty.action": "Post a job",
  "common.devUi.alert.info.title": "First come, first served",
  "common.devUi.alert.info.body": "A job goes to the worker who grabs it first.",
  "common.devUi.alert.success.title": "Payout sent",
  "common.devUi.alert.success.body":
    "The Job price has been paid out to the worker.",
  "common.devUi.alert.warning.title": "Evidence due soon",
  "common.devUi.alert.warning.body":
    "Submit the completion evidence before the time window ends.",
  "common.devUi.alert.destructive.title": "Payout failed",
  "common.devUi.alert.destructive.body":
    "The payout could not be sent. Check the worker's bank account details.",
  "common.devUi.timeline.time.grabbed": "Today 08:12",
  "common.devUi.timeline.time.checkedIn": "Today 09:00",
  "common.devUi.table.amount": "Amount",
  "common.devUi.table.empty": "No jobs to show yet.",
  "common.devUi.table.sample.job1": "Garden tidy-up",
  "common.devUi.table.sample.job2": "Fence painting",
  "common.devUi.dialog.normal.trigger": "Discard draft",
  "common.devUi.dialog.normal.title": "Discard this draft?",
  "common.devUi.dialog.normal.body": "Your changes will be lost.",
  "common.devUi.dialog.normal.confirm": "Discard",
  "common.devUi.dialog.money.trigger": "Cancel this job",
  "common.devUi.dialog.money.title": "Cancel this job?",
  "common.devUi.dialog.money.body":
    "The Job price will be refunded in full to:",
  "common.devUi.dialog.money.confirm": "Yes, refund in full",
  // UI 基础第五片（#57）：三套应用外壳的导航与 Shells 区示例
  "common.devUi.section.shells": "App shells",
  "common.nav.worker.jobs": "Jobs",
  "common.nav.worker.assignments": "Assignments",
  "common.nav.worker.earnings": "Earnings",
  "common.nav.worker.me": "Me",
  "common.nav.requester.myJobs": "My jobs",
  "common.nav.requester.postJob": "Post a job",
  "common.nav.requester.favorites": "Favorites & blocks",
  "common.nav.requester.billing": "Billing",
  "common.nav.requesterMobile.jobs": "Jobs",
  "common.nav.requesterMobile.post": "Post",
  "common.nav.requesterMobile.favorites": "Favorites & blocks",
  "common.nav.requesterMobile.me": "Me",
  "common.nav.operator.overview": "Overview",
  "common.nav.operator.jobs": "Jobs",
  "common.nav.operator.assignments": "Assignment",
  "common.nav.operator.disputes": "Dispute",
  "common.nav.operator.credentials": "Credential review",
  "common.nav.operator.payouts": "Payouts & reconciliation",
  "common.nav.operator.recoveries": "Recovery",
  "common.nav.operator.reconciliation": "Reconciliation",
  "common.nav.operator.config": "Settings",
  "common.nav.operator.users": "Users",
  "common.operator.permission.general": "General",
  "common.operator.permission.finance": "Finance",
  "common.devUi.shells.workerTitle": "Jobs",
  "common.devUi.shells.sampleContent":
    "Sample screen content — the shell provides the top bar, content area and navigation.",
  "common.devUi.shells.operatorName": "Ana O.",
  "common.devUi.shells.narrowCaption":
    "Phone 390 — top navigation hides and the bottom tab bar takes over.",
  "common.devUi.shells.workerNavLabel": "Worker main navigation",
  "common.devUi.shells.requesterNavLabel": "Requester main navigation",
  "common.devUi.shells.requesterMobileNavLabel": "Requester mobile navigation",
  "common.devUi.shells.operatorNavLabel": "Operator main navigation",
  "common.watermark.noLocation": "Location not provided",
  // Distance bands kept after the location purge (#3325 item 7, 2/4):
  // exact coordinates are deleted after the retention period but the
  // coarse band survives; keys mirror DistanceBand in core ports, and
  // "unavailable" shares the plain purged wording (no band to show).
  "common.location.band.within500m":
    "Within 500 m (location purged per retention policy)",
  "common.location.band.500mTo2km":
    "500 m–2 km (location purged per retention policy)",
  "common.location.band.beyond2km":
    "Over 2 km (location purged per retention policy)",
  "common.location.purged": "Location purged per retention policy",
  // Network interruption on form submit (#3082, R6 IDV-012): shown by the
  // Worker identity / credentials pages when the request fails to send;
  // shared key — the two pages use identical wording.
  "common.error.network":
    "Network connection lost. Please check your connection and try again.",
  // Equipment display names (#383): shared by the Requester publish form and
  // the future Worker profile page; ids come from EQUIPMENT_IDS in core.
  "common.equipment.label": "Required equipment",
  "common.equipment.car": "Car",
  "common.equipment.ute": "Ute",
  "common.equipment.van": "Van",
  "common.equipment.trailer": "Trailer",
  // Public home page (#572): title, intro, and the link to /login.
  "common.home.metaTitle": "Worko",
  "common.home.title": "Welcome to Worko",
  "common.home.description":
    "Worko connects Requesters with skilled Workers in New Zealand.",
  "common.home.login": "Log in",
  // Logged in but users.role is outside the whitelist (AUTH-039): shown by
  // / and /login instead of the intro / login form, with the sign-out form
  // as the way out.
  "common.home.invalidRole.title": "Account issue",
  "common.home.invalidRole.body":
    "There is a problem with your account status. Please contact support, or sign out.",
  // Pager (#3085): shared pagination bar for STR-015/017; the three
  // placeholders in summary are filled in by Pager via fillTemplate.
  "common.pager.prev": "Previous",
  "common.pager.next": "Next",
  "common.pager.label": "Pagination",
  "common.pager.summary": "Page {page} of {pages} · {total} total",
} as const;
