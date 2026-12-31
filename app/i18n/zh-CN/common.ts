// 简体中文字典，与 en/common.ts 的键集合一致（Record<keyof typeof enCommon, string> 强制齐全）。
// 译名按 #39 上 sandcastle:decided 评论的统一译名表；en 全量键在 index.ts 合并处校验。
import enCommon from "../en/common";

const zhCN: Record<keyof typeof enCommon, string> = {
  // 语言切换器
  "common.switcher.lang": "语言",
  // 只用于 noscript 退路（#2440）
  "common.switcher.submit": "切换",
  // 选项显示语言自身的名称，不随界面语言翻译（#2440）；值与 en 相同
  "common.switcher.option.en": "English",
  "common.switcher.option.zh-CN": "中文",
  "common.lang.en": "English",
  "common.lang.zh-CN": "简体中文",
  // Punctuation（标点也走字典，避免英文界面出现全角符号）
  "common.punct.colon": "：",
  "common.punct.openParen": "（",
  "common.punct.closeParen": "）",
  // 预置用户
  "common.user.requester-1": "发单方 1",
  "common.user.worker-1": "工人 1",
  "common.user.worker-2": "工人 2",
  "common.user.operator-1": "运营 1",
  "common.user.unknown": "未知用户",
  // 角色
  "common.role.requester": "发单方",
  "common.role.worker": "工人",
  "common.role.operator": "运营",
  // 界面共用
  "common.ui.loading": "加载中",
  // 领域术语
  "common.term.job": "工单",
  "common.term.grab": "抢单",
  "common.term.assignment": "我抢到的工单",
  "common.term.checkIn": "到场签到",
  "common.term.beforePhoto": "开工前照片",
  "common.term.completionEvidence": "完工凭证",
  "common.term.acceptance": "验收",
  "common.term.accept": "确认验收",
  "common.term.jobPrice": "工单价格",
  "common.term.serviceFee": "平台服务费",
  "common.term.paymentFee": "支付手续费",
  "common.term.payout": "打款",
  "common.term.timeWindow": "时间窗口",
  // 工单状态
  "common.status.open": "可抢",
  "common.status.grabbed": "已抢单",
  "common.status.checkedIn": "已签到",
  // 送货类的 Check-in 文案（Worker 详情页时间线 / 徽章用，#1060）：
  // 非送货类仍用 checkedIn。
  "common.status.pickedUp": "已取货",
  "common.status.evidenceSubmitted": "已提交完工凭证",
  "common.status.accepted": "已验收",
  "common.status.paidOut": "已打款",
  "common.status.cancelled": "已取消",
  "common.status.expired": "已过期",
  // Assignment 被打回：与时间线节点 rejectedByRequester 同词（#1259）；
  // 「已拒绝」只用于 Variation 被拒，免得两者混淆。
  "common.status.rejected": "被打回",
  // Timeline 的额外节点（#1174）：打回与第二次打回直接转 Dispute
  //（「争议」一律写 Dispute，#1115 译名表）。
  "common.status.rejectedByRequester": "被打回",
  "common.status.handedToOperator": "已转交运营裁决",
  "common.status.disputed": "Dispute 中",
  // Dispute 结案徽章（#2163，#956 拆）：资金裁决确认结案后的共用徽章状态
  //（「争议」一律写 Dispute，「结案」与 operator.disputeEvidence 的裁决
  // 状态一致）。
  "common.status.disputeResolved": "已结案",
  "common.status.reworkPending": "返工待提交",
  "common.status.withdrawn": "已退出",
  "common.status.pendingPayment": "待付款",
  "common.status.paymentFailed": "支付失败",
  // 价格
  "common.price.total": "合计应付",
  // UI 组件展示页（/dev/ui）
  "common.devUi.title": "UI 组件",
  "common.devUi.section.buttons": "按钮",
  "common.devUi.section.cards": "卡片",
  "common.devUi.section.icons": "图标",
  "common.devUi.section.form": "表单",
  "common.devUi.section.status": "状态",
  "common.devUi.section.money": "金额",
  "common.devUi.sample.save": "保存",
  "common.devUi.sample.cancel": "取消",
  "common.devUi.sample.skip": "跳过",
  "common.devUi.sample.delete": "删除",
  "common.devUi.card.note": "一张卡片一个主题：白底、1px 描边、12px 圆角。",
  "common.devUi.field.jobTitle": "工单标题",
  "common.devUi.field.jobTitle.help": "工人最先看到这一行。",
  "common.devUi.field.suburb": "所在城区",
  "common.devUi.field.suburb.error": "请从列表选择所在城区。",
  "common.devUi.field.phone": "联系电话",
  "common.devUi.field.details": "工单详情",
  "common.devUi.field.category": "类别",
  // UI 基础第四片（#56）：Layout / Timeline / DataTable / Dialog 示例
  "common.ui.cancel": "取消",
  "common.ui.close": "关闭",
  // UI 基础第五片（#57）：应用外壳的图标按钮 / 折叠与用户菜单文案
  "common.ui.collapseSidebar": "收起侧栏",
  "common.ui.expandSidebar": "展开侧栏",
  "common.ui.notifications": "通知",
  "common.ui.language": "语言",
  "common.ui.userMenu": "账户菜单",
  "common.ui.signOut": "退出登录",
  // 内容翻译（#806，#28 拆）：TranslatedText 的标记与展开原文入口。
  "common.translation.machineTranslated": "机器翻译",
  "common.translation.showOriginal": "查看原文",
  // #809 拆 3/3：带英文版本的 Variation（说明原文不是英文）以英文为
  // 准的标注，与收起原文的外层展开区标题。
  "common.translation.englishBinding": "以英文版本为准",
  "common.translation.original": "原文",
  "common.devUi.section.layout": "布局",
  "common.devUi.section.timeline": "时间线",
  "common.devUi.section.table": "数据表",
  "common.devUi.section.dialog": "对话框",
  "common.devUi.pageHeader.title": "我的工单",
  "common.devUi.pageHeader.description": "你发布的全部工单，按时间倒序。",
  "common.devUi.pageHeader.action": "发布工单",
  "common.devUi.empty.title": "还没有工单",
  "common.devUi.empty.description": "发布第一张工单，工人就能抢单。",
  "common.devUi.empty.action": "发布工单",
  "common.devUi.alert.info.title": "先到先得",
  "common.devUi.alert.info.body": "工单由最先抢单的工人获得。",
  "common.devUi.alert.success.title": "已打款",
  "common.devUi.alert.success.body": "工单价格已打款给工人。",
  "common.devUi.alert.warning.title": "完工凭证即将到期",
  "common.devUi.alert.warning.body": "请在时间窗口结束前提交完工凭证。",
  "common.devUi.alert.destructive.title": "打款失败",
  "common.devUi.alert.destructive.body": "打款没有成功，请检查工人的银行账户信息。",
  "common.devUi.timeline.time.grabbed": "今天 08:12",
  "common.devUi.timeline.time.checkedIn": "今天 09:00",
  "common.devUi.table.amount": "金额",
  "common.devUi.table.empty": "还没有可展示的工单。",
  "common.devUi.table.sample.job1": "花园整理",
  "common.devUi.table.sample.job2": "围栏刷漆",
  "common.devUi.dialog.normal.trigger": "放弃草稿",
  "common.devUi.dialog.normal.title": "放弃这份草稿？",
  "common.devUi.dialog.normal.body": "已做的修改将会丢失。",
  "common.devUi.dialog.normal.confirm": "放弃",
  "common.devUi.dialog.money.trigger": "取消这张工单",
  "common.devUi.dialog.money.title": "取消这张工单？",
  "common.devUi.dialog.money.body": "工单价格将全额退还给：",
  "common.devUi.dialog.money.confirm": "确认，全额退款",
  // UI 基础第五片（#57）：三套应用外壳的导航与 Shells 区示例
  "common.devUi.section.shells": "应用外壳",
  "common.nav.worker.jobs": "抢单",
  "common.nav.worker.assignments": "我的工单",
  "common.nav.worker.earnings": "收入",
  "common.nav.worker.me": "我的",
  "common.nav.requester.myJobs": "我的工单",
  "common.nav.requester.postJob": "发布工单",
  "common.nav.requester.favorites": "收藏与拉黑",
  "common.nav.requester.billing": "账单",
  "common.nav.requesterMobile.jobs": "工单",
  "common.nav.requesterMobile.post": "发布",
  "common.nav.requesterMobile.favorites": "收藏与拉黑",
  "common.nav.requesterMobile.me": "我的",
  "common.nav.operator.overview": "概览",
  "common.nav.operator.jobs": "工单",
  "common.nav.operator.assignments": "履约",
  "common.nav.operator.disputes": "Dispute",
  "common.nav.operator.credentials": "Credential 审核",
  "common.nav.operator.payouts": "打款与对账",
  "common.nav.operator.recoveries": "Recovery 处理",
  "common.nav.operator.reconciliation": "对账",
  "common.nav.operator.config": "配置",
  "common.nav.operator.users": "用户",
  "common.operator.permission.general": "普通",
  "common.operator.permission.finance": "财务",
  "common.devUi.shells.workerTitle": "抢单",
  "common.devUi.shells.sampleContent":
    "示例页面内容——外壳负责顶栏、内容区和导航。",
  "common.devUi.shells.operatorName": "安娜",
  "common.devUi.shells.narrowCaption":
    "手机 390——顶栏导航隐藏，改用底部标签栏。",
  "common.devUi.shells.workerNavLabel": "工人主导航",
  "common.devUi.shells.requesterNavLabel": "发单方主导航",
  "common.devUi.shells.requesterMobileNavLabel": "发单方手机导航",
  "common.devUi.shells.operatorNavLabel": "运营主导航",
  "common.watermark.noLocation": "未提供定位",
  // 定位按保留期清理后保留的距离档（#3325 第 7 项，2/4）：精确坐标
  // 删除、粗档保留；key 与 core ports 的 DistanceBand 一一对应，
  // unavailable 没有档位可显示，共用「定位已按保留期清理」。
  "common.location.band.within500m": "500 米内（定位已按保留期清理）",
  "common.location.band.500mTo2km": "500 米–2 公里（定位已按保留期清理）",
  "common.location.band.beyond2km": "2 公里以上（定位已按保留期清理）",
  "common.location.purged": "定位已按保留期清理",
  // 表单提交的网络中断提示（#3082，R6 IDV-012）：Worker 身份核验 /
  // Credential 两页共用一个 key，文案完全一样。
  "common.error.network": "网络连接中断，请检查网络后重试",
  // Equipment 显示名（#383）：Requester 发布表单与之后的 Worker 设置页
  // 共用；译名与 GLOSSARY「Equipment」一致，id 来自 core 的 EQUIPMENT_IDS。
  "common.equipment.label": "所需设备",
  "common.equipment.car": "轿车",
  "common.equipment.ute": "Ute",
  "common.equipment.van": "厢式货车",
  "common.equipment.trailer": "Trailer",
  // 公共首页（#572）：标题、介绍与去登录的链接。
  "common.home.metaTitle": "Worko",
  "common.home.title": "欢迎使用 Worko",
  "common.home.description":
    "Worko 为新西兰的发单方与熟练工人牵线搭桥。",
  "common.home.login": "登录",
  // 已登录但 users.role 是白名单外的脏值（AUTH-039）：/ 与 /login 改渲染这
  // 组说明和退出登录入口，不再显示会原地跳回的登录入口。
  "common.home.invalidRole.title": "账号状态异常",
  "common.home.invalidRole.body": "你的账号状态异常，请联系客服，或先退出登录。",
  // 通用分页条（#3085）：STR-015/017 服务端分页共用；summary 的三个占位符
  // 由 Pager 用 fillTemplate 替换。
  "common.pager.prev": "上一页",
  "common.pager.next": "下一页",
  "common.pager.label": "分页",
  "common.pager.summary": "第 {page} / {pages} 页 · 共 {total} 条",
};

export default zhCN;
