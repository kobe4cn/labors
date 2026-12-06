// PROTOTYPE — 一次性代码，不要合入 main。
// Requester 发布 Job 页面的内存假数据与计算。没有后端、没有持久化。

export type CategoryId =
  | "delivery"
  | "moving"
  | "cleaning"
  | "handyman"
  | "plumbing"
  | "electrical";

export type EquipmentId = "car" | "ute" | "van" | "trailer";

export type Category = {
  id: CategoryId;
  name: string;
  blurb: string;
  isDelivery: boolean;
  retentionPct: number; // 0–100
  warrantyDays: number; // 0 = 无质保期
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
  descriptionTemplate: string;
  defaultEquipment?: EquipmentId[];
};

export const EQUIPMENT: { id: EquipmentId; name: string; guideBumpCents: number }[] = [
  { id: "car", name: "轿车", guideBumpCents: 0 },
  { id: "ute", name: "Ute", guideBumpCents: 2000 },
  { id: "van", name: "厢式货车", guideBumpCents: 3500 },
  { id: "trailer", name: "Trailer", guideBumpCents: 2500 },
];

export const CATEGORIES: Category[] = [
  {
    id: "delivery",
    name: "送货",
    blurb: "从门店取货送到工地或住址",
    isDelivery: true,
    retentionPct: 0,
    warrantyDays: 0,
    callOutFeeCents: 3000,
    minPhotos: 2,
    priceGuide: { lowCents: 6000, medianCents: 8500, highCents: 14000, dealCount: 412, basis: "history" },
    descriptionTemplate:
      "货物：\n件数 / 大致尺寸：\n大致重量：\n送达后放置位置（无人签收可放在）：",
    defaultEquipment: ["ute"],
  },
  {
    id: "moving",
    name: "搬运",
    blurb: "家具、家电、杂物搬运",
    isDelivery: false,
    retentionPct: 0,
    warrantyDays: 0,
    callOutFeeCents: 4000,
    minPhotos: 2,
    priceGuide: { lowCents: 12000, medianCents: 18000, highCents: 26000, dealCount: 138, basis: "history" },
    descriptionTemplate: "要搬的物品：\n楼层 / 有无电梯：\n预计需要几个人：",
  },
  {
    id: "cleaning",
    name: "清洗",
    blurb: "退租清洁、高压冲洗、窗户",
    isDelivery: false,
    retentionPct: 10,
    warrantyDays: 30,
    callOutFeeCents: 3500,
    minPhotos: 4,
    priceGuide: { lowCents: 9000, medianCents: 13000, highCents: 18000, dealCount: 96, basis: "mixed" },
    descriptionTemplate: "清洗范围（房间数 / 面积）：\n特殊要求：\n是否需要自带清洁用品：",
  },
  {
    id: "handyman",
    name: "一般维修",
    blurb: "挂架、修门、补墙、组装",
    isDelivery: false,
    retentionPct: 10,
    warrantyDays: 30,
    callOutFeeCents: 4500,
    minPhotos: 4,
    priceGuide: { lowCents: 8000, medianCents: 12000, highCents: 20000, dealCount: 57, basis: "mixed" },
    descriptionTemplate: "问题描述：\n位置：\n现场是否已有材料：",
  },
  {
    id: "plumbing",
    name: "水",
    blurb: "持牌水管工：漏水、热水器、龙头",
    isDelivery: false,
    retentionPct: 10,
    warrantyDays: 90,
    callOutFeeCents: 8000,
    minPhotos: 4,
    priceGuide: { lowCents: 15000, medianCents: 22000, highCents: 32000, dealCount: 9, basis: "guide-only" },
    descriptionTemplate: "问题描述：\n漏水位置 / 设备型号：\n总阀位置：",
  },
  {
    id: "electrical",
    name: "电",
    blurb: "持牌电工：插座、灯具、配电",
    isDelivery: false,
    retentionPct: 10,
    warrantyDays: 90,
    callOutFeeCents: 8500,
    minPhotos: 4,
    priceGuide: { lowCents: 16000, medianCents: 24000, highCents: 35000, dealCount: 21, basis: "mixed" },
    descriptionTemplate: "需要做的电工活：\n数量：\n配电箱位置：",
  },
];

export type RequesterIdentity = {
  id: string;
  label: string;
  kind: "individual" | "member";
  organizationName?: string;
  paymentMethod: string;
  paymentOwner: string;
  favoriteWorkers: { name: string; tier: string; rating: number }[];
};

export const IDENTITIES: RequesterIdentity[] = [
  {
    id: "aroha",
    label: "Aroha（个人业主）",
    kind: "individual",
    paymentMethod: "Visa •••• 4242",
    paymentOwner: "Aroha 本人",
    favoriteWorkers: [],
  },
  {
    id: "wei",
    label: "Wei Zhang（Kauri Building Supplies 的 Member）",
    kind: "member",
    organizationName: "Kauri Building Supplies",
    paymentMethod: "Mastercard •••• 8810（Organization 共享）",
    paymentOwner: "Kauri Building Supplies",
    favoriteWorkers: [
      { name: "Tama R.", tier: "资深", rating: 4.9 },
      { name: "李师傅", tier: "熟练", rating: 4.7 },
      { name: "Sione F.", tier: "资深", rating: 4.8 },
    ],
  },
];

// Operator 可配置参数（初始值）
export const CONFIG = {
  favoriteExclusiveMinutes: 30,
  priorityWindowMinutes: 10,
  autoAcceptanceHours: 72,
  serviceFeePct: 2.9,
  serviceFeeFixedCents: 30,
};

// 原型里的"现在"，固定以避免 SSR/CSR 不一致
export const NOW = "2026-12-07T09:00";

export type PostJobForm = {
  identityId: string;
  categoryId: CategoryId | null;
  description: string;
  address: string; // 送货类时为送达地址
  pickupAddress: string;
  pickupReference: string;
  equipment: EquipmentId[];
  timeStart: string;
  timeEnd: string;
  priceDollars: string;
  favoritesFirst: boolean;
};

export function initialForm(identityId: string): PostJobForm {
  return {
    identityId,
    categoryId: null,
    description: "",
    address: "",
    pickupAddress: "",
    pickupReference: "",
    equipment: [],
    timeStart: "2026-12-08T08:00",
    timeEnd: "2026-12-08T12:00",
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

export type PricePosition =
  | { kind: "empty" }
  | { kind: "far-below"; pctBelowLow: number }
  | { kind: "below"; pctBelowLow: number }
  | { kind: "within-low" } // 区间内、低于中位
  | { kind: "within-high" } // 区间内、高于中位
  | { kind: "above"; pctAboveHigh: number };

export function parseCents(dollars: string): number | null {
  const n = Number(dollars.replace(/[^0-9.]/g, ""));
  if (!dollars.trim() || !Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}

export function pricePosition(priceCents: number | null, g: { lowCents: number; medianCents: number; highCents: number }): PricePosition {
  if (priceCents == null) return { kind: "empty" };
  if (priceCents < g.lowCents) {
    const pct = Math.round(((g.lowCents - priceCents) / g.lowCents) * 100);
    return pct >= 25 ? { kind: "far-below", pctBelowLow: pct } : { kind: "below", pctBelowLow: pct };
  }
  if (priceCents > g.highCents)
    return { kind: "above", pctAboveHigh: Math.round(((priceCents - g.highCents) / g.highCents) * 100) };
  return priceCents < g.medianCents ? { kind: "within-low" } : { kind: "within-high" };
}

export const POSITION_LABEL: Record<PricePosition["kind"], string> = {
  empty: "未出价",
  "far-below": "明显低于区间",
  below: "低于区间",
  "within-low": "区间内（低于中位）",
  "within-high": "区间内（高于中位）",
  above: "高于区间",
};

// 假的"被 Grab 可能性"，只用于方案 C 的结果导向提示
export function grabLikelihood(pos: PricePosition): { label: string; score: number } {
  switch (pos.kind) {
    case "empty":
      return { label: "—", score: 0 };
    case "far-below":
      return { label: "很可能无人 Grab", score: 10 };
    case "below":
      return { label: "可能要等较久", score: 35 };
    case "within-low":
      return { label: "通常数小时内被 Grab", score: 65 };
    case "within-high":
      return { label: "通常 1 小时内被 Grab", score: 85 };
    case "above":
      return { label: "通常很快被 Grab", score: 95 };
  }
}

export function serviceFeeCents(priceCents: number) {
  return Math.round((priceCents * CONFIG.serviceFeePct) / 100) + CONFIG.serviceFeeFixedCents;
}

export function money(cents: number | null | undefined) {
  if (cents == null) return "—";
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const d = Math.floor(abs / 100).toLocaleString("en-NZ");
  const c = String(abs % 100).padStart(2, "0");
  return `${sign}$${d}.${c}`;
}

function minutesBetween(a: string, b: string) {
  return Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60000);
}

export function fmtTime(s: string) {
  if (!s) return "—";
  const [d, t] = s.split("T");
  const [, m, day] = d.split("-");
  return `${Number(m)}月${Number(day)}日 ${t}`;
}

export function addMinutes(s: string, mins: number) {
  // 只做原型展示：以本地时间解析再格式化
  const d = new Date(new Date(s).getTime() + mins * 60000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export type OpeningStage = { key: "favorite" | "priority" | "public"; name: string; from: string; to: string | null; skipped?: string };

export function openingSchedule(form: PostJobForm, identity: RequesterIdentity): OpeningStage[] {
  const hasFav = identity.favoriteWorkers.length > 0;
  const useFav = hasFav && form.favoritesFirst;
  const t0 = NOW;
  const t1 = useFav ? addMinutes(t0, CONFIG.favoriteExclusiveMinutes) : t0;
  const t2 = addMinutes(t1, CONFIG.priorityWindowMinutes);
  return [
    {
      key: "favorite",
      name: "Favorite 专属期",
      from: t0,
      to: useFav ? t1 : null,
      skipped: !hasFav ? "你还没有 Favorite，跳过" : !form.favoritesFirst ? "你选择不先开放给 Favorite，跳过" : undefined,
    },
    { key: "priority", name: "Priority Window（资深 / 认证 Tier）", from: t1, to: t2 },
    { key: "public", name: "公开 Grab", from: t2, to: form.timeStart || null },
  ];
}

export function compute(form: PostJobForm) {
  const identity = getIdentity(form.identityId);
  const category = getCategory(form.categoryId);
  const priceCents = parseCents(form.priceDollars);
  const guide = category ? priceGuideFor(category, form.equipment) : null;
  const position = guide ? pricePosition(priceCents, guide) : ({ kind: "empty" } as PricePosition);
  const feeCents = priceCents != null ? serviceFeeCents(priceCents) : null;
  const totalCents = priceCents != null && feeCents != null ? priceCents + feeCents : null;
  const retentionCents =
    priceCents != null && category ? Math.round((priceCents * category.retentionPct) / 100) : null;
  const schedule = openingSchedule(form, identity);
  const publicAt = schedule[2].from;
  const minutesUntilStart = form.timeStart ? minutesBetween(NOW, form.timeStart) : null;
  const minutesUntilPublic = minutesBetween(NOW, publicAt);

  const missing: string[] = [];
  if (!category) missing.push("Category");
  if (!form.description.trim()) missing.push("工作描述");
  if (!form.address.trim()) missing.push(category?.isDelivery ? "送达地址" : "地址");
  if (category?.isDelivery) {
    if (!form.pickupAddress.trim()) missing.push("取货地址");
    if (!form.pickupReference.trim()) missing.push("Pickup Reference");
    if (form.equipment.length === 0) missing.push("所需 Equipment");
  }
  if (!form.timeStart || !form.timeEnd) missing.push("Time Window");
  else if (form.timeEnd <= form.timeStart) missing.push("Time Window（截止须晚于开始）");
  if (priceCents == null) missing.push("一口价");

  return {
    identity,
    category,
    priceCents,
    guide,
    position,
    feeCents,
    totalCents,
    retentionCents,
    workerOnAcceptanceCents: priceCents != null && retentionCents != null ? priceCents - retentionCents : null,
    schedule,
    minutesUntilStart,
    minutesUntilPublic,
    timeWindowTooSoon: minutesUntilStart != null && minutesUntilStart < minutesUntilPublic + 60,
    missing,
    canPublish: missing.length === 0,
  };
}

export type Computed = ReturnType<typeof compute>;

// 假的机器翻译：只做示意
export function fakeTranslate(text: string) {
  if (!text.trim()) return { sourceLang: null as string | null, target: "" };
  const isCjk = /[一-鿿]/.test(text);
  return isCjk
    ? { sourceLang: "简体中文", target: `[EN 机器翻译示意] ${text.slice(0, 80)}${text.length > 80 ? "…" : ""}` }
    : { sourceLang: "English", target: `[简体中文 机器翻译示意] ${text.slice(0, 80)}${text.length > 80 ? "…" : ""}` };
}
