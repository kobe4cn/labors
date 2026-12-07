// PROTOTYPE — 界面文案字典（中文 / EN）。所有面向 Worker 的固定文案都在这里，组件里不写硬编码文案。
// 占位符写成 {name}，由 t(key, vars) 替换。术语译名见任务说明中的译名表；代码标识符保持英文。
import { createContext, useContext } from "react";

export type Lang = "zh" | "en";

export const LANG_OPTIONS: { key: Lang; label: string }[] = [
  { key: "zh", label: "中文" },
  { key: "en", label: "EN" },
];

export function parseLang(v: string | null | undefined): Lang {
  return v === "en" ? "en" : "zh";
}

const zh = {
  "app.title": "PROTOTYPE · 工人端工作列表与抢单",
  "list.sep": "、",

  // 通用
  "common.back": "返回",
  "common.close": "关闭",
  "common.cancel": "取消",
  "common.ok": "好的",
  "common.all": "全部",
  "common.allCategories": "全部类别",
  "common.serviceArea": "服务范围",
  "common.category": "类别",
  "common.timeWindow": "时间窗",
  "common.location": "地点",
  "common.equipment": "设备",
  "common.load": "货物",
  "common.requester": "需求方",
  "common.warranty": "质保",
  "common.payment": "付款",
  "common.km": "{km} km",
  "common.rating": "评分 {r}",
  "common.noJobs": "没有符合条件的工作",
  "common.needs": "需要 {what}",
  "common.left": "剩 {time}",
  "common.opensInMin": "{min} 分钟后开放",

  // 价格与资金
  "price.fixed": "一口价，不议价",
  "price.fullOnAcceptance": "一口价 · 验收后全额到手",
  "warranty.days": "质保期 {days} 天（免费返修）",
  "warranty.none": "无质保期",
  "secured.label": "已托管金额",
  "secured.body": "需求方已付清，由平台托管并锁定给你。验收后全额计入下一次每周结算打款，不扣任何款项。",
  "secured.warrantyDays": "验收后 {days} 天为质保期：期间需求方提出保修请求时，由你优先免费返修。",
  "secured.warrantyNone": "送货类没有质保期，验收后即结束。",

  // Requester
  "requester.organization": "企业",
  "requester.individual": "个人",
  "requester.siteContactLater": "现场联系人抢单后可见",
  "requester.phoneLater": "联系电话抢单后可见",
  "reveal.address": "详细地址",
  "reveal.addressLater": "详细地址抢单后显示",
  "reveal.siteContact": "现场联系人",
  "reveal.requesterPhone": "需求方电话",
  "reveal.pickupRef": "提货单号",

  // 机器翻译
  "mt.translated": "机器翻译 · 原文为{lang}",
  "mt.original": "原文（{lang}）",
  "mt.showOriginal": "查看原文",
  "mt.showTranslation": "查看译文",
  "langName.zh": "中文",
  "langName.en": "英文",

  // Tier
  "tier.new": "新人",
  "tier.skilled": "熟练",
  "tier.senior": "资深",
  "tier.certified": "认证",

  // 开放阶段
  "phase.favorite": "收藏专属期",
  "phase.priority": "优先时段",
  "phase.public": "公开",
  "phase.now": "现在：{phase}",
  "phase.nextIn": "，{time} 后进入下一阶段",
  "phase.youCan": "你在当前阶段可以抢单",
  "phase.youWait": "{min} 分钟后对你开放",
  "phase.neverEligible": "后续阶段你也不符合条件",
  "phase.favoriteIn": "收藏专属期：你是该需求方收藏的工人，可以优先抢单。",
  "phase.priorityIn": "优先时段：你的等级可以提前抢单。",
  "phase.priorityOut": "优先时段：只对资深和认证等级开放。",
  "phase.publicIn": "已公开，符合条件的工人都可以抢单。",
  "phase.order": "开放顺序",

  // 状态
  "status.mine": "已抢到",
  "status.mineLong": "已是你的派工",
  "status.canGrab": "可以抢单",
  "status.asFavorite": "（你是该需求方收藏的工人）",
  "status.cannot": "暂不能抢单",

  // 不能抢单的原因（只显示优先级最高的一个）
  "blocker.ban.title": "你的抢单资格已被平台暂停",
  "blocker.ban.detail": "你仍可浏览工作，但暂时不能抢单。如有疑问，请联系平台运营。",
  "blocker.credential.title": "需要资质：{list}",
  "blocker.credential.detail": "上传执照号和照片，平台审核通过后即可抢此类工作。",
  "blocker.reliability.title": "履约信用 {score}，暂不能抢单",
  "blocker.reliability.detail":
    "履约信用低于 {min} 时不能抢单，但工作仍可浏览。按时完成手上的派工、30 天内不再放弃派工，即可恢复到 {min} 以上。",
  "blocker.cap.title": "进行中的派工已达上限（{active}/{max}）",
  "blocker.cap.detail": "{tier}等级最多同时进行 {max} 个派工（新人 2、熟练 4、资深 8）。完成一个后即可继续抢单。",
  "blocker.overlap.title": "与已有派工的时间窗重叠",
  "blocker.overlap.detail": "你今天 12:30–15:30 已有一个派工（Takapuna 搬运）。",
  "blocker.phase.title": "{min} 分钟后开放",
  "blocker.phase.detail": "现在是优先时段，只对资深和认证等级开放。你的等级是{tier}，{min} 分钟后公开即可抢单。",
  "warning.reliability.title": "履约信用 {score}，接近受限",
  "warning.reliability.detail": "再放弃一次派工，履约信用可能低于 {min}，届时将暂停抢单。",
  "warning.risk.title": "需求方风险提示：{text}",
  "banner.restricted": "履约信用 {score}：暂不能抢单，工作仍可浏览。按时完成手上的派工、30 天内不再放弃派工即可恢复。",
  "banner.warn": "履约信用 {score}：接近受限，再放弃一次派工可能暂停抢单。",
  "banner.banned": "你的抢单资格已被平台暂停，工作仍可浏览。",

  // 抢单流程
  "grab.cta": "抢单",
  "grab.ctaPrice": "抢单 · {price}",
  "grab.confirmTitle": "确认抢单？",
  "grab.confirmBody": "以 {price} 一口价认领。先到先得，不议价。抢单后放弃会扣减履约信用。",
  "grab.confirm": "确认抢单",
  "grab.notNow": "再想想",
  "grab.pending": "正在抢单…",
  "grab.takenTitle": "慢了一步",
  "grab.takenBody": "这个工作已被其他工人抢走。你没有任何费用，也不影响履约信用。",
  "grab.takenShort": "已被其他工人抢走",
  "grab.seeOthers": "看看其他工作",
  "grab.okTitle": "抢单成功",
  "grab.okAssignment": "抢单成功，派工已建立",
  "grab.viewAssignment": "查看派工",
  "grab.slide": "滑动抢单 · {price}",
  "grab.slideAria": "滑动确认抢单",
  "grab.hold": "按住 1 秒确认抢单",
  "grab.holding": "继续按住…",
  "grab.bulletFixed": "一口价，先到先得，不能议价。",
  "grab.bulletAbandon": "抢单后放弃会扣减履约信用；开工前 24 小时内放弃扣得更多。",
  "grab.bulletReveal": "抢单成功后才显示详细地址和联系电话。",
  "grab.bulletRevealPickup": "抢单成功后才显示详细地址、联系电话和提货单号。",

  // 方案 A
  "a.name": "卡片流",
  "a.title": "附近的工作",
  "a.radiusAria": "切换服务范围半径，当前 {km} km",

  // 方案 B
  "b.name": "地图 + 列表",
  "b.legendGrab": "可抢单",
  "b.legendSoon": "即将开放",
  "b.legendNo": "不能抢单",
  "b.counts": "{grab} 个可抢 · {soon} 个即将开放 · {no} 个不能抢",
  "b.backToList": "列表",
  "b.takenBody": "先到先得，对方早了几秒。地图上已移除这个工作。",
  "b.mapAria": "工作地图",
  "b.pinAria": "{title}，{price}",

  // 方案 C
  "c.name": "紧凑列表 + 大按钮",
  "c.tier": "等级",
  "c.reliability": "履约信用",
  "c.active": "进行中",
  "c.filter": "筛选",
  "c.groupMine": "我的派工",
  "c.groupGrab": "现在可以抢单",
  "c.groupSoon": "即将对你开放",
  "c.groupNo": "暂时不能抢单",
  "c.why": "原因",
  "c.mineLine": "已托管 · 验收后全额到手",
  "c.risk": "需求方风险",
  "c.bannerOk": "抢单成功：已托管金额 {price}，验收后全额到手。",
  "c.bannerOkSub": "已移到「我的派工」，展开可查看地址和联系电话。",
  "c.bannerTaken": "已被其他工人抢走：「{title}」",
  "c.bannerTakenSub": "先到先得，你没有任何损失。点击关闭。",
  "c.confirmEyebrow": "确认抢单",

  // 原型切换条与状态面板（评审用）
  "proto.prev": "上一个方案",
  "proto.next": "下一个方案",
  "proto.langGroup": "界面语言",
  "proto.summary": "等级 {tier} · 履约信用 {score} · 时钟 +{time}",
  "proto.paused": "（已暂停）",
  "proto.editState": "改状态",
  "proto.closeState": "收起",
  "proto.panelIntro": "原型状态面板：修改假工人，看不同工人看到的效果。",
  "proto.fieldTier": "等级",
  "proto.fieldReliability": "履约信用",
  "proto.relOk": "正常",
  "proto.relWarn": "预警",
  "proto.relRestricted": "受限",
  "proto.fieldBan": "平台处罚",
  "proto.banPill": "暂停抢单（Ban）",
  "proto.fieldFavorite": "收藏我的需求方",
  "proto.fieldBlock": "屏蔽我的需求方",
  "proto.fieldEquipment": "设备",
  "proto.fieldCredential": "资质",
  "proto.fieldOther": "其他",
  "proto.forceFail": "下次抢单必失败",
  "proto.fieldClock": "时钟",
  "proto.resume": "继续",
  "proto.pause": "暂停",
  "proto.ff": "快进 5 分钟",
  "proto.clockReset": "时钟归零",
  "proto.fieldReset": "重置",
  "proto.clearGrabs": "清空抢单结果",
  "proto.resetAll": "全部重置",
  "proto.visibility": "可见 {v} 个 · 隐藏 {h} 个（工人看不到隐藏原因，这里仅供评审）",
  "hidden.blocked": "被 {name} 屏蔽",
  "hidden.taken": "已被其他工人抢走",
  "hidden.area": "超出服务范围（{km} km > {radius} km）",
  "hidden.equipment": "缺少设备：{list}",
  "hidden.filter": "类别筛选",
  "hidden.favoriteOnly": "收藏专属期内，你不是该需求方收藏的工人",
};

export type MessageKey = keyof typeof zh;

const en: Record<MessageKey, string> = {
  "app.title": "PROTOTYPE · Worker Jobs and Grab",
  "list.sep": ", ",

  "common.back": "Back",
  "common.close": "Close",
  "common.cancel": "Cancel",
  "common.ok": "OK",
  "common.all": "All",
  "common.allCategories": "All Categories",
  "common.serviceArea": "Service Area",
  "common.category": "Category",
  "common.timeWindow": "Time Window",
  "common.location": "Location",
  "common.equipment": "Equipment",
  "common.load": "Load",
  "common.requester": "Requester",
  "common.warranty": "Warranty",
  "common.payment": "Payment",
  "common.km": "{km} km",
  "common.rating": "Rating {r}",
  "common.noJobs": "No matching Jobs",
  "common.needs": "Needs {what}",
  "common.left": "{time} left",
  "common.opensInMin": "Opens in {min} min",

  "price.fixed": "Fixed price, no negotiation",
  "price.fullOnAcceptance": "Fixed price · paid in full on Acceptance",
  "warranty.days": "Warranty: {days} days (free repairs)",
  "warranty.none": "No warranty period",
  "secured.label": "Secured Amount",
  "secured.body":
    "The Requester has paid in full and the platform holds it for you. On Acceptance the full amount goes into your next weekly Payout. Nothing is held back.",
  "secured.warrantyDays": "For {days} days after Acceptance, you repair any Warranty Claim free of charge first.",
  "secured.warrantyNone": "Delivery has no warranty period. Your responsibility ends at Acceptance.",

  "requester.organization": "Organization",
  "requester.individual": "Individual",
  "requester.siteContactLater": "Site contact shown after Grab",
  "requester.phoneLater": "Phone number shown after Grab",
  "reveal.address": "Exact address",
  "reveal.addressLater": "Exact address shown after Grab",
  "reveal.siteContact": "Site contact",
  "reveal.requesterPhone": "Requester phone",
  "reveal.pickupRef": "Pickup Reference",

  "mt.translated": "Machine translated · original in {lang}",
  "mt.original": "Original ({lang})",
  "mt.showOriginal": "Show original",
  "mt.showTranslation": "Show translation",
  "langName.zh": "Chinese",
  "langName.en": "English",

  "tier.new": "New",
  "tier.skilled": "Skilled",
  "tier.senior": "Senior",
  "tier.certified": "Certified",

  "phase.favorite": "Favorite exclusive",
  "phase.priority": "Priority Window",
  "phase.public": "Public",
  "phase.now": "Now: {phase}",
  "phase.nextIn": ", next stage in {time}",
  "phase.youCan": "You can Grab in this stage",
  "phase.youWait": "Opens for you in {min} min",
  "phase.neverEligible": "You are not eligible in later stages either",
  "phase.favoriteIn": "Favorite exclusive: this Requester has you as a Favorite, so you can Grab first.",
  "phase.priorityIn": "Priority Window: your Tier can Grab early.",
  "phase.priorityOut": "Priority Window: open to Senior and Certified Tiers only.",
  "phase.publicIn": "Public: any eligible Worker can Grab.",
  "phase.order": "Release order",

  "status.mine": "Grabbed",
  "status.mineLong": "Your Assignment",
  "status.canGrab": "You can Grab",
  "status.asFavorite": " (you are this Requester's Favorite)",
  "status.cannot": "Can't Grab yet",

  "blocker.ban.title": "Your Grab access is suspended by the platform",
  "blocker.ban.detail": "You can still browse Jobs, but you can't Grab for now. Contact the platform team if you have questions.",
  "blocker.credential.title": "Credential required: {list}",
  "blocker.credential.detail": "Upload your licence number and a photo. Once verified, you can Grab Jobs like this.",
  "blocker.reliability.title": "Reliability {score}: Grab restricted",
  "blocker.reliability.detail":
    "You can't Grab while Reliability is below {min}, but you can still browse Jobs. Finish your current Assignments on time and don't abandon any for 30 days to get back above {min}.",
  "blocker.cap.title": "Assignment limit reached ({active}/{max})",
  "blocker.cap.detail":
    "{tier} Tier allows {max} Assignments at once (New 2, Skilled 4, Senior 8). Finish one to Grab again.",
  "blocker.overlap.title": "Time Window overlaps an existing Assignment",
  "blocker.overlap.detail": "You already have an Assignment today 12:30–15:30 (moving, Takapuna).",
  "blocker.phase.title": "Opens in {min} min",
  "blocker.phase.detail":
    "The Priority Window is open to Senior and Certified Tiers only. Your Tier is {tier}; you can Grab when it goes public in {min} min.",
  "warning.reliability.title": "Reliability {score}: close to restriction",
  "warning.reliability.detail": "One more abandoned Assignment may drop your Reliability below {min} and pause Grab.",
  "warning.risk.title": "Requester risk: {text}",
  "banner.restricted":
    "Reliability {score}: you can browse but not Grab. Finish current Assignments on time and don't abandon any for 30 days to recover.",
  "banner.warn": "Reliability {score}: close to restriction. One more abandoned Assignment may pause Grab.",
  "banner.banned": "Your Grab access is suspended by the platform. You can still browse Jobs.",

  "grab.cta": "Grab",
  "grab.ctaPrice": "Grab · {price}",
  "grab.confirmTitle": "Grab this Job?",
  "grab.confirmBody":
    "Claim it at the fixed price of {price}. First come, first served; no negotiation. Abandoning after Grab lowers your Reliability.",
  "grab.confirm": "Confirm Grab",
  "grab.notNow": "Not now",
  "grab.pending": "Grabbing…",
  "grab.takenTitle": "Someone was faster",
  "grab.takenBody": "Another Worker grabbed this Job first. You are not charged and your Reliability is not affected.",
  "grab.takenShort": "Grabbed by another Worker",
  "grab.seeOthers": "See other Jobs",
  "grab.okTitle": "Grabbed",
  "grab.okAssignment": "Grabbed: Assignment created",
  "grab.viewAssignment": "View Assignment",
  "grab.slide": "Slide to Grab · {price}",
  "grab.slideAria": "Slide to confirm Grab",
  "grab.hold": "Hold 1 second to Grab",
  "grab.holding": "Keep holding…",
  "grab.bulletFixed": "Fixed price, first come first served, no negotiation.",
  "grab.bulletAbandon":
    "Abandoning after Grab lowers your Reliability; abandoning within 24 hours of the start lowers it more.",
  "grab.bulletReveal": "The exact address and contact phone are shown only after a successful Grab.",
  "grab.bulletRevealPickup":
    "The exact address, contact phone and Pickup Reference are shown only after a successful Grab.",

  "a.name": "Card feed",
  "a.title": "Jobs near you",
  "a.radiusAria": "Change Service Area radius, currently {km} km",

  "b.name": "Map + list",
  "b.legendGrab": "Can Grab",
  "b.legendSoon": "Opening soon",
  "b.legendNo": "Can't Grab",
  "b.counts": "{grab} to Grab · {soon} opening soon · {no} unavailable",
  "b.backToList": "List",
  "b.takenBody": "First come, first served. They were a few seconds faster. The Job has been removed from the map.",
  "b.mapAria": "Job map",
  "b.pinAria": "{title}, {price}",

  "c.name": "Compact list + big button",
  "c.tier": "Tier",
  "c.reliability": "Reliability",
  "c.active": "Active",
  "c.filter": "Filter",
  "c.groupMine": "My Assignments",
  "c.groupGrab": "Grab now",
  "c.groupSoon": "Opening for you soon",
  "c.groupNo": "Can't Grab yet",
  "c.why": "Why",
  "c.mineLine": "Secured · paid in full on Acceptance",
  "c.risk": "Requester risk",
  "c.bannerOk": "Grabbed: Secured Amount {price}, paid in full on Acceptance.",
  "c.bannerOkSub": "Moved to My Assignments. Expand it to see the address and contact phone.",
  "c.bannerTaken": "Grabbed by another Worker: “{title}”",
  "c.bannerTakenSub": "First come, first served. You lose nothing. Tap to close.",
  "c.confirmEyebrow": "Confirm Grab",

  "proto.prev": "Previous variant",
  "proto.next": "Next variant",
  "proto.langGroup": "Interface language",
  "proto.summary": "Tier {tier} · Reliability {score} · Clock +{time}",
  "proto.paused": " (paused)",
  "proto.editState": "Edit state",
  "proto.closeState": "Close",
  "proto.panelIntro": "Prototype state panel: change the mock Worker to see what different Workers see.",
  "proto.fieldTier": "Tier",
  "proto.fieldReliability": "Reliability",
  "proto.relOk": "OK",
  "proto.relWarn": "Warning",
  "proto.relRestricted": "Restricted",
  "proto.fieldBan": "Platform action",
  "proto.banPill": "Grab suspended (Ban)",
  "proto.fieldFavorite": "Favorited by",
  "proto.fieldBlock": "Blocked by",
  "proto.fieldEquipment": "Equipment",
  "proto.fieldCredential": "Credential",
  "proto.fieldOther": "Other",
  "proto.forceFail": "Next Grab fails",
  "proto.fieldClock": "Clock",
  "proto.resume": "Resume",
  "proto.pause": "Pause",
  "proto.ff": "+5 min",
  "proto.clockReset": "Reset clock",
  "proto.fieldReset": "Reset",
  "proto.clearGrabs": "Clear Grab results",
  "proto.resetAll": "Reset all",
  "proto.visibility": "{v} visible · {h} hidden (Workers never see hidden reasons; shown here for review only)",
  "hidden.blocked": "Blocked by {name}",
  "hidden.taken": "Grabbed by another Worker",
  "hidden.area": "Outside Service Area ({km} km > {radius} km)",
  "hidden.equipment": "Missing Equipment: {list}",
  "hidden.filter": "Category filter",
  "hidden.favoriteOnly": "Favorite exclusive period; you are not this Requester's Favorite",
};

export const MESSAGES: Record<Lang, Record<MessageKey, string>> = { zh, en };

export type Vars = Record<string, string | number>;
export type T = (key: MessageKey, vars?: Vars) => string;

export function makeT(lang: Lang): T {
  const dict = MESSAGES[lang];
  return (key, vars) => {
    const s = dict[key] ?? key;
    if (!vars) return s;
    return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
  };
}

export const I18nContext = createContext<{ lang: Lang; t: T }>({ lang: "zh", t: makeT("zh") });

export function useI18n() {
  return useContext(I18nContext);
}
