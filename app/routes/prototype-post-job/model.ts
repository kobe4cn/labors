// PROTOTYPE — 一次性代码，不要合入 main。
// Requester 发布 Job 页面的内存假数据与计算。没有后端、没有持久化。
// 面向用户的文字全部在 ./i18n.ts；这里只放结构化数据和规则计算。
// 规则来源：GitHub issue #1（Spec）与 docs/adr/0004（不扣 Retention，平台出资提供 Guarantee）。
import type { MsgKey } from "./i18n";

export type CategoryId = "delivery" | "moving" | "cleaning" | "handyman" | "plumbing" | "electrical";

export type EquipmentId = "car" | "ute" | "van" | "trailer";

export type Category = {
  id: CategoryId;
  isDelivery: boolean;
  licensed: boolean;
  warrantyDays: number; // 0 = 无质保期（签收即结束）
  callOutFeeCents: number;
  minPhotos: number;
  // Price Guide：历史成交价 + Operator 指导价
  priceGuide: {
    lowCents: number;
    medianCents: number;
    highCents: number;
    dealCount: number; // 近 90 天同类成交单数
    basis: "history" | "mixed" | "guide-only";
  };
  defaultEquipment?: EquipmentId[];
};

export const EQUIPMENT: { id: EquipmentId; guideBumpCents: number }[] = [
  { id: "car", guideBumpCents: 0 },
  { id: "ute", guideBumpCents: 2000 },
  { id: "van", guideBumpCents: 3500 },
  { id: "trailer", guideBumpCents: 2500 },
];

// 质保期（Spec · Category 参数）：送货 0、搬运 7、清洗 7、一般维修 30、持牌水 / 电 90 天
export const CATEGORIES: Category[] = [
  {
    id: "delivery",
    isDelivery: true,
    licensed: false,
    warrantyDays: 0,
    callOutFeeCents: 3000,
    minPhotos: 2,
    priceGuide: { lowCents: 6000, medianCents: 8500, highCents: 14000, dealCount: 412, basis: "history" },
    defaultEquipment: ["ute"],
  },
  {
    id: "moving",
    isDelivery: false,
    licensed: false,
    warrantyDays: 7,
    callOutFeeCents: 4000,
    minPhotos: 2,
    priceGuide: { lowCents: 12000, medianCents: 18000, highCents: 26000, dealCount: 138, basis: "history" },
  },
  {
    id: "cleaning",
    isDelivery: false,
    licensed: false,
    warrantyDays: 7,
    callOutFeeCents: 3500,
    minPhotos: 4,
    priceGuide: { lowCents: 9000, medianCents: 13000, highCents: 18000, dealCount: 96, basis: "mixed" },
  },
  {
    id: "handyman",
    isDelivery: false,
    licensed: false,
    warrantyDays: 30,
    callOutFeeCents: 4500,
    minPhotos: 4,
    priceGuide: { lowCents: 8000, medianCents: 12000, highCents: 20000, dealCount: 57, basis: "mixed" },
  },
  {
    id: "plumbing",
    isDelivery: false,
    licensed: true,
    warrantyDays: 90,
    callOutFeeCents: 8000,
    minPhotos: 4,
    priceGuide: { lowCents: 15000, medianCents: 22000, highCents: 32000, dealCount: 9, basis: "guide-only" },
  },
  {
    id: "electrical",
    isDelivery: false,
    licensed: true,
    warrantyDays: 90,
    callOutFeeCents: 8500,
    minPhotos: 4,
    priceGuide: { lowCents: 16000, medianCents: 24000, highCents: 35000, dealCount: 21, basis: "mixed" },
  },
];

export type Tier = "newcomer" | "skilled" | "senior" | "certified";

export type RequesterIdentity = {
  id: "aroha" | "wei";
  kind: "individual" | "member";
  personName: string; // 人名不翻译
  organizationName?: string; // 公司名不翻译
  card: { brand: string; last4: string };
  favoriteWorkers: { name: string; tier: Tier; rating: number }[];
};

export const IDENTITIES: RequesterIdentity[] = [
  {
    id: "aroha",
    kind: "individual",
    personName: "Aroha Ngata",
    card: { brand: "Visa", last4: "4242" },
    favoriteWorkers: [],
  },
  {
    id: "wei",
    kind: "member",
    personName: "Wei Zhang",
    organizationName: "Kauri Building Supplies",
    card: { brand: "Mastercard", last4: "8810" },
    favoriteWorkers: [
      { name: "Tama R.", tier: "senior", rating: 4.9 },
      { name: "Li Wei", tier: "skilled", rating: 4.7 },
      { name: "Sione F.", tier: "senior", rating: 4.8 },
    ],
  },
];

// Operator 可配置参数（初始值，见 Spec）
export const CONFIG = {
  favoriteExclusiveMinutes: 30,
  priorityWindowMinutes: 10,
  publicDirectlyUnderMinutes: 60, // 距 Time Window 开始不足 1 小时直接公开
  autoAcceptanceHours: 72,
  serviceFeeBps: 500, // 5%
  serviceFeeFixedCents: 30, // + $0.30
  maxDaysAhead: 60, // Time Window 开始最晚为发布后 60 天
};

export type PostJobForm = {
  identityId: string;
  categoryId: CategoryId | null;
  description: string;
  address: string; // 送货类时为送达地址
  pickupAddress: string;
  pickupReference: string;
  equipment: EquipmentId[];
  timeStart: string; // datetime-local 值（本地时间 YYYY-MM-DDTHH:mm）
  timeEnd: string;
  priceDollars: string;
  favoritesFirst: boolean;
};

// ---- 时间工具（全部按浏览器本地时间） ----

const pad = (n: number) => String(n).padStart(2, "0");

export function toLocalInput(d: Date) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseLocal(s: string): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function addMinutes(d: Date, mins: number) {
  return new Date(d.getTime() + mins * 60000);
}

export function minutesBetween(a: Date, b: Date) {
  return Math.floor((b.getTime() - a.getTime()) / 60000);
}

/** 明天 hh:00 */
export function tomorrowAt(now: Date, hour: number) {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(hour, 0, 0, 0);
  return d;
}

export function initialForm(identityId: string, now: Date): PostJobForm {
  return {
    identityId,
    categoryId: null,
    description: "",
    address: "",
    pickupAddress: "",
    pickupReference: "",
    equipment: [],
    timeStart: toLocalInput(tomorrowAt(now, 8)),
    timeEnd: toLocalInput(tomorrowAt(now, 12)),
    priceDollars: "",
    favoritesFirst: true,
  };
}

export function getCategory(id: CategoryId | null) {
  return CATEGORIES.find((c) => c.id === id) ?? null;
}

export function getIdentity(id: string) {
  return IDENTITIES.find((i) => i.id === id) ?? IDENTITIES[0];
}

// ---- Price Guide ----

// 送货类按所需 Equipment 上调区间（取最大的一项）
export function priceGuideFor(category: Category, equipment: EquipmentId[]) {
  const bump = category.isDelivery
    ? Math.max(0, ...equipment.map((e) => EQUIPMENT.find((x) => x.id === e)?.guideBumpCents ?? 0))
    : 0;
  const g = category.priceGuide;
  return {
    ...g,
    lowCents: g.lowCents + bump,
    medianCents: g.medianCents + bump,
    highCents: g.highCents + bump,
    bumpCents: bump,
  };
}

export type PriceGuide = ReturnType<typeof priceGuideFor>;

export type PricePosition =
  | { kind: "empty" }
  | { kind: "far-below"; pctBelowLow: number }
  | { kind: "below"; pctBelowLow: number }
  | { kind: "within-low" } // 区间内、低于中位
  | { kind: "within-high" } // 区间内、不低于中位
  | { kind: "above"; pctAboveHigh: number };

export function parseCents(dollars: string): number | null {
  if (!dollars.trim()) return null;
  if (!/^\s*\$?\s*\d+(\.\d{0,2})?\s*$/.test(dollars)) return NaN;
  const n = Number(dollars.replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n) || n <= 0) return NaN;
  return Math.round(n * 100);
}

export function pricePosition(priceCents: number | null, g: { lowCents: number; medianCents: number; highCents: number }): PricePosition {
  if (priceCents == null) return { kind: "empty" };
  if (priceCents < g.lowCents) {
    // 向上取整，避免 $59.99 显示"低 0%"
    const pct = Math.max(1, Math.ceil(((g.lowCents - priceCents) / g.lowCents) * 100));
    return pct >= 25 ? { kind: "far-below", pctBelowLow: pct } : { kind: "below", pctBelowLow: pct };
  }
  if (priceCents > g.highCents)
    return { kind: "above", pctAboveHigh: Math.max(1, Math.round(((priceCents - g.highCents) / g.highCents) * 100)) };
  return priceCents < g.medianCents ? { kind: "within-low" } : { kind: "within-high" };
}

export function isLowPosition(p: PricePosition) {
  return p.kind === "below" || p.kind === "far-below";
}

// 假的"被 Grab 可能性"，只用于方案 C 的结果导向提示
export function grabLikelihood(pos: PricePosition): { key: MsgKey; score: number } {
  switch (pos.kind) {
    case "empty":
      return { key: "like.empty", score: 0 };
    case "far-below":
      return { key: "like.farBelow", score: 10 };
    case "below":
      return { key: "like.below", score: 35 };
    case "within-low":
      return { key: "like.withinLow", score: 65 };
    case "within-high":
      return { key: "like.withinHigh", score: 85 };
    case "above":
      return { key: "like.above", score: 95 };
  }
}

// ---- 金额 ----

/** Service Fee = 5% + $0.30（整数分，四舍五入到分）。例：$200 → $10.30 */
export function serviceFeeCents(priceCents: number) {
  return Math.round((priceCents * CONFIG.serviceFeeBps) / 10000) + CONFIG.serviceFeeFixedCents;
}

// ---- 开放阶段 ----

export type StageKey = "favorite" | "priority" | "public";
export type SkipReason = "noFavorites" | "optedOut" | "underOneHour";

export type OpeningStage = {
  key: StageKey;
  from: Date;
  to: Date | null;
  minutes: number | null;
  skipped?: SkipReason;
};

export type OpeningSchedule = {
  stages: OpeningStage[];
  publicAt: Date;
  minutesUntilPublic: number;
  compressed: boolean; // 不足两阶段总时长，按比例压缩
  directPublic: boolean; // 不足 1 小时，直接公开
};

/**
 * Favorite 专属期 30 分钟 → Priority Window 10 分钟 → 公开。
 * 没有 Favorite（或选择不先开放）时跳过 Favorite 专属期。
 * 距 Time Window 开始不足 1 小时：直接公开；
 * 不足两阶段总时长：按比例压缩各阶段（默认参数下 40 分钟 < 1 小时，此分支只在 Operator 调大阶段时长后出现）。
 */
export function openingSchedule(form: PostJobForm, identity: RequesterIdentity, now: Date): OpeningSchedule {
  const hasFav = identity.favoriteWorkers.length > 0;
  const useFav = hasFav && form.favoritesFirst;
  const start = parseLocal(form.timeStart);
  const remaining = start ? minutesBetween(now, start) : null;

  let favMin = useFav ? CONFIG.favoriteExclusiveMinutes : 0;
  let prioMin = CONFIG.priorityWindowMinutes;
  let compressed = false;
  const directPublic = remaining != null && remaining < CONFIG.publicDirectlyUnderMinutes;

  if (directPublic) {
    favMin = 0;
    prioMin = 0;
  } else if (remaining != null && remaining < favMin + prioMin) {
    const factor = remaining / (favMin + prioMin);
    favMin = Math.floor(favMin * factor);
    prioMin = Math.floor(prioMin * factor);
    compressed = true;
  }

  const t1 = addMinutes(now, favMin);
  const t2 = addMinutes(t1, prioMin);
  const favSkip: SkipReason | undefined = !hasFav
    ? "noFavorites"
    : !form.favoritesFirst
      ? "optedOut"
      : directPublic
        ? "underOneHour"
        : undefined;

  return {
    stages: [
      { key: "favorite", from: now, to: favSkip ? null : t1, minutes: favSkip ? null : favMin, skipped: favSkip },
      {
        key: "priority",
        from: t1,
        to: directPublic ? null : t2,
        minutes: directPublic ? null : prioMin,
        skipped: directPublic ? "underOneHour" : undefined,
      },
      { key: "public", from: t2, to: start, minutes: null },
    ],
    publicAt: t2,
    minutesUntilPublic: minutesBetween(now, t2),
    compressed,
    directPublic,
  };
}

// ---- 表单校验与汇总 ----

export type FieldName =
  | "category"
  | "description"
  | "pickupAddress"
  | "pickupReference"
  | "equipment"
  | "address"
  | "timeStart"
  | "timeEnd"
  | "price";

export function compute(form: PostJobForm, now: Date) {
  const identity = getIdentity(form.identityId);
  const category = getCategory(form.categoryId);
  const parsed = parseCents(form.priceDollars);
  const priceCents = parsed != null && !Number.isNaN(parsed) ? parsed : null;
  const guide = category ? priceGuideFor(category, form.equipment) : null;
  const position: PricePosition = guide ? pricePosition(priceCents, guide) : { kind: "empty" };
  const feeCents = priceCents != null ? serviceFeeCents(priceCents) : null;
  const totalCents = priceCents != null && feeCents != null ? priceCents + feeCents : null;
  const schedule = openingSchedule(form, identity, now);

  const start = parseLocal(form.timeStart);
  const end = parseLocal(form.timeEnd);
  const latestStart = new Date(now);
  latestStart.setDate(latestStart.getDate() + CONFIG.maxDaysAhead);

  const errors: Partial<Record<FieldName, MsgKey>> = {};
  if (!category) errors.category = "err.categoryRequired";
  if (!form.description.trim()) errors.description = "err.descriptionRequired";
  if (category?.isDelivery) {
    if (!form.pickupAddress.trim()) errors.pickupAddress = "err.pickupAddressRequired";
    if (!form.pickupReference.trim()) errors.pickupReference = "err.pickupReferenceRequired";
    if (form.equipment.length === 0) errors.equipment = "err.equipmentRequired";
  }
  if (!form.address.trim()) errors.address = category?.isDelivery ? "err.dropoffRequired" : "err.addressRequired";
  if (!start) errors.timeStart = "err.startRequired";
  else if (start.getTime() <= now.getTime()) errors.timeStart = "err.startPast";
  else if (start.getTime() > latestStart.getTime()) errors.timeStart = "err.startTooLate";
  if (!end) errors.timeEnd = "err.endRequired";
  else if (start && end.getTime() <= start.getTime()) errors.timeEnd = "err.endBeforeStart";
  if (parsed == null) errors.price = "err.priceRequired";
  else if (Number.isNaN(parsed)) errors.price = "err.priceInvalid";

  const missing = (Object.keys(errors) as FieldName[]).map((f) => FIELD_LABEL[f]);

  return {
    now,
    identity,
    category,
    priceCents,
    guide,
    position,
    isLow: isLowPosition(position),
    feeCents,
    totalCents,
    schedule,
    latestStart,
    errors,
    missing,
    canPublish: missing.length === 0,
  };
}

export const FIELD_LABEL: Record<FieldName, MsgKey> = {
  category: "field.category",
  description: "field.description",
  pickupAddress: "field.pickupAddress",
  pickupReference: "field.pickupReference",
  equipment: "field.equipment",
  address: "field.address",
  timeStart: "field.timeStart",
  timeEnd: "field.timeEnd",
  price: "field.price",
};

export type Computed = ReturnType<typeof compute>;

// 假的机器翻译：只做示意。中文原文 → 英文译文，其他 → 中文译文
export function fakeTranslate(text: string) {
  if (!text.trim()) return null;
  const isCjk = /[一-鿿]/.test(text);
  const excerpt = `${text.slice(0, 80)}${text.length > 80 ? "…" : ""}`;
  return { source: (isCjk ? "zh" : "en") as "zh" | "en", target: (isCjk ? "en" : "zh") as "zh" | "en", excerpt };
}
