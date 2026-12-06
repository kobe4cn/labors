// PROTOTYPE — 一次性代码，用于回答「Worker 在手机上浏览 Job、查看详情并 Grab 时界面应该是什么样」。
// 全部是内存假数据和简化规则，不要在生产代码中引用。

export type Lang = "en" | "zh-Hans" | "zh-Hant";
export type TierKey = "new" | "skilled" | "senior" | "certified";
export type CategoryKey =
  | "delivery"
  | "moving"
  | "cleaning"
  | "handyman"
  | "plumbing"
  | "electrical";
export type EquipmentKey = "car" | "ute" | "van" | "trailer";
export type CredentialKey = "licensedElectrician" | "licensedPlumber";
export type PhaseKey = "favorite" | "priority" | "public";
export type JobStatus = "open" | "mine" | "taken";

type L10n = Record<Lang, string>;

export const LANGS: { key: Lang; short: string; label: string }[] = [
  { key: "en", short: "EN", label: "English" },
  { key: "zh-Hans", short: "简", label: "简体中文" },
  { key: "zh-Hant", short: "繁", label: "繁體中文" },
];

export const TIERS: Record<
  TierKey,
  { label: string; priorityAccess: boolean; maxAssignments: number }
> = {
  new: { label: "新人", priorityAccess: false, maxAssignments: 2 },
  skilled: { label: "熟练", priorityAccess: false, maxAssignments: 4 }, // 上限为假设值
  senior: { label: "资深", priorityAccess: true, maxAssignments: 8 },
  certified: { label: "认证", priorityAccess: true, maxAssignments: 8 }, // 上限为假设值
};

export const CATEGORIES: Record<
  CategoryKey,
  { name: L10n; icon: string; retentionPct: number; warrantyDays: number }
> = {
  delivery: {
    name: { en: "Delivery", "zh-Hans": "送货", "zh-Hant": "送貨" },
    icon: "🚚",
    retentionPct: 0,
    warrantyDays: 0,
  },
  moving: {
    name: { en: "Moving", "zh-Hans": "搬运", "zh-Hant": "搬運" },
    icon: "📦",
    retentionPct: 0,
    warrantyDays: 0,
  },
  cleaning: {
    name: { en: "Cleaning", "zh-Hans": "清洗", "zh-Hant": "清洗" },
    icon: "🧽",
    retentionPct: 10,
    warrantyDays: 30,
  },
  handyman: {
    name: { en: "General repair", "zh-Hans": "一般维修", "zh-Hant": "一般維修" },
    icon: "🔧",
    retentionPct: 10,
    warrantyDays: 30,
  },
  plumbing: {
    name: { en: "Plumbing", "zh-Hans": "水", "zh-Hant": "水" },
    icon: "🚰",
    retentionPct: 10,
    warrantyDays: 90,
  },
  electrical: {
    name: { en: "Electrical", "zh-Hans": "电", "zh-Hant": "電" },
    icon: "⚡",
    retentionPct: 10,
    warrantyDays: 90,
  },
};

export const EQUIPMENT: Record<EquipmentKey, string> = {
  car: "轿车",
  ute: "Ute",
  van: "厢式货车",
  trailer: "Trailer",
};

export const CREDENTIALS: Record<CredentialKey, string> = {
  licensedElectrician: "持牌电工",
  licensedPlumber: "持牌水管工",
};

export const PHASES: Record<PhaseKey, { label: string; short: string; minutes: number }> = {
  favorite: { label: "Favorite 专属期", short: "Favorite", minutes: 30 },
  priority: { label: "Priority Window", short: "Priority", minutes: 10 },
  public: { label: "公开", short: "公开", minutes: Infinity },
};

export type Requester = {
  id: string;
  name: string;
  kind: "Organization" | "个人业主";
  rating: number;
  hasFavorites: boolean; // 没有任何 Favorite 时跳过 Favorite 专属期
  riskFlag?: string;
  phone: string;
};

export const REQUESTERS: Record<string, Requester> = {
  r1: { id: "r1", name: "PlaceMakers Albany", kind: "Organization", rating: 4.8, hasFavorites: true, phone: "09 415 0000" },
  r2: { id: "r2", name: "Harbour Property Management", kind: "Organization", rating: 4.5, hasFavorites: true, phone: "09 486 1111" },
  r3: { id: "r3", name: "Linda C.", kind: "个人业主", rating: 4.9, hasFavorites: false, phone: "021 555 0303" },
  r4: { id: "r4", name: "Mike T.", kind: "个人业主", rating: 3.9, hasFavorites: false, riskFlag: "近 90 天有 2 次 Dispute", phone: "027 555 0404" },
  r5: { id: "r5", name: "Kiwi Build Supplies", kind: "Organization", rating: 4.6, hasFavorites: false, phone: "09 444 5555" },
};

export type Job = {
  id: string;
  requesterId: string;
  category: CategoryKey;
  priceCents: number;
  suburb: string;
  exactAddress: string; // Grab 之后才显示
  distanceKm: number;
  mapX: number; // 0..100 假地图坐标
  mapY: number;
  timeWindow: string;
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
    load: string;
  };
  overlapsExistingAssignment?: boolean;
  contested?: boolean; // 模拟：别人总是先抢到
};

export const JOBS: Job[] = [
  {
    id: "j1",
    requesterId: "r1",
    category: "delivery",
    priceCents: 8500,
    suburb: "Albany",
    exactAddress: "PlaceMakers Albany, 7 Corinthian Dr → 24 Gills Rd, Albany Heights",
    distanceKm: 2.1,
    mapX: 48, mapY: 40,
    timeWindow: "今天 13:00–17:00",
    publishedMinAgo: 12,
    equipment: ["ute"],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Deliver 12 sheets of GIB board",
      "zh-Hans": "运送 12 张 GIB 石膏板",
      "zh-Hant": "運送 12 張 GIB 石膏板",
    },
    description: {
      en: "12 × 2.4m GIB board, approx 180kg. Customer will help unload. Please strap securely, rain expected.",
      "zh-Hans": "12 张 2.4 米 GIB 石膏板，约 180 公斤。客户会帮忙卸货。预计有雨，请绑牢。",
      "zh-Hant": "12 張 2.4 米 GIB 石膏板，約 180 公斤。客戶會幫忙卸貨。預計有雨，請綁牢。",
    },
    delivery: { pickupSuburb: "Albany", dropoffSuburb: "Albany Heights", pickupReference: "PM-ALB-448120", load: "2.4m × 1.2m，约 180kg" },
  },
  {
    id: "j2",
    requesterId: "r2",
    category: "moving",
    priceCents: 22000,
    suburb: "Browns Bay",
    exactAddress: "3/18 Clyde Rd, Browns Bay",
    distanceKm: 6.4,
    mapX: 70, mapY: 28,
    timeWindow: "明天 09:00–12:00",
    publishedMinAgo: 34,
    equipment: ["trailer"],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Move tenant's furniture to storage",
      "zh-Hans": "把租客家具搬到仓库",
      "zh-Hant": "把租客傢俱搬到倉庫",
    },
    description: {
      en: "2-seater sofa, queen bed, 8 boxes. Ground floor, easy access. Storage unit is 4km away in Rosedale.",
      "zh-Hans": "双人沙发、Queen 床、8 个箱子。一楼，进出方便。仓库在 4 公里外的 Rosedale。",
      "zh-Hant": "雙人沙發、Queen 床、8 個箱子。一樓，進出方便。倉庫在 4 公里外的 Rosedale。",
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
    timeWindow: "周六 10:00–15:00",
    publishedMinAgo: 4,
    equipment: [],
    credentials: [],
    originalLang: "zh-Hans",
    title: {
      en: "End-of-tenancy clean, 3-bedroom house",
      "zh-Hans": "三房退租清洁",
      "zh-Hant": "三房退租清潔",
    },
    description: {
      en: "3 bedrooms, 2 bathrooms. Needs oven and window cleaning. Cleaning products provided, please bring your own vacuum.",
      "zh-Hans": "三室两卫，需要清洁烤箱和窗户。清洁剂我们提供，吸尘器请自带。",
      "zh-Hant": "三室兩衛，需要清潔烤箱和窗戶。清潔劑我們提供，吸塵器請自帶。",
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
    timeWindow: "明天 14:00–17:00",
    publishedMinAgo: 125,
    equipment: [],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Rehang 2 interior doors",
      "zh-Hans": "重新安装 2 扇室内门",
      "zh-Hant": "重新安裝 2 扇室內門",
    },
    description: {
      en: "Two doors dragging on carpet. Need planing and rehanging. Hinges supplied.",
      "zh-Hans": "两扇门蹭地毯，需要刨边并重新安装。合页已备好。",
      "zh-Hant": "兩扇門蹭地毯，需要刨邊並重新安裝。合頁已備好。",
    },
  },
  {
    id: "j5",
    requesterId: "r2",
    category: "plumbing",
    priceCents: 26000,
    suburb: "Mairangi Bay",
    exactAddress: "2/40 Hastings Rd, Mairangi Bay",
    distanceKm: 7.9,
    mapX: 76, mapY: 50,
    timeWindow: "今天 15:00–18:00",
    publishedMinAgo: 38,
    equipment: [],
    credentials: ["licensedPlumber"],
    originalLang: "en",
    title: {
      en: "Replace leaking hot water cylinder valve",
      "zh-Hans": "更换漏水的热水缸阀门",
      "zh-Hant": "更換漏水的熱水缸閥門",
    },
    description: {
      en: "Pressure relief valve dripping constantly. Tenant home all afternoon. Licensed plumber required.",
      "zh-Hans": "泄压阀一直滴水。租客整个下午都在家。需要持牌水管工。",
      "zh-Hant": "洩壓閥一直滴水。租客整個下午都在家。需要持牌水管工。",
    },
  },
  {
    id: "j6",
    requesterId: "r1",
    category: "electrical",
    priceCents: 34000,
    suburb: "Rosedale",
    exactAddress: "PlaceMakers Rosedale, 12 Triton Dr, Rosedale",
    distanceKm: 3.6,
    mapX: 42, mapY: 60,
    timeWindow: "周五 08:00–12:00",
    publishedMinAgo: 90,
    equipment: [],
    credentials: ["licensedElectrician"],
    originalLang: "en",
    title: {
      en: "Install 6 LED downlights in showroom",
      "zh-Hans": "展厅安装 6 盏 LED 筒灯",
      "zh-Hant": "展廳安裝 6 盞 LED 筒燈",
    },
    description: {
      en: "Replace 6 halogen downlights with LED. Fittings supplied. CoC required on completion.",
      "zh-Hans": "把 6 盏卤素筒灯换成 LED，灯具已备好。完工需出具 CoC。",
      "zh-Hant": "把 6 盞鹵素筒燈換成 LED，燈具已備好。完工需出具 CoC。",
    },
  },
  {
    id: "j7",
    requesterId: "r5",
    category: "delivery",
    priceCents: 4500,
    suburb: "Albany",
    exactAddress: "Kiwi Build Supplies, 3 Oteha Valley Rd → 11 Bass Rd, Albany",
    distanceKm: 1.2,
    mapX: 52, mapY: 34,
    timeWindow: "今天 12:00–14:00",
    publishedMinAgo: 70,
    equipment: ["car"],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Deliver 4 boxes of tiles",
      "zh-Hans": "运送 4 箱瓷砖",
      "zh-Hant": "運送 4 箱瓷磚",
    },
    description: {
      en: "4 boxes, 20kg each. Fits in a hatchback.",
      "zh-Hans": "4 箱，每箱 20 公斤。两厢车可以装下。",
      "zh-Hant": "4 箱，每箱 20 公斤。兩廂車可以裝下。",
    },
    delivery: { pickupSuburb: "Albany", dropoffSuburb: "Albany", pickupReference: "KBS-77310", load: "4 箱，共约 80kg" },
  },
  {
    id: "j8",
    requesterId: "r1",
    category: "delivery",
    priceCents: 15000,
    suburb: "Silverdale",
    exactAddress: "PlaceMakers Albany → 88 Wainui Rd, Silverdale",
    distanceKm: 18.0,
    mapX: 22, mapY: 10,
    timeWindow: "今天 14:00–18:00",
    publishedMinAgo: 55,
    equipment: ["ute", "trailer"],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Deliver decking timber, 4.8m lengths",
      "zh-Hans": "运送 4.8 米长的铺板木材",
      "zh-Hant": "運送 4.8 米長的鋪板木材",
    },
    description: {
      en: "40 lengths of 140×32 decking, 4.8m. Needs Ute plus Trailer. Unload at driveway.",
      "zh-Hans": "40 根 140×32 铺板，4.8 米长。需要 Ute 加 Trailer。卸在车道上。",
      "zh-Hant": "40 根 140×32 鋪板，4.8 米長。需要 Ute 加 Trailer。卸在車道上。",
    },
    delivery: { pickupSuburb: "Albany", dropoffSuburb: "Silverdale", pickupReference: "PM-ALB-448377", load: "4.8m 长料，约 600kg" },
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
    timeWindow: "今天 13:00–16:00",
    publishedMinAgo: 200,
    equipment: [],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Water-blast patio and paths",
      "zh-Hans": "高压水枪清洗露台和小路",
      "zh-Hant": "高壓水槍清洗露台和小路",
    },
    description: {
      en: "About 40m² of concrete. Water blaster required, outside tap available.",
      "zh-Hans": "约 40 平方米水泥地。需要高压水枪，室外有水龙头。",
      "zh-Hant": "約 40 平方米水泥地。需要高壓水槍，室外有水龍頭。",
    },
    overlapsExistingAssignment: true,
  },
  {
    id: "j10",
    requesterId: "r2",
    category: "handyman",
    priceCents: 30000,
    suburb: "Orewa",
    exactAddress: "5 Hibiscus Coast Hwy, Orewa",
    distanceKm: 31.5,
    mapX: 8, mapY: 4,
    timeWindow: "下周一 08:00–16:00",
    publishedMinAgo: 300,
    equipment: [],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Fix fence palings and gate latch",
      "zh-Hans": "修补围栏木条和院门插销",
      "zh-Hant": "修補圍欄木條和院門插銷",
    },
    description: {
      en: "Around 15 broken palings, timber supplied. Gate latch needs replacing.",
      "zh-Hans": "约 15 根断掉的围栏木条，木料已备好。院门插销需要更换。",
      "zh-Hant": "約 15 根斷掉的圍欄木條，木料已備好。院門插銷需要更換。",
    },
  },
  {
    id: "j11",
    requesterId: "r2",
    category: "cleaning",
    priceCents: 14000,
    suburb: "Albany",
    exactAddress: "12/3 Library Ln, Albany",
    distanceKm: 0.8,
    mapX: 50, mapY: 46,
    timeWindow: "明天 10:00–13:00",
    publishedMinAgo: 1,
    equipment: [],
    credentials: [],
    originalLang: "en",
    title: {
      en: "Carpet clean, 2-bedroom apartment",
      "zh-Hans": "两房公寓地毯清洗",
      "zh-Hant": "兩房公寓地毯清洗",
    },
    description: {
      en: "Approx 45m² of carpet. Carpet cleaning machine required. Lift access, visitor parking.",
      "zh-Hans": "约 45 平方米地毯。需要地毯清洗机。有电梯和访客车位。",
      "zh-Hant": "約 45 平方米地毯。需要地毯清洗機。有電梯和訪客車位。",
    },
  },
];

export type WorkerState = {
  tier: TierKey;
  reliability: number;
  lang: Lang;
  favoriteOf: string[];
  blockedBy: string[];
  equipment: EquipmentKey[];
  credentials: CredentialKey[];
  radiusKm: number;
  categoryFilter: CategoryKey[]; // 空数组 = 全部
  showUpcoming: boolean; // 是否预告「尚未对你开放」的 Job
  forceFail: boolean; // 下一次 Grab 必定失败
  activeAssignments: number; // 不含原型里新抢到的
};

export const DEFAULT_WORKER: WorkerState = {
  tier: "new",
  reliability: 92,
  lang: "zh-Hans",
  favoriteOf: ["r1"],
  blockedBy: ["r5"],
  equipment: ["car", "ute", "trailer"],
  credentials: [],
  radiusKm: 20,
  categoryFilter: [],
  showUpcoming: false,
  forceFail: false,
  activeAssignments: 1,
};

export const SERVICE_AREA_BASE = "Albany, Auckland";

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

export type Blocker = { code: string; title: string; detail: string };

export type EvaluatedJob = {
  job: Job;
  requester: Requester;
  status: JobStatus;
  phase: PhaseInfo;
  // 这个 Worker 在当前阶段是否有资格（Favorite / Tier）
  inMyPhase: boolean;
  opensForMeInSec: number | null; // 尚未轮到时，多久后对我开放
  canGrab: boolean;
  blockers: Blocker[];
  warnings: Blocker[];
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
): { list: EvaluatedJob[]; hidden: { job: Job; reason: string }[] } {
  const list: EvaluatedJob[] = [];
  const hidden: { job: Job; reason: string }[] = [];
  const mine = Object.values(statuses).filter((s) => s === "mine").length;
  const active = w.activeAssignments + mine;

  for (const job of JOBS) {
    const status = statuses[job.id] ?? "open";
    const requester = REQUESTERS[job.requesterId];
    if (w.blockedBy.includes(job.requesterId)) {
      hidden.push({ job, reason: `被 ${requester.name} Block` });
      continue;
    }
    if (status === "taken") {
      hidden.push({ job, reason: "已被其他 Worker Grab" });
      continue;
    }
    if (job.distanceKm > w.radiusKm) {
      hidden.push({ job, reason: `超出 Service Area（${job.distanceKm}km > ${w.radiusKm}km）` });
      continue;
    }
    const missingEq = job.equipment.filter((e) => !w.equipment.includes(e));
    if (missingEq.length) {
      hidden.push({ job, reason: `缺少 Equipment：${missingEq.map((e) => EQUIPMENT[e]).join("、")}` });
      continue;
    }
    if (w.categoryFilter.length && !w.categoryFilter.includes(job.category)) {
      hidden.push({ job, reason: "Category 筛选" });
      continue;
    }

    const phase = phaseOf(job, simSec);
    const inMyPhase = eligibleFor(phase.phase, job, w);
    let opensForMeInSec: number | null = null;
    if (!inMyPhase) {
      const next = phase.sequence.find((p) => p.startSec > phase.elapsedSec && eligibleFor(p.key, job, w));
      opensForMeInSec = next ? next.startSec - phase.elapsedSec : null;
    }

    if (!inMyPhase && status !== "mine" && !w.showUpcoming) {
      hidden.push({ job, reason: `当前处于 ${PHASES[phase.phase].label}，你没有资格` });
      continue;
    }

    const blockers: Blocker[] = [];
    const warnings: Blocker[] = [];
    if (!inMyPhase) {
      blockers.push({
        code: "phase",
        title: `${PHASES[phase.phase].label}，尚未对你开放`,
        detail:
          phase.phase === "favorite"
            ? "这个 Job 目前只对 Requester 收藏的 Worker 开放。"
            : "Priority Window 只对资深和认证 Tier 开放。",
      });
    }
    const rl = reliabilityLevel(w.reliability);
    if (rl === "restricted") {
      blockers.push({
        code: "reliability",
        title: `Reliability ${w.reliability}，Grab 已暂停`,
        detail: `Reliability 低于 ${RELIABILITY_RESTRICT} 时不能 Grab。按时完成手上的 Assignment、30 天内不再 Abandonment 即可恢复。`,
      });
    } else if (rl === "warn") {
      warnings.push({
        code: "reliability",
        title: `Reliability ${w.reliability}，接近受限`,
        detail: `再发生一次 Abandonment，Reliability 可能低于 ${RELIABILITY_RESTRICT}，届时会暂停 Grab。`,
      });
    }
    const missingCred = job.credentials.filter((c) => !w.credentials.includes(c));
    if (missingCred.length) {
      blockers.push({
        code: "credential",
        title: `需要 Credential：${missingCred.map((c) => CREDENTIALS[c]).join("、")}`,
        detail: "上传执照号和照片，Operator 审核通过后即可 Grab 此类 Job。",
      });
    }
    if (job.overlapsExistingAssignment) {
      blockers.push({
        code: "overlap",
        title: "Time Window 与你已有的 Assignment 重叠",
        detail: "你在今天 12:30–15:30 已有一个 Assignment（Takapuna 搬运）。",
      });
    }
    if (active >= TIERS[w.tier].maxAssignments) {
      blockers.push({
        code: "cap",
        title: `进行中的 Assignment 已达上限（${active}/${TIERS[w.tier].maxAssignments}）`,
        detail: `${TIERS[w.tier].label} Tier 最多同时进行 ${TIERS[w.tier].maxAssignments} 个 Assignment。完成一个后可以继续 Grab。`,
      });
    }
    if (requester.riskFlag) {
      warnings.push({ code: "risk", title: `Requester 风险提示：${requester.riskFlag}`, detail: "" });
    }

    list.push({
      job,
      requester,
      status,
      phase,
      inMyPhase,
      opensForMeInSec,
      canGrab: status === "open" && blockers.length === 0,
      blockers: status === "mine" ? [] : blockers,
      warnings,
    });
  }
  // 我的 > 能抢 > 即将开放 > 不能抢；同组按距离
  const rank = (e: EvaluatedJob) => (e.status === "mine" ? 0 : e.canGrab ? 1 : e.inMyPhase ? 3 : 2);
  list.sort((a, b) => rank(a) - rank(b) || a.job.distanceKm - b.job.distanceKm);
  return { list, hidden };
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

export function langName(l: Lang) {
  return LANGS.find((x) => x.key === l)!.label;
}

export function retentionOf(job: Job) {
  const c = CATEGORIES[job.category];
  return {
    pct: c.retentionPct,
    warrantyDays: c.warrantyDays,
    retentionCents: Math.round((job.priceCents * c.retentionPct) / 100),
  };
}

// 原型 Grab：先到先得，contested 或 forceFail 时失败
export function attemptGrab(job: Job, w: WorkerState): "ok" | "taken" {
  if (job.contested || w.forceFail) return "taken";
  return "ok";
}
