// PROTOTYPE — 一次性代码，用于回答「Worker 在手机上浏览 Job、查看详情并 Grab 时界面应该是什么样」。
// 全部是内存假数据和简化规则，不要在生产代码中引用。
// 规则依据：GitHub issue #1「Job 可见性与 Grab 规则」与 ADR 0004（不扣 Retention，Acceptance 后全额到手）。
// 这里只产出结构化结果（原因代码 + 参数），界面文案由 i18n.ts 负责。
import type { Lang } from "./i18n";

export type { Lang };
export type L10n = Record<Lang, string>;
export type TierKey = "new" | "skilled" | "senior" | "certified";
export type CategoryKey = "delivery" | "moving" | "cleaning" | "handyman" | "plumbing" | "electrical";
export type EquipmentKey = "car" | "ute" | "van" | "trailer";
export type CredentialKey = "licensedElectrician" | "licensedPlumber";
export type PhaseKey = "favorite" | "priority" | "public";
export type JobStatus = "open" | "mine" | "taken";

export const TIERS: Record<TierKey, { priorityAccess: boolean; maxAssignments: number }> = {
  new: { priorityAccess: false, maxAssignments: 2 },
  skilled: { priorityAccess: false, maxAssignments: 4 },
  senior: { priorityAccess: true, maxAssignments: 8 },
  certified: { priorityAccess: true, maxAssignments: 8 }, // spec 未给出认证 Tier 的上限，原型按资深处理
};

// 质保期（天）：送货 0、搬运/清洗 7、一般维修 30、持牌水/电 90。不再有 Retention。
export const CATEGORIES: Record<CategoryKey, { name: L10n; warrantyDays: number }> = {
  delivery: { name: { zh: "送货", en: "Delivery" }, warrantyDays: 0 },
  moving: { name: { zh: "搬运", en: "Moving" }, warrantyDays: 7 },
  cleaning: { name: { zh: "清洗", en: "Cleaning" }, warrantyDays: 7 },
  handyman: { name: { zh: "一般维修", en: "General repair" }, warrantyDays: 30 },
  plumbing: { name: { zh: "水", en: "Plumbing" }, warrantyDays: 90 },
  electrical: { name: { zh: "电", en: "Electrical" }, warrantyDays: 90 },
};

export const EQUIPMENT: Record<EquipmentKey, L10n> = {
  car: { zh: "轿车", en: "Car" },
  ute: { zh: "Ute", en: "Ute" },
  van: { zh: "厢式货车", en: "Van" },
  trailer: { zh: "Trailer", en: "Trailer" },
};

export const CREDENTIALS: Record<CredentialKey, L10n> = {
  licensedElectrician: { zh: "持牌电工", en: "Licensed electrician" },
  licensedPlumber: { zh: "持牌水管工", en: "Licensed plumber" },
};

export const PHASES: Record<PhaseKey, { minutes: number }> = {
  favorite: { minutes: 30 },
  priority: { minutes: 10 },
  public: { minutes: Infinity },
};

export type Requester = {
  id: string;
  name: string; // Organization 只显示企业名称，不显示 Member
  kind: "organization" | "individual";
  rating: number; // Organization 为整体评分
  hasFavorites: boolean; // 没有任何 Favorite 时跳过 Favorite 专属期
  riskFlag?: L10n;
  phone: string; // 个人 Requester 的电话，Grab 后可见
};

export const REQUESTERS: Record<string, Requester> = {
  r1: { id: "r1", name: "PlaceMakers Albany", kind: "organization", rating: 4.8, hasFavorites: true, phone: "09 415 0000" },
  r2: { id: "r2", name: "Harbour Property Management", kind: "organization", rating: 4.5, hasFavorites: true, phone: "09 486 1111" },
  r3: { id: "r3", name: "Linda C.", kind: "individual", rating: 4.9, hasFavorites: false, phone: "021 555 0303" },
  r4: {
    id: "r4",
    name: "Mike T.",
    kind: "individual",
    rating: 3.9,
    hasFavorites: false,
    riskFlag: { zh: "近 90 天有 2 次争议", en: "2 Disputes in the last 90 days" },
    phone: "027 555 0404",
  },
  r5: { id: "r5", name: "Kiwi Build Supplies", kind: "organization", rating: 4.6, hasFavorites: false, phone: "09 444 5555" },
};

export type Job = {
  id: string;
  requesterId: string;
  siteContact?: { name: string; role: L10n; phone: string }; // Organization 的现场联系人，Grab 后可见
  category: CategoryKey;
  priceCents: number; // Job 价格 = Worker 在 Acceptance 后全额到手的金额
  suburb: string;
  exactAddress: string; // Grab 之后才显示
  distanceKm: number;
  mapX: number; // 0..100 假地图坐标
  mapY: number;
  timeWindow: L10n;
  publishedMinAgo: number;
  equipment: EquipmentKey[];
  credentials: CredentialKey[];
  originalLang: Lang;
  title: L10n;
  description: L10n;
  delivery?: {
    pickupSuburb: string;
    dropoffSuburb: string;
    pickupReference: string; // Grab 之后才显示
    load: L10n;
  };
  overlapsExistingAssignment?: boolean;
  contested?: boolean; // 模拟：别人总是先抢到
};

export const JOBS: Job[] = [
  {
    id: "j1",
    requesterId: "r1",
    siteContact: { name: "Tom", role: { zh: "Albany 货场", en: "Albany yard" }, phone: "021 415 0001" },
    category: "delivery",
    priceCents: 8500,
    suburb: "Albany",
    exactAddress: "PlaceMakers Albany, 7 Corinthian Dr → 24 Gills Rd, Albany Heights",
    distanceKm: 2.1,
    mapX: 48, mapY: 40,
    timeWindow: { zh: "今天 13:00–17:00", en: "Today 13:00–17:00" },
    publishedMinAgo: 12,
    equipment: ["ute"],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Deliver 12 sheets of GIB board",
      zh: "运送 12 张 GIB 石膏板",
    },
    description: {
      en: "12 × 2.4m GIB board, approx 180kg. Customer will help unload. Please strap securely, rain expected.",
      zh: "12 张 2.4 米 GIB 石膏板，约 180 公斤。客户会帮忙卸货。预计有雨，请绑牢。",
    },
    delivery: { pickupSuburb: "Albany", dropoffSuburb: "Albany Heights", pickupReference: "PM-ALB-448120", load: { zh: "2.4m × 1.2m，约 180kg", en: "2.4m × 1.2m, approx 180kg" } },
  },
  {
    id: "j2",
    requesterId: "r2",
    siteContact: { name: "Aroha", role: { zh: "物业经理", en: "property manager" }, phone: "021 486 1102" },
    category: "moving",
    priceCents: 22000,
    suburb: "Browns Bay",
    exactAddress: "3/18 Clyde Rd, Browns Bay",
    distanceKm: 6.4,
    mapX: 70, mapY: 28,
    timeWindow: { zh: "明天 09:00–12:00", en: "Tomorrow 09:00–12:00" },
    publishedMinAgo: 34,
    equipment: ["trailer"],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Move tenant's furniture to storage",
      zh: "把租客家具搬到仓库",
    },
    description: {
      en: "2-seater sofa, queen bed, 8 boxes. Ground floor, easy access. Storage unit is 4km away in Rosedale.",
      zh: "双人沙发、Queen 床、8 个箱子。一楼，进出方便。仓库在 4 公里外的 Rosedale。",
    },
  },
  {
    id: "j3",
    requesterId: "r3",
    category: "cleaning",
    priceCents: 18000,
    suburb: "Northcross",
    exactAddress: "56 Glenvar Rd, Northcross",
    distanceKm: 4.8,
    mapX: 60, mapY: 58,
    timeWindow: { zh: "周六 10:00–15:00", en: "Sat 10:00–15:00" },
    publishedMinAgo: 4,
    equipment: [],
    credentials: [],
    originalLang: "zh",
    title: {
      en: "End-of-tenancy clean, 3-bedroom house",
      zh: "三房退租清洁",
    },
    description: {
      en: "3 bedrooms, 2 bathrooms. Needs oven and window cleaning. Cleaning products provided, please bring your own vacuum.",
      zh: "三室两卫，需要清洁烤箱和窗户。清洁剂我们提供，吸尘器请自带。",
    },
  },
  {
    id: "j4",
    requesterId: "r4",
    category: "handyman",
    priceCents: 12000,
    suburb: "Glenfield",
    exactAddress: "9 Kaipatiki Rd, Glenfield",
    distanceKm: 9.5,
    mapX: 30, mapY: 72,
    timeWindow: { zh: "明天 14:00–17:00", en: "Tomorrow 14:00–17:00" },
    publishedMinAgo: 125,
    equipment: [],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Rehang 2 interior doors",
      zh: "重新安装 2 扇室内门",
    },
    description: {
      en: "Two doors dragging on carpet. Need planing and rehanging. Hinges supplied.",
      zh: "两扇门蹭地毯，需要刨边并重新安装。合页已备好。",
    },
  },
  {
    id: "j5",
    requesterId: "r2",
    siteContact: { name: "Aroha", role: { zh: "物业经理", en: "property manager" }, phone: "021 486 1102" },
    category: "plumbing",
    priceCents: 26000,
    suburb: "Mairangi Bay",
    exactAddress: "2/40 Hastings Rd, Mairangi Bay",
    distanceKm: 7.9,
    mapX: 76, mapY: 50,
    timeWindow: { zh: "今天 15:00–18:00", en: "Today 15:00–18:00" },
    publishedMinAgo: 38,
    equipment: [],
    credentials: ["licensedPlumber"],
    originalLang: "en",
    title: {
      en: "Replace leaking hot water cylinder valve",
      zh: "更换漏水的热水缸阀门",
    },
    description: {
      en: "Pressure relief valve dripping constantly. Tenant home all afternoon. Licensed plumber required.",
      zh: "泄压阀一直滴水。租客整个下午都在家。需要持牌水管工。",
    },
  },
  {
    id: "j6",
    requesterId: "r1",
    siteContact: { name: "Sam", role: { zh: "Rosedale 展厅", en: "Rosedale showroom" }, phone: "021 444 0606" },
    category: "electrical",
    priceCents: 34000,
    suburb: "Rosedale",
    exactAddress: "PlaceMakers Rosedale, 12 Triton Dr, Rosedale",
    distanceKm: 3.6,
    mapX: 42, mapY: 60,
    timeWindow: { zh: "周五 08:00–12:00", en: "Fri 08:00–12:00" },
    publishedMinAgo: 90,
    equipment: [],
    credentials: ["licensedElectrician"],
    originalLang: "en",
    title: {
      en: "Install 6 LED downlights in showroom",
      zh: "展厅安装 6 盏 LED 筒灯",
    },
    description: {
      en: "Replace 6 halogen downlights with LED. Fittings supplied. CoC required on completion.",
      zh: "把 6 盏卤素筒灯换成 LED，灯具已备好。完工需出具 CoC。",
    },
  },
  {
    id: "j7",
    requesterId: "r5",
    siteContact: { name: "Raj", role: { zh: "发货部", en: "dispatch" }, phone: "021 444 5507" },
    category: "delivery",
    priceCents: 4500,
    suburb: "Albany",
    exactAddress: "Kiwi Build Supplies, 3 Oteha Valley Rd → 11 Bass Rd, Albany",
    distanceKm: 1.2,
    mapX: 52, mapY: 34,
    timeWindow: { zh: "今天 12:00–14:00", en: "Today 12:00–14:00" },
    publishedMinAgo: 70,
    equipment: ["car"],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Deliver 4 boxes of tiles",
      zh: "运送 4 箱瓷砖",
    },
    description: {
      en: "4 boxes, 20kg each. Fits in a hatchback.",
      zh: "4 箱，每箱 20 公斤。两厢车可以装下。",
    },
    delivery: { pickupSuburb: "Albany", dropoffSuburb: "Albany", pickupReference: "KBS-77310", load: { zh: "4 箱，共约 80kg", en: "4 boxes, approx 80kg total" } },
  },
  {
    id: "j8",
    requesterId: "r1",
    siteContact: { name: "Tom", role: { zh: "Albany 货场", en: "Albany yard" }, phone: "021 415 0001" },
    category: "delivery",
    priceCents: 15000,
    suburb: "Silverdale",
    exactAddress: "PlaceMakers Albany → 88 Wainui Rd, Silverdale",
    distanceKm: 18.0,
    mapX: 22, mapY: 10,
    timeWindow: { zh: "今天 14:00–18:00", en: "Today 14:00–18:00" },
    publishedMinAgo: 55,
    equipment: ["ute", "trailer"],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Deliver decking timber, 4.8m lengths",
      zh: "运送 4.8 米长的铺板木材",
    },
    description: {
      en: "40 lengths of 140×32 decking, 4.8m. Needs Ute plus Trailer. Unload at driveway.",
      zh: "40 根 140×32 铺板，4.8 米长。需要 Ute 加 Trailer。卸在车道上。",
    },
    delivery: { pickupSuburb: "Albany", dropoffSuburb: "Silverdale", pickupReference: "PM-ALB-448377", load: { zh: "4.8m 长料，约 600kg", en: "4.8m lengths, approx 600kg" } },
    contested: true,
  },
  {
    id: "j9",
    requesterId: "r4",
    category: "cleaning",
    priceCents: 9500,
    suburb: "Torbay",
    exactAddress: "21 Beach Rd, Torbay",
    distanceKm: 8.3,
    mapX: 84, mapY: 18,
    timeWindow: { zh: "今天 13:00–16:00", en: "Today 13:00–16:00" },
    publishedMinAgo: 200,
    equipment: [],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Water-blast patio and paths",
      zh: "高压水枪清洗露台和小路",
    },
    description: {
      en: "About 40m² of concrete. Water blaster required, outside tap available.",
      zh: "约 40 平方米水泥地。需要高压水枪，室外有水龙头。",
    },
    overlapsExistingAssignment: true,
  },
  {
    id: "j10",
    requesterId: "r2",
    siteContact: { name: "Aroha", role: { zh: "物业经理", en: "property manager" }, phone: "021 486 1102" },
    category: "handyman",
    priceCents: 30000,
    suburb: "Orewa",
    exactAddress: "5 Hibiscus Coast Hwy, Orewa",
    distanceKm: 31.5,
    mapX: 8, mapY: 4,
    timeWindow: { zh: "下周一 08:00–16:00", en: "Next Mon 08:00–16:00" },
    publishedMinAgo: 300,
    equipment: [],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Fix fence palings and gate latch",
      zh: "修补围栏木条和院门插销",
    },
    description: {
      en: "Around 15 broken palings, timber supplied. Gate latch needs replacing.",
      zh: "约 15 根断掉的围栏木条，木料已备好。院门插销需要更换。",
    },
  },
  {
    id: "j11",
    requesterId: "r2",
    siteContact: { name: "Aroha", role: { zh: "物业经理", en: "property manager" }, phone: "021 486 1102" },
    category: "cleaning",
    priceCents: 14000,
    suburb: "Albany",
    exactAddress: "12/3 Library Ln, Albany",
    distanceKm: 0.8,
    mapX: 50, mapY: 46,
    timeWindow: { zh: "明天 10:00–13:00", en: "Tomorrow 10:00–13:00" },
    publishedMinAgo: 1,
    equipment: [],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Carpet clean, 2-bedroom apartment",
      zh: "两房公寓地毯清洗",
    },
    description: {
      en: "Approx 45m² of carpet. Carpet cleaning machine required. Lift access, visitor parking.",
      zh: "约 45 平方米地毯。需要地毯清洗机。有电梯和访客车位。",
    },
  },
];

export type WorkerState = {
  tier: TierKey;
  reliability: number;
  banned: boolean; // 平台对 Worker 的处罚（Ban），与 Requester 的 Block 不同
  favoriteOf: string[];
  blockedBy: string[];
  equipment: EquipmentKey[];
  credentials: CredentialKey[];
  radiusKm: number;
  categoryFilter: CategoryKey[]; // 空数组 = 全部
  forceFail: boolean; // 下一次 Grab 必定失败
  activeAssignments: number; // 不含原型里新抢到的
};

export const DEFAULT_WORKER: WorkerState = {
  tier: "new",
  reliability: 92,
  banned: false,
  favoriteOf: ["r1"],
  blockedBy: ["r5"],
  equipment: ["car", "ute", "trailer"],
  credentials: [],
  radiusKm: 20,
  categoryFilter: [],
  forceFail: false,
  activeAssignments: 1,
};

export const SERVICE_AREA_BASE = "Albany";

// Reliability 阈值（假设值，spec 未给出）
export const RELIABILITY_WARN = 80;
export const RELIABILITY_RESTRICT = 60;

export function reliabilityLevel(r: number): "ok" | "warn" | "restricted" {
  if (r < RELIABILITY_RESTRICT) return "restricted";
  if (r < RELIABILITY_WARN) return "warn";
  return "ok";
}

export type PhaseInfo = {
  phase: PhaseKey;
  endsInSec: number | null; // 公开阶段为 null
  sequence: { key: PhaseKey; startSec: number; endSec: number | null }[]; // 相对发布时间，已跳过的阶段不在其中
  elapsedSec: number;
};

export function phaseOf(job: Job, simSec: number): PhaseInfo {
  const elapsedSec = job.publishedMinAgo * 60 + simSec;
  const seq: PhaseInfo["sequence"] = [];
  let t = 0;
  if (REQUESTERS[job.requesterId].hasFavorites) {
    seq.push({ key: "favorite", startSec: t, endSec: t + PHASES.favorite.minutes * 60 });
    t += PHASES.favorite.minutes * 60;
  }
  seq.push({ key: "priority", startSec: t, endSec: t + PHASES.priority.minutes * 60 });
  t += PHASES.priority.minutes * 60;
  seq.push({ key: "public", startSec: t, endSec: null });
  const current = seq.find((p) => elapsedSec >= p.startSec && (p.endSec === null || elapsedSec < p.endSec))!;
  return {
    phase: current.key,
    endsInSec: current.endSec === null ? null : current.endSec - elapsedSec,
    sequence: seq,
    elapsedSec,
  };
}

/** 不能 Grab 的原因。同时存在多个时只取优先级最高的一个（见 BLOCKER_PRIORITY）。 */
export type Blocker =
  | { code: "ban" }
  | { code: "credential"; missing: CredentialKey[] }
  | { code: "reliability"; score: number }
  | { code: "cap"; active: number; max: number; tier: TierKey }
  | { code: "overlap" }
  | { code: "phase"; opensInSec: number | null; tier: TierKey };

// spec：Ban > Credential > Reliability > 并发上限 > Tier/开放阶段。
// 时间窗重叠 spec 未排序，原型放在并发上限之后、开放阶段之前。
export const BLOCKER_PRIORITY: Blocker["code"][] = ["ban", "credential", "reliability", "cap", "overlap", "phase"];

export type Warning = { code: "reliabilityWarn"; score: number } | { code: "risk"; text: L10n };

export type HiddenReason =
  | { code: "blocked"; requester: string }
  | { code: "taken" }
  | { code: "area"; km: number; radius: number }
  | { code: "equipment"; missing: EquipmentKey[] }
  | { code: "filter" }
  | { code: "favoriteOnly" };

export type EvaluatedJob = {
  job: Job;
  requester: Requester;
  status: JobStatus;
  phase: PhaseInfo;
  inMyPhase: boolean; // 这个 Worker 在当前阶段是否有资格（Favorite / Tier）
  opensForMeInSec: number | null; // 尚未轮到时，多久后对我开放
  canGrab: boolean;
  blocker: Blocker | null; // 只保留一个
  warnings: Warning[];
};

function eligibleFor(phase: PhaseKey, job: Job, w: WorkerState) {
  if (phase === "favorite") return w.favoriteOf.includes(job.requesterId);
  if (phase === "priority") return TIERS[w.tier].priorityAccess;
  return true;
}

export function evaluate(
  w: WorkerState,
  statuses: Record<string, JobStatus>,
  simSec: number,
): { list: EvaluatedJob[]; hidden: { job: Job; reason: HiddenReason }[] } {
  const list: EvaluatedJob[] = [];
  const hidden: { job: Job; reason: HiddenReason }[] = [];
  const mine = Object.values(statuses).filter((s) => s === "mine").length;
  const active = w.activeAssignments + mine;

  for (const job of JOBS) {
    const status = statuses[job.id] ?? "open";
    const requester = REQUESTERS[job.requesterId];
    if (w.blockedBy.includes(job.requesterId)) {
      hidden.push({ job, reason: { code: "blocked", requester: requester.name } });
      continue;
    }
    if (status === "taken") {
      hidden.push({ job, reason: { code: "taken" } });
      continue;
    }
    if (job.distanceKm > w.radiusKm) {
      hidden.push({ job, reason: { code: "area", km: job.distanceKm, radius: w.radiusKm } });
      continue;
    }
    const missingEq = job.equipment.filter((e) => !w.equipment.includes(e));
    if (missingEq.length) {
      hidden.push({ job, reason: { code: "equipment", missing: missingEq } });
      continue;
    }
    if (w.categoryFilter.length && !w.categoryFilter.includes(job.category)) {
      hidden.push({ job, reason: { code: "filter" } });
      continue;
    }

    const phase = phaseOf(job, simSec);
    const inMyPhase = eligibleFor(phase.phase, job, w);
    let opensForMeInSec: number | null = null;
    if (!inMyPhase) {
      const next = phase.sequence.find((p) => p.startSec > phase.elapsedSec && eligibleFor(p.key, job, w));
      opensForMeInSec = next ? next.startSec - phase.elapsedSec : null;
    }

    // Favorite 专属期内，非 Favorite 完全看不到；Priority Window 内所有人可见，Tier 不够的显示「X 分钟后开放」
    if (phase.phase === "favorite" && !inMyPhase && status !== "mine") {
      hidden.push({ job, reason: { code: "favoriteOnly" } });
      continue;
    }

    const all: Blocker[] = [];
    if (w.banned) all.push({ code: "ban" });
    const missingCred = job.credentials.filter((c) => !w.credentials.includes(c));
    if (missingCred.length) all.push({ code: "credential", missing: missingCred });
    if (reliabilityLevel(w.reliability) === "restricted") all.push({ code: "reliability", score: w.reliability });
    if (active >= TIERS[w.tier].maxAssignments)
      all.push({ code: "cap", active, max: TIERS[w.tier].maxAssignments, tier: w.tier });
    if (job.overlapsExistingAssignment) all.push({ code: "overlap" });
    if (!inMyPhase) all.push({ code: "phase", opensInSec: opensForMeInSec, tier: w.tier });
    all.sort((a, b) => BLOCKER_PRIORITY.indexOf(a.code) - BLOCKER_PRIORITY.indexOf(b.code));

    const warnings: Warning[] = [];
    if (reliabilityLevel(w.reliability) === "warn") warnings.push({ code: "reliabilityWarn", score: w.reliability });
    if (requester.riskFlag) warnings.push({ code: "risk", text: requester.riskFlag });

    const blocker = status === "mine" ? null : (all[0] ?? null);
    list.push({
      job,
      requester,
      status,
      phase,
      inMyPhase,
      opensForMeInSec,
      canGrab: status === "open" && blocker === null,
      blocker,
      warnings,
    });
  }
  // 我的 > 能抢 > 即将开放 > 不能抢；同组按距离
  list.sort((a, b) => rankOf(a) - rankOf(b) || a.job.distanceKm - b.job.distanceKm);
  return { list, hidden };
}

/** 唯一的原因就是「还没轮到我」，并且之后会轮到 */
export function isOpeningSoon(e: EvaluatedJob) {
  return e.status === "open" && e.blocker?.code === "phase" && e.opensForMeInSec != null;
}

function rankOf(e: EvaluatedJob) {
  if (e.status === "mine") return 0;
  if (e.canGrab) return 1;
  if (isOpeningSoon(e)) return 2;
  return 3;
}

export function money(cents: number) {
  return "$" + (cents / 100).toLocaleString("en-NZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function mmss(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  if (m >= 60) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

/** 「X 分钟后开放」用的分钟数，向上取整，至少 1 */
export function minutesUntil(sec: number) {
  return Math.max(1, Math.ceil(sec / 60));
}

// 原型 Grab：先到先得，contested 或 forceFail 时失败
export function attemptGrab(job: Job, w: WorkerState): "ok" | "taken" {
  if (job.contested || w.forceFail) return "taken";
  return "ok";
}
