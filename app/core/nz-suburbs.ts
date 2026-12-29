/**
 * NZ suburb 中心点查表（#378 / #379，ADR 0009）：Service Area 的距离
 * 判定用 suburb 中心点，不用具体地址（隐私 + 精度取舍见 ADR 0009）。
 *
 * 数据见 `./nz-suburbs.data.ts`：LINZ「NZ Suburbs and Localities」全量
 * suburb / locality（CC BY 4.0，© Toitū Te Whenua LINZ，2026-12-11 下载）。
 */

import { NZ_SUBURB_ROWS } from "./nz-suburbs.data";

export interface SuburbCentroid {
  suburb: string;
  city: string;
  lat: number;
  lng: number;
}

export const NZ_SUBURB_CENTROIDS: readonly SuburbCentroid[] =
  NZ_SUBURB_ROWS.map(([suburb, city, , lat, lng]) => ({ suburb, city, lat, lng }));

/**
 * 归一化（ADR 0009）：NFD 分解后去掉组合附加符号（长音 Ā/Ō/… 与
 * 无长音写法互相匹配），再小写、压空白、词边界上 Mt 展开 Mount、
 * St 展开 Saint（NZ 同一地名常见两种写法，LINZ 自己也不统一），
 * 去掉句点和撇号。
 * 非字符串或归一化后为空返回 undefined。查表输入来自用户资料，
 * 不可信，先过这一关。
 */
function normalizeSuburbName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    // 句点、直引号和弯引号都去掉：St. Arnaud = St Arnaud，Hawkes Bay = Hawke’s Bay。
    .replace(/[.'\u2018\u2019]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\bmt\b/g, "mount")
    .replace(/\bst\b/g, "saint");
  return normalized.length === 0 ? undefined : normalized;
}

/** (suburb, city) 归一化后的复合键（JSON 无分隔符歧义，同 fakes 的 memberKey）。 */
function centroidKey(suburb: string, city: string): string {
  return JSON.stringify([suburb, city]);
}

/** 地方政府名去掉「City / District」后缀：Tauranga City → tauranga。 */
function territorialAuthorityCity(name: string): string | undefined {
  return normalizeSuburbName(name.replace(/\s+(City|District)$/, ""));
}

/**
 * 地方政府（territorial authority）→ 大区（region），手工维护。跨大区的
 * 地方政府（如 Taupō）按主体所在大区。数据里出现新地方政府时建索引
 * 直接抛错，提醒补这张表。
 */
export const REGION_BY_TERRITORIAL_AUTHORITY: Readonly<Record<string, string>> = {
  "Far North District": "Northland",
  "Whangarei District": "Northland",
  "Kaipara District": "Northland",
  Auckland: "Auckland",
  "Thames-Coromandel District": "Waikato",
  "Hauraki District": "Waikato",
  "Waikato District": "Waikato",
  "Matamata-Piako District": "Waikato",
  "Hamilton City": "Waikato",
  "Waipa District": "Waikato",
  "Ōtorohanga District": "Waikato",
  "South Waikato District": "Waikato",
  "Waitomo District": "Waikato",
  "Taupo District": "Waikato",
  "Western Bay of Plenty District": "Bay of Plenty",
  "Tauranga City": "Bay of Plenty",
  "Rotorua District": "Bay of Plenty",
  "Whakatane District": "Bay of Plenty",
  "Kawerau District": "Bay of Plenty",
  "Ōpōtiki District": "Bay of Plenty",
  "Gisborne District": "Gisborne",
  "Wairoa District": "Hawke's Bay",
  "Hastings District": "Hawke's Bay",
  "Napier City": "Hawke's Bay",
  "Central Hawke's Bay District": "Hawke's Bay",
  "New Plymouth District": "Taranaki",
  "Stratford District": "Taranaki",
  "South Taranaki District": "Taranaki",
  "Ruapehu District": "Manawatū-Whanganui",
  "Whanganui District": "Manawatū-Whanganui",
  "Rangitikei District": "Manawatū-Whanganui",
  "Manawatu District": "Manawatū-Whanganui",
  "Palmerston North City": "Manawatū-Whanganui",
  "Tararua District": "Manawatū-Whanganui",
  "Horowhenua District": "Manawatū-Whanganui",
  "Kapiti Coast District": "Wellington",
  "Porirua City": "Wellington",
  "Upper Hutt City": "Wellington",
  "Lower Hutt City": "Wellington",
  "Wellington City": "Wellington",
  "Masterton District": "Wellington",
  "Carterton District": "Wellington",
  "South Wairarapa District": "Wellington",
  "Tasman District": "Tasman",
  "Nelson City": "Nelson",
  "Marlborough District": "Marlborough",
  "Kaikoura District": "Canterbury",
  "Buller District": "West Coast",
  "Grey District": "West Coast",
  "Westland District": "West Coast",
  "Hurunui District": "Canterbury",
  "Waimakariri District": "Canterbury",
  "Christchurch City": "Canterbury",
  "Selwyn District": "Canterbury",
  "Ashburton District": "Canterbury",
  "Timaru District": "Canterbury",
  "Mackenzie District": "Canterbury",
  "Waimate District": "Canterbury",
  "Waitaki District": "Otago",
  "Central Otago District": "Otago",
  "Queenstown-Lakes District": "Otago",
  "Dunedin City": "Otago",
  "Clutha District": "Otago",
  "Southland District": "Southland",
  "Gore District": "Southland",
  "Invercargill City": "Southland",
};

/** 「A / B」双名的每一半也算别名（Halfmoon Bay / Oban → Oban）。 */
function suburbNames(suburb: string): string[] {
  const parts = suburb.includes("/")
    ? suburb.split("/").map((part) => part.trim())
    : [];
  return [suburb, ...parts]
    .map((name) => normalizeSuburbName(name))
    .filter((name): name is string => name !== undefined)
    .filter((name, index, all) => all.indexOf(name) === index);
}

interface IndexedCentroid {
  entry: SuburbCentroid;
  regions: readonly string[];
}

interface CentroidIndex {
  /** suburb（含双名别名）+ 所属城镇（LINZ major_name）；完整名必须唯一，别名有歧义时不收录。 */
  byCity: ReadonlyMap<string, SuburbCentroid>;
  /** suburb + 地方政府名；同一键对应多项时视为有歧义，不收录。 */
  byTerritorialAuthority: ReadonlyMap<string, SuburbCentroid>;
  /** 全国只出现一次的 suburb 名，带它所在的大区。 */
  byUniqueSuburb: ReadonlyMap<string, IndexedCentroid>;
  /** 大区 → 该大区里的城镇名、地方政府名和大区名本身（都已归一化）。 */
  placesByRegion: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * 条目 → 所在大区（#2854）：byCity / byTerritorialAuthority 的条目
   * 本身不带 regions，resolveRegion 按条目的对象身份在这里补查。条目
   * 都是建索引时的模块级对象，Map 不额外驻留数据，这里用 WeakMap 只
   * 是表明不拥有它们。
   */
  regionsByEntry: WeakMap<SuburbCentroid, readonly string[]>;
}

function onlyUnambiguous<T>(candidates: Map<string, T[]>): Map<string, T> {
  return new Map(
    [...candidates]
      .filter(([, entries]) => entries.length === 1)
      .map(([key, entries]) => [key, entries[0]!] as const),
  );
}

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  map.set(key, [...(map.get(key) ?? []), value]);
}

/**
 * 建索引（导出给测试）：suburb + city 归一化后重复、或出现大区表里没有的
 * 地方政府时直接抛错——数据有问题时宁可启动失败，也不静默出错。
 */
export function buildCentroidIndex(
  rows: readonly (readonly [string, string, readonly string[], number, number])[],
): CentroidIndex {
  const byCity = new Map<string, SuburbCentroid>();
  const aliasCandidates = new Map<string, SuburbCentroid[]>();
  const taCandidates = new Map<string, SuburbCentroid[]>();
  const suburbCandidates = new Map<string, IndexedCentroid[]>();
  const placesByRegion = new Map<string, Set<string>>();
  const regionsByEntry = new WeakMap<SuburbCentroid, readonly string[]>();
  const addPlace = (region: string, place: string | undefined) => {
    if (place === undefined) return;
    const places = placesByRegion.get(region) ?? new Set<string>();
    places.add(place);
    placesByRegion.set(region, places);
  };
  for (const [suburb, city, territorialAuthorities, lat, lng] of rows) {
    const entry: SuburbCentroid = { suburb, city, lat, lng };
    const [fullName, ...aliases] = suburbNames(suburb);
    const normalizedCity = normalizeSuburbName(city)!;
    const key = centroidKey(fullName!, normalizedCity);
    if (byCity.has(key)) {
      throw new Error(`nz-suburbs: 归一化后重复的 suburb + city：${suburb}, ${city}`);
    }
    byCity.set(key, entry);
    for (const alias of aliases) {
      pushTo(aliasCandidates, centroidKey(alias, normalizedCity), entry);
    }
    const regions: string[] = [];
    for (const ta of territorialAuthorities) {
      const region = REGION_BY_TERRITORIAL_AUTHORITY[ta];
      if (region === undefined) {
        throw new Error(`nz-suburbs: 地方政府 ${ta} 不在大区表里`);
      }
      if (!regions.includes(region)) regions.push(region);
      addPlace(region, normalizeSuburbName(city));
      addPlace(region, territorialAuthorityCity(ta));
      addPlace(region, normalizeSuburbName(region));
      const taCity = territorialAuthorityCity(ta);
      if (taCity === undefined) continue;
      for (const name of [fullName!, ...aliases]) {
        pushTo(taCandidates, centroidKey(name, taCity), entry);
      }
    }
    // byCity、别名表和地方政府索引里放的都是同一个 entry 对象，
    // resolveRegion 凭对象身份在这里补查大区（#2854）。
    regionsByEntry.set(entry, regions);
    for (const name of [fullName!, ...aliases]) {
      pushTo(suburbCandidates, name, { entry, regions });
    }
  }
  for (const [key, entry] of onlyUnambiguous(aliasCandidates)) {
    if (!byCity.has(key)) byCity.set(key, entry);
  }
  return {
    byCity,
    byTerritorialAuthority: onlyUnambiguous(taCandidates),
    byUniqueSuburb: onlyUnambiguous(suburbCandidates),
    placesByRegion,
    regionsByEntry,
  };
}

const INDEX = buildCentroidIndex(NZ_SUBURB_ROWS);

/**
 * 静态表查表记忆（#3299 / #3359）：入参是原始串，数据随构建固定（就是
 * 上面 resolveSuburb 走的同一张 LINZ 表），不随数据库变化——不是业务数据
 * 缓存，多实例约定不受影响（#3359 已确认）。抢单列表对每张单各查一次
 * （可见性判定与距离计算各一），4001 张单上归一化与索引查找合计
 * 10–15ms，记忆后重复输入直接命中。上限防止异常输入（每个不同的原始串
 * 一个键）把内存撑大：到上限后不再新增条目，照常现算。
 */
const LOOKUP_MEMO = new Map<string, { lat: number; lng: number } | undefined>();
const LOOKUP_MEMO_MAX = 50_000;
// 键分隔符用 NUL：库里的 suburb / city 是 PostgreSQL text，存不了 NUL，
// 正常输入拼不出撞键；输入本身带 NUL 的不记忆、照常现算，保证任何输入
// 下记忆都不会把不同的 (suburb, city) 混成同一个键。
const LOOKUP_KEY_SEPARATOR = "\u0000";
// 超长输入不记忆：条数上限只限条数，不限单条大小——上限 100（表里最长
// 名称 33 字符，余量 3 倍）把整块记忆的内存控制在典型几 MB、
// 最坏（5 万条都是 100 字符非 Latin1 串）约二三十 MB。
const LOOKUP_KEY_MAX_LENGTH = 100;

/**
 * 按 suburb 与 city 查中心点（ADR 0009），两边都先归一化，按顺序：
 * 1. suburb + 所属城镇精确匹配；
 * 2. suburb + 地方政府名匹配（Mount Maunganui + Tauranga）；
 * 3. suburb 名全国唯一、且 city 是它所在大区里的城镇名 / 地方政府名 /
 *    大区名（Petone + Wellington、Rolleston + Christchurch）。
 * city 对不上大区时一律查不到（Takanini + Christchurch），宁可少展示。
 * 查不到（含空串、非字符串）一律 undefined——查不到的 Job 对所有
 * Worker 不可见（GLOSSARY「Service Area」），偏保守的一侧。
 */
export function lookupSuburb(
  suburb: unknown,
  city: unknown,
): { lat: number; lng: number } | undefined {
  const memoKey =
    typeof suburb === "string" &&
    typeof city === "string" &&
    suburb.length <= LOOKUP_KEY_MAX_LENGTH &&
    city.length <= LOOKUP_KEY_MAX_LENGTH &&
    !suburb.includes(LOOKUP_KEY_SEPARATOR) &&
    !city.includes(LOOKUP_KEY_SEPARATOR)
      ? suburb + LOOKUP_KEY_SEPARATOR + city
      : undefined;
  if (memoKey !== undefined && LOOKUP_MEMO.has(memoKey)) {
    const hit = LOOKUP_MEMO.get(memoKey);
    // 每次返回新对象：调用方改返回值不能污染记忆。
    return hit === undefined ? undefined : { lat: hit.lat, lng: hit.lng };
  }
  const entry = resolveSuburb(suburb, city);
  const value =
    entry === undefined ? undefined : { lat: entry.lat, lng: entry.lng };
  if (memoKey !== undefined && LOOKUP_MEMO.size < LOOKUP_MEMO_MAX) {
    LOOKUP_MEMO.set(memoKey, value);
  }
  return value === undefined ? undefined : { lat: value.lat, lng: value.lng };
}

/**
 * resolveSuburb / resolveRegion 的共同部分（#2854）：按同样的顺序匹配
 * （见 resolveSuburb 的注释），返回带 regions 的索引条目——resolveSuburb
 * 只要条目本身，resolveRegion 还要条目所在的大区。
 */
function resolveIndexed(
  suburb: unknown,
  city: unknown,
): IndexedCentroid | undefined {
  const normalizedSuburb = normalizeSuburbName(suburb);
  const normalizedCity = normalizeSuburbName(city);
  if (normalizedSuburb === undefined || normalizedCity === undefined) {
    return undefined;
  }
  const key = centroidKey(normalizedSuburb, normalizedCity);
  const entry =
    INDEX.byCity.get(key) ?? INDEX.byTerritorialAuthority.get(key);
  if (entry !== undefined) {
    return { entry, regions: INDEX.regionsByEntry.get(entry) ?? [] };
  }
  return uniqueInRegion(normalizedSuburb, normalizedCity);
}

/**
 * 查 suburb 中心点并返回 LINZ 表里的规范名（#828）：AddressFinder 返回的
 * suburb / city 是上游的写法，Service Area 判定和展示都要用 LINZ 的
 * 规范名。匹配规则与 lookupSuburb 相同（见上方注释）。注意 LINZ 的
 * city 是所属城镇名（major name），不是大城市：Petone 的 city 是
 * Lower Hutt，不是 Wellington。返回条目的副本，查不到（含空串、
 * 非字符串）返回 undefined。
 */
export function resolveSuburb(
  suburb: unknown,
  city: unknown,
): SuburbCentroid | undefined {
  const indexed = resolveIndexed(suburb, city);
  // 返回副本：调用方改名称或坐标不能污染内置表。
  return indexed === undefined ? undefined : { ...indexed.entry };
}

/**
 * 按 suburb 与 city 推大区名（#2854）：地址补全偏好大区用，匹配规则
 * 与 resolveSuburb 相同。条目恰好落在一个大区时返回大区名（写法照
 * REGION_BY_TERRITORIAL_AUTHORITY 的值，如 "Waikato"）；一条 suburb 跨
 * 多个大区、查不到（含空串、非字符串）时返回 undefined——推不出就不做
 * 偏好，宁可不用。
 */
export function resolveRegion(
  suburb: unknown,
  city: unknown,
): string | undefined {
  const indexed = resolveIndexed(suburb, city);
  if (indexed === undefined || indexed.regions.length !== 1) {
    return undefined;
  }
  return indexed.regions[0];
}

function uniqueInRegion(
  normalizedSuburb: string,
  normalizedCity: string,
): IndexedCentroid | undefined {
  const unique = INDEX.byUniqueSuburb.get(normalizedSuburb);
  if (unique === undefined) return undefined;
  const inRegion = unique.regions.some((region) =>
    INDEX.placesByRegion.get(region)?.has(normalizedCity),
  );
  return inRegion ? unique : undefined;
}

/**
 * 资料页「先选城市、再选城区」的名单接口（#2459，城区选择 1/4）：城市
 * 只认表里的所属城镇名（LINZ major name——Petone 的城市是 Lower Hutt
 * 不是 Wellington），城区只按 city 字段精确匹配，不用地方政府名或大区
 * 名扩充。表是模块级只读数据，两个名单模块加载时各算一次缓存（静态
 * 只读表，不是跨请求业务状态）。
 */

/** 资料页城市下拉固定排最前的六个大城市，其余按字母排序。 */
const FRONT_CITIES: readonly string[] = [
  "Auckland",
  "Wellington",
  "Christchurch",
  "Hamilton",
  "Tauranga",
  "Dunedin",
];

const CITY_LIST: readonly string[] = (() => {
  const cities = [...new Set(NZ_SUBURB_ROWS.map((row) => row[1]))];
  const front = FRONT_CITIES.filter((city) => cities.includes(city));
  const rest = cities.filter((city) => !front.includes(city)).sort();
  return [...front, ...rest];
})();

/** 城市名单：去重，六个大城市依次排最前，其余按字母排序。返回副本。 */
export function listCities(): string[] {
  return [...CITY_LIST];
}

const SUBURBS_BY_CITY: ReadonlyMap<string, readonly string[]> = (() => {
  const byCity = new Map<string, Set<string>>();
  for (const [suburb, city] of NZ_SUBURB_ROWS) {
    const key = normalizeSuburbName(city);
    if (key === undefined) continue;
    const suburbs = byCity.get(key) ?? new Set<string>();
    suburbs.add(suburb);
    byCity.set(key, suburbs);
  }
  return new Map(
    [...byCity].map(([key, suburbs]) => [key, [...suburbs].sort()]),
  );
})();

/**
 * 按城市返回城区名（#2459）：city 先归一化再比较（auckland / Auckland /
 * 首尾带空白同结果），返回原始 LINZ 规范名，去重后按字母排序，只含
 * 名称、不带坐标。非法输入（非字符串、空串、控制字符等）按普通打错字
 * 处理，一律返回空列表，不泄露校验细节。返回副本。
 */
export function listSuburbsForCity(city: unknown): string[] {
  const key = normalizeSuburbName(city);
  if (key === undefined) return [];
  return [...(SUBURBS_BY_CITY.get(key) ?? [])];
}
