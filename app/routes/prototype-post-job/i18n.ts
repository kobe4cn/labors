// PROTOTYPE — 文案字典（中文 / English）。所有面向用户的文字都在这里，组件里不硬编码。
// 语言写在 URL ?lang=zh|en，默认中文。日期与金额按 zh-CN / en-NZ 格式化，货币均为 NZD。
// 术语：中文界面用译名（工作、抢单、工人、类别、参考价、时间窗……），英文界面用英文原词。
import { useMemo } from "react";
import { useSearchParams } from "react-router";

export type Lang = "zh" | "en";

const zh = {
  // 通用
  "common.postJobEyebrow": "发布工作",
  "common.postingAs": "以 {person} 的身份发布",
  "common.postingAsOrg": "以 {org} 的名义发布 · 企业成员 {person}",
  "common.missing": "还差：",
  "common.close": "关闭",

  // 原型控制（不属于被评估的设计）
  "proto.identity": "身份",
  "proto.scenario": "场景",
  "proto.debug": "调试数据",
  "proto.prev": "上一个方案",
  "proto.next": "下一个方案",
  "proto.switcher": "原型方案切换",
  "proto.language": "界面语言",
  "variant.A": "单页表单 + 侧边汇总",
  "variant.B": "分步向导",
  "variant.C": "先选类别再套模板",
  "identity.aroha": "Aroha（个人业主）",
  "identity.wei": "Wei Zhang（Kauri Building Supplies 企业成员）",
  "scn.blank": "空白",
  "scn.deliveryLow": "送货 · 出价偏低",
  "scn.electricalWithin": "电工 · 区间内",
  "scn.plumbingFarLow": "水管 · 明显偏低",
  "scn.cleaningSoon": "清洗 · 不足 1 小时开始",
  "scn.handyman200": "维修 · $200 核对金额",

  // 类别
  "cat.choose": "选择类别…",
  "cat.delivery.name": "送货",
  "cat.delivery.blurb": "从门店取货，送到工地或住址",
  "cat.delivery.template": "货物：\n件数 / 大致尺寸：\n大致重量：\n送达后放置位置（无人签收可放在）：",
  "cat.moving.name": "搬运",
  "cat.moving.blurb": "家具、家电、杂物搬运",
  "cat.moving.template": "要搬的物品：\n楼层 / 有无电梯：\n预计需要几个人：",
  "cat.cleaning.name": "清洗",
  "cat.cleaning.blurb": "退租清洁、高压冲洗、窗户",
  "cat.cleaning.template": "清洗范围（房间数 / 面积）：\n特殊要求：\n是否需要自带清洁用品：",
  "cat.handyman.name": "一般维修",
  "cat.handyman.blurb": "挂架、修门、补墙、组装",
  "cat.handyman.template": "问题描述：\n位置：\n现场是否已有材料：",
  "cat.plumbing.name": "持牌水管",
  "cat.plumbing.blurb": "持牌水管工：漏水、热水器、龙头",
  "cat.plumbing.template": "问题描述：\n漏水位置 / 设备型号：\n总阀位置：",
  "cat.electrical.name": "持牌电工",
  "cat.electrical.blurb": "持牌电工：插座、灯具、配电",
  "cat.electrical.template": "需要做的电工活：\n数量：\n配电箱位置：",

  // 设备
  "eq.car": "轿车",
  "eq.ute": "皮卡（Ute）",
  "eq.van": "厢式货车",
  "eq.trailer": "拖车（Trailer）",

  // 语言名
  "lang.zh": "中文",
  "lang.en": "英文",

  // 字段
  "field.category": "类别",
  "field.description": "工作描述",
  "field.pickupAddress": "取货地址",
  "field.pickupReference": "提货单号",
  "field.equipment": "所需设备",
  "field.address": "地址",
  "field.dropoff": "送达地址",
  "field.timeWindow": "时间窗",
  "field.timeStart": "时间窗开始",
  "field.timeEnd": "时间窗截止",
  "field.price": "价格",

  // 占位与帮助
  "ph.description": "写清要做什么、数量和现场情况",
  "ph.pickup": "如 PlaceMakers, Mt Wellington",
  "ph.address": "如 12 Queen St, Ponsonby",
  "help.description": "中文、英文都可以。工人会看到机器翻译，并可随时查看原文。",
  "help.pickupReference": "门店给的提货单号，工人抢单后才能看到。",
  "help.equipment": "只有具备所选设备的工人才能抢单；设备越大，参考价越高。",
  "help.address": "抢单之前工人只能看到区域（suburb），抢单后才看到完整地址。",
  "help.timeStart": "最晚可选 {date}（发布后 {days} 天内）。",
  "help.expire": "到时间窗开始仍无人抢单，工作会自动过期，全额退款（含服务费）。",
  "help.price": "一口价，工人按这个价格抢单，不议价。",

  // 错误
  "err.categoryRequired": "请选择类别。",
  "err.descriptionRequired": "请填写工作描述。",
  "err.pickupAddressRequired": "请填写取货地址。",
  "err.pickupReferenceRequired": "请填写提货单号。",
  "err.equipmentRequired": "请至少选择一种设备。",
  "err.addressRequired": "请填写地址。",
  "err.dropoffRequired": "请填写送达地址。",
  "err.startRequired": "请选择开始时间。",
  "err.startPast": "开始时间必须晚于现在。",
  "err.startTooLate": "开始时间最晚为 {date}（发布后 {days} 天内）。",
  "err.endRequired": "请选择截止时间。",
  "err.endBeforeStart": "截止时间必须晚于开始时间。",
  "err.priceRequired": "请填写价格。",
  "err.priceInvalid": "请输入有效金额，最多两位小数，例如 120 或 120.50。",

  // 参考价
  "guide.name": "参考价",
  "guide.range": "同类工作通常 {low} – {high}",
  "guide.low": "下限",
  "guide.median": "中位",
  "guide.high": "上限",
  "guide.basis.history": "依据近 90 天 {n} 单同类成交",
  "guide.basis.mixed": "依据近 90 天 {n} 单成交和平台指导价",
  "guide.basis.guide-only": "同类成交仅 {n} 单，主要依据平台指导价",
  "guide.bump": "；已按所需设备上调 {amount}",
  "guide.chooseCategory": "选择类别后显示参考价。",

  // 实时出价提示
  "hint.below.title": "比参考价下限 {low} 低 {pct}%",
  "hint.below.body": "价格偏低时工人可能不愿抢单；到 {start} 仍无人抢单，工作会自动过期并全额退款。你仍然可以按这个价格照常发布。",
  "hint.raiseTo": "调到 {amount}",
  "hint.above": "比参考价上限 {high} 高 {pct}%，通常会更快被抢单。",
  "hint.withinLow": "在参考价区间内（低于中位 {median}）。",
  "hint.withinHigh": "在参考价区间内，不低于中位价。",

  // 确认页二选一
  "decide.title": "出价 {price} 比参考价下限 {low} 低 {pct}%",
  "decide.body": "可以照常发布。价格偏低时可能较久无人抢单；到时间窗开始仍无人抢单会全额退款。请选择：",
  "decide.groupLabel": "出价偏低，请选择",
  "decide.raise": "提高到 {amount}",
  "decide.keep": "按 {amount} 发布",

  // 付款
  "pay.jobPrice": "工作价格",
  "pay.jobPriceNote": "工人到手金额。发布时全额托管为已托管金额，验收后全额付给工人，平台不扣留。",
  "pay.serviceFee": "服务费",
  "pay.serviceFeeNote": "费率 {pct}% + {fixed}，含平台保障。",
  "pay.total": "发布时一次付清",
  "pay.orgShared": "企业共享 · {org}",
  "pay.short": "工作价格 {price} + 服务费 {fee}",

  // 质保与验收
  "warranty.badge": "质保 {n} 天",
  "warranty.badgeNone": "无质保期",
  "warranty.title": "{name}：质保期 {n} 天",
  "warranty.titleNone": "{name}：无质保期",
  "warranty.body": "从验收当天起算。质保期内出现问题，原工人免费返修；返修不成，由平台保障赔付或另派工人，不向你另收费用。",
  "warranty.bodyNone": "签收即结束，送达照片作为完工凭证。",
  "accept.title": "{h} 小时未回应将自动验收",
  "accept.body": "工人提交完工后，请在 {h} 小时内验收或提出问题；{h} 小时未回应将自动验收，款项随后付给工人。",

  // 开放阶段
  "open.expected": "预计公开时间：",
  "open.at": "{time}（约 {after}后）",
  "open.immediately": "发布后立即公开",
  "open.compressed": "距时间窗开始不足两个开放阶段的总时长，各阶段已按比例压缩。",
  "open.direct": "距时间窗开始不足 1 小时：跳过收藏专属期和优先时段，发布后直接公开。",
  "stage.favorite": "收藏工人专属期",
  "stage.priority": "优先时段",
  "stage.public": "公开抢单",
  "stage.priorityWho": "仅资深、认证等级",
  "stage.publicRange": "{from} 起，直到时间窗开始（{to}）",
  "skip.noFavorites": "你还没有收藏的工人，跳过",
  "skip.optedOut": "你选择不先开放给收藏的工人，跳过",
  "skip.underOneHour": "距时间窗开始不足 1 小时，跳过",
  "fav.toggle": "先开放给我收藏的 {n} 位工人 {min} 分钟",
  "fav.none": "你还没有收藏的工人。完成工作后可以收藏工人，以后发布的工作会先开放给他们。",

  // 机器翻译示意
  "tr.detected": "识别为{source}，工人会看到{target}机器翻译和原文",
  "tr.sample": "机器翻译示意",

  // 确认与发布
  "confirm.title": "确认付款并发布",
  "confirm.back": "返回修改",
  "cta.payAndPublish": "付款 {amount} 并发布",
  "published.title": "（原型）工作已发布",
  "published.body": "已从 {card} 收取 {total}：工作价格 {price} 已托管，服务费 {fee}。这是原型，没有真实扣款。",

  // 方案 A
  "a.title": "发布一项工作",
  "a.categoryLabel": "这是什么类型的工作？",
  "a.descriptionLabel": "要做什么",
  "a.sectionDelivery": "取货与送达",
  "a.priceLabel": "你愿意付给工人的价格",
  "a.sectionWho": "谁先看到",
  "a.summaryTitle": "付款汇总",
  "a.reviewAndPay": "核对并付款",
  "a.reviewAndPayShort": "核对并付款",

  // 方案 B
  "b.title": "发布工作",
  "b.progress": "第 {n} / {total} 步 · {name}",
  "b.progressLabel": "步骤",
  "b.step.category": "类别",
  "b.step.content": "工作内容",
  "b.step.time": "时间窗",
  "b.step.price": "价格",
  "b.step.who": "谁先看到",
  "b.step.confirm": "确认付款",
  "b.q.category": "这是什么类型的工作？",
  "b.q.content": "要做什么、在哪里？",
  "b.q.time": "什么时候做？",
  "b.q.price": "出多少钱？",
  "b.q.who": "谁先看到这项工作？",
  "b.q.confirm": "确认并付款",
  "b.startLabel": "最早开始",
  "b.endLabel": "最晚完成",
  "b.expireNote": "到 {start} 仍无人抢单，工作会自动过期，全额退款（含服务费）。",
  "b.guideFor": "{name}类工作的参考价",
  "b.priceOwn": "或者自己填",
  "b.favFirst": "先给我收藏的工人（{min} 分钟）",
  "b.favSkip": "直接进入优先时段",
  "b.favSkipNote": "更快公开，但熟悉的工人没有优先权。",
  "b.youPay": "你现在支付",
  "b.afterTitle": "之后会怎样",
  "b.prev": "上一步",
  "b.next": "下一步",
  "b.totalSoFar": "合计 {amount}",

  // 方案 C
  "c.title": "你需要什么帮助？",
  "c.subtitle": "选一个类别，我们会给出描述模板和参考价。",
  "c.typical": "通常 {low}–{high}",
  "c.changeCategory": "更换类别",
  "c.descriptionLabel": "工作描述（已按{name}模板预填）",
  "c.equipmentLabel": "所需设备（会影响参考价）",
  "c.prefilled": "已预填为同类中位价 {median}",
  "c.slider": "用滑杆调整价格",
  "c.previewTitle": "工人会这样看到你的工作",
  "c.suburbPlaceholder": "区域",
  "c.descPlaceholder": "（工作描述）",
  "c.viewOriginal": "查看原文（{lang}）",
  "c.needs": "需{eq}",
  "c.securedNote": "抢单后工人可看到已托管金额 {amount}",
  "c.grab": "抢单",
  "c.atThisPrice": "按这个价格",
  "c.likeNote": "根据同类工作的历史成交估算（原型假数据）。",
  "c.whatNext": "之后会发生什么",
  "c.tabs": "填写与预览",
  "c.tabEdit": "填写",
  "c.tabPreview": "工人视角",

  // 被抢单可能性（方案 C）
  "like.empty": "—",
  "like.farBelow": "很可能无人抢单",
  "like.below": "可能要等较久",
  "like.withinLow": "通常数小时内被抢单",
  "like.withinHigh": "通常 1 小时内被抢单",
  "like.above": "通常很快被抢单",

  // 单位
  "unit.min": "{n} 分钟",
  "unit.hour": "{h} 小时",
  "unit.hourMin": "{h} 小时 {m} 分钟",
};

export type MsgKey = keyof typeof zh;

const en: Record<MsgKey, string> = {
  "common.postJobEyebrow": "Post a Job",
  "common.postingAs": "Posting as {person}",
  "common.postingAsOrg": "Posting on behalf of {org} · Member {person}",
  "common.missing": "Still needed:",
  "common.close": "Close",

  "proto.identity": "Identity",
  "proto.scenario": "Scenario",
  "proto.debug": "Debug data",
  "proto.prev": "Previous variant",
  "proto.next": "Next variant",
  "proto.switcher": "Prototype variant switcher",
  "proto.language": "Interface language",
  "variant.A": "Single page + side summary",
  "variant.B": "Step-by-step wizard",
  "variant.C": "Category first, then template",
  "identity.aroha": "Aroha (homeowner)",
  "identity.wei": "Wei Zhang (Member of Kauri Building Supplies)",
  "scn.blank": "Blank",
  "scn.deliveryLow": "Delivery · low price",
  "scn.electricalWithin": "Electrical · within range",
  "scn.plumbingFarLow": "Plumbing · far below",
  "scn.cleaningSoon": "Cleaning · starts within 1 h",
  "scn.handyman200": "Handyman · $200 check",

  "cat.choose": "Choose a Category…",
  "cat.delivery.name": "Delivery",
  "cat.delivery.blurb": "Collect from a store and deliver to a site or home",
  "cat.delivery.template": "Goods:\nNumber of items / approx. size:\nApprox. weight:\nWhere to leave them (if no one is there):",
  "cat.moving.name": "Moving",
  "cat.moving.blurb": "Furniture, appliances and general items",
  "cat.moving.template": "Items to move:\nFloor / lift available:\nPeople needed:",
  "cat.cleaning.name": "Cleaning",
  "cat.cleaning.blurb": "End-of-tenancy, water blasting, windows",
  "cat.cleaning.template": "Scope (rooms / area):\nSpecial requirements:\nBring cleaning supplies?:",
  "cat.handyman.name": "Handyman",
  "cat.handyman.blurb": "Hanging, doors, wall patching, assembly",
  "cat.handyman.template": "What needs doing:\nWhere:\nMaterials on site?:",
  "cat.plumbing.name": "Plumbing (licensed)",
  "cat.plumbing.blurb": "Licensed plumber: leaks, hot water, taps",
  "cat.plumbing.template": "Problem:\nLeak location / appliance model:\nWhere is the main valve:",
  "cat.electrical.name": "Electrical (licensed)",
  "cat.electrical.blurb": "Licensed electrician: sockets, lights, switchboards",
  "cat.electrical.template": "Electrical work needed:\nQuantity:\nSwitchboard location:",

  "eq.car": "Car",
  "eq.ute": "Ute",
  "eq.van": "Van",
  "eq.trailer": "Trailer",

  "lang.zh": "Chinese",
  "lang.en": "English",

  "field.category": "Category",
  "field.description": "Job description",
  "field.pickupAddress": "Pickup address",
  "field.pickupReference": "Pickup Reference",
  "field.equipment": "Equipment required",
  "field.address": "Address",
  "field.dropoff": "Drop-off address",
  "field.timeWindow": "Time Window",
  "field.timeStart": "Time Window start",
  "field.timeEnd": "Time Window end",
  "field.price": "Price",

  "ph.description": "What needs doing, how many, and anything about the site",
  "ph.pickup": "e.g. PlaceMakers, Mt Wellington",
  "ph.address": "e.g. 12 Queen St, Ponsonby",
  "help.description": "Write in English or Chinese. Workers see a machine translation and can always view the original.",
  "help.pickupReference": "The store's pickup number. Workers only see it after they Grab the Job.",
  "help.equipment": "Only Workers with this Equipment can Grab the Job. Larger Equipment raises the Price Guide.",
  "help.address": "Before Grabbing, Workers only see the suburb; the full address is shown after they Grab.",
  "help.timeStart": "Latest possible start: {date} (within {days} days of posting).",
  "help.expire": "If no one Grabs the Job by the start of the Time Window, it expires and you get a full refund, including the Service Fee.",
  "help.price": "A fixed price. Workers Grab at this price — there is no bidding.",

  "err.categoryRequired": "Choose a Category.",
  "err.descriptionRequired": "Describe the Job.",
  "err.pickupAddressRequired": "Enter the pickup address.",
  "err.pickupReferenceRequired": "Enter the Pickup Reference.",
  "err.equipmentRequired": "Choose at least one piece of Equipment.",
  "err.addressRequired": "Enter the address.",
  "err.dropoffRequired": "Enter the drop-off address.",
  "err.startRequired": "Choose a start time.",
  "err.startPast": "The start time must be in the future.",
  "err.startTooLate": "The latest start is {date} (within {days} days of posting).",
  "err.endRequired": "Choose an end time.",
  "err.endBeforeStart": "The end time must be after the start time.",
  "err.priceRequired": "Enter a price.",
  "err.priceInvalid": "Enter a valid amount with up to two decimals, e.g. 120 or 120.50.",

  "guide.name": "Price Guide",
  "guide.range": "Similar Jobs usually {low} – {high}",
  "guide.low": "Low",
  "guide.median": "Median",
  "guide.high": "High",
  "guide.basis.history": "Based on {n} similar Jobs in the last 90 days",
  "guide.basis.mixed": "Based on {n} Jobs in the last 90 days and platform guidance",
  "guide.basis.guide-only": "Only {n} similar Jobs so far — mostly platform guidance",
  "guide.bump": "; raised by {amount} for the Equipment required",
  "guide.chooseCategory": "Choose a Category to see the Price Guide.",

  "hint.below.title": "{pct}% below the Price Guide low of {low}",
  "hint.below.body": "Workers may be reluctant to Grab at this price. If no one Grabs it by {start}, the Job expires and you get a full refund. You can still post at this price.",
  "hint.raiseTo": "Raise to {amount}",
  "hint.above": "{pct}% above the Price Guide high of {high} — usually Grabbed faster.",
  "hint.withinLow": "Within the Price Guide (below the median of {median}).",
  "hint.withinHigh": "Within the Price Guide, at or above the median.",

  "decide.title": "Your price of {price} is {pct}% below the Price Guide low of {low}",
  "decide.body": "You can still post it. A low price may take longer to be Grabbed; if no one Grabs it by the start of the Time Window you get a full refund. Please choose:",
  "decide.groupLabel": "Low price — choose an option",
  "decide.raise": "Raise to {amount}",
  "decide.keep": "Post at {amount}",

  "pay.jobPrice": "Job price",
  "pay.jobPriceNote": "What the Worker receives. Held in full as the Secured Amount when you post, and paid to the Worker in full after Acceptance — the platform keeps nothing back.",
  "pay.serviceFee": "Service Fee",
  "pay.serviceFeeNote": "{pct}% + {fixed}, includes the platform Guarantee.",
  "pay.total": "Total charged when you post",
  "pay.orgShared": "Organization card · {org}",
  "pay.short": "Job {price} + Service Fee {fee}",

  "warranty.badge": "{n}-day warranty",
  "warranty.badgeNone": "No warranty",
  "warranty.title": "{name}: {n}-day warranty",
  "warranty.titleNone": "{name}: no warranty period",
  "warranty.body": "Starts on the day of Acceptance. If something goes wrong in this period, the original Worker fixes it for free; if that fails, the platform Guarantee refunds you or sends another Worker, at no extra cost to you.",
  "warranty.bodyNone": "The Job ends at delivery; the delivery photo is the completion evidence.",
  "accept.title": "Auto-Acceptance after {h} hours",
  "accept.body": "Once the Worker submits completion, please accept it or raise a problem within {h} hours. If you don't respond within {h} hours, the work is accepted automatically and the Worker is paid.",

  "open.expected": "Expected to open to all Workers:",
  "open.at": "{time} (in about {after})",
  "open.immediately": "Immediately after posting",
  "open.compressed": "The Time Window starts sooner than the total length of the opening stages, so each stage has been shortened proportionally.",
  "open.direct": "The Time Window starts in under 1 hour: the Favorite period and Priority Window are skipped and the Job opens to everyone right away.",
  "stage.favorite": "Favorite exclusive period",
  "stage.priority": "Priority Window",
  "stage.public": "Open to all Workers",
  "stage.priorityWho": "Senior & Certified Tiers only",
  "stage.publicRange": "From {from} until the Time Window starts ({to})",
  "skip.noFavorites": "Skipped — you have no Favorites yet",
  "skip.optedOut": "Skipped — you chose not to offer it to Favorites first",
  "skip.underOneHour": "Skipped — the Time Window starts in under 1 hour",
  "fav.toggle": "Offer it to my {n} Favorites first for {min} minutes",
  "fav.none": "You have no Favorites yet. After a Job is done you can add the Worker as a Favorite, and your future Jobs will be offered to them first.",

  "tr.detected": "Detected {source}. Workers see a {target} machine translation and the original",
  "tr.sample": "Machine translation preview",

  "confirm.title": "Confirm payment and post",
  "confirm.back": "Go back and edit",
  "cta.payAndPublish": "Pay {amount} and post",
  "published.title": "(Prototype) Job posted",
  "published.body": "{total} charged to {card}: the Job price of {price} is now secured and the Service Fee is {fee}. This is a prototype — nothing was actually charged.",

  "a.title": "Post a Job",
  "a.categoryLabel": "What kind of work is it?",
  "a.descriptionLabel": "What needs doing",
  "a.sectionDelivery": "Pickup and drop-off",
  "a.priceLabel": "What you'll pay the Worker",
  "a.sectionWho": "Who sees it first",
  "a.summaryTitle": "Payment summary",
  "a.reviewAndPay": "Review and pay",
  "a.reviewAndPayShort": "Review and pay",

  "b.title": "Post a Job",
  "b.progress": "Step {n} of {total} · {name}",
  "b.progressLabel": "Steps",
  "b.step.category": "Category",
  "b.step.content": "Details",
  "b.step.time": "Time Window",
  "b.step.price": "Price",
  "b.step.who": "Who sees it first",
  "b.step.confirm": "Confirm and pay",
  "b.q.category": "What kind of work is it?",
  "b.q.content": "What needs doing, and where?",
  "b.q.time": "When should it happen?",
  "b.q.price": "How much will you pay?",
  "b.q.who": "Who should see this Job first?",
  "b.q.confirm": "Confirm and pay",
  "b.startLabel": "Earliest start",
  "b.endLabel": "Finish by",
  "b.expireNote": "If no one Grabs it by {start}, the Job expires and you get a full refund, including the Service Fee.",
  "b.guideFor": "Price Guide for {name}",
  "b.priceOwn": "Or enter your own",
  "b.favFirst": "My Favorites first ({min} minutes)",
  "b.favSkip": "Go straight to the Priority Window",
  "b.favSkipNote": "Opens sooner, but Workers you know get no head start.",
  "b.youPay": "You pay now",
  "b.afterTitle": "What happens next",
  "b.prev": "Back",
  "b.next": "Next",
  "b.totalSoFar": "Total {amount}",

  "c.title": "What do you need help with?",
  "c.subtitle": "Pick a Category and we'll give you a description template and a Price Guide.",
  "c.typical": "Usually {low}–{high}",
  "c.changeCategory": "Change Category",
  "c.descriptionLabel": "Job description (pre-filled with the {name} template)",
  "c.equipmentLabel": "Equipment required (affects the Price Guide)",
  "c.prefilled": "Pre-filled with the median of {median}",
  "c.slider": "Adjust the price with the slider",
  "c.previewTitle": "How Workers will see your Job",
  "c.suburbPlaceholder": "Suburb",
  "c.descPlaceholder": "(Job description)",
  "c.viewOriginal": "View original ({lang})",
  "c.needs": "Needs {eq}",
  "c.securedNote": "After Grabbing, the Worker sees the Secured Amount of {amount}",
  "c.grab": "Grab",
  "c.atThisPrice": "At this price",
  "c.likeNote": "Estimated from past Jobs in this Category (prototype data).",
  "c.whatNext": "What happens next",
  "c.tabs": "Edit and preview",
  "c.tabEdit": "Edit",
  "c.tabPreview": "Worker view",

  "like.empty": "—",
  "like.farBelow": "Likely no one will Grab it",
  "like.below": "May take a while",
  "like.withinLow": "Usually Grabbed within hours",
  "like.withinHigh": "Usually Grabbed within 1 hour",
  "like.above": "Usually Grabbed quickly",

  "unit.min": "{n} min",
  "unit.hour": "{h} h",
  "unit.hourMin": "{h} h {m} min",
};

const DICT: Record<Lang, Record<MsgKey, string>> = { zh, en };

export function makeI18n(lang: Lang) {
  const dict = DICT[lang];
  const locale = lang === "en" ? "en-NZ" : "zh-CN";
  const nf = new Intl.NumberFormat(locale, { style: "currency", currency: "NZD" });
  const nfWhole = new Intl.NumberFormat(locale, { style: "currency", currency: "NZD", minimumFractionDigits: 0, maximumFractionDigits: 0 });
  const dtf = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const tf = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

  const t = (key: MsgKey, vars?: Record<string, string | number>) => {
    const s = dict[key] ?? key;
    return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s;
  };

  return {
    lang,
    locale,
    t,
    money: (cents: number | null | undefined) => (cents == null ? "—" : nf.format(cents / 100)),
    /** 整数金额不显示小数，如 $60 */
    moneyShort: (cents: number) => (cents % 100 === 0 ? nfWhole : nf).format(cents / 100),
    dateTime: (d: Date) => dtf.format(d),
    time: (d: Date) => tf.format(d),
    duration: (min: number) => {
      const h = Math.floor(min / 60);
      const m = min % 60;
      if (h === 0) return t("unit.min", { n: m });
      return m === 0 ? t("unit.hour", { h }) : t("unit.hourMin", { h, m });
    },
  };
}

export type I18n = ReturnType<typeof makeI18n>;

/** 从 URL 读取 ?lang=zh|en（默认中文）。 */
export function useI18n(): I18n {
  const [params] = useSearchParams();
  const lang: Lang = params.get("lang") === "en" ? "en" : "zh";
  return useMemo(() => makeI18n(lang), [lang]);
}
