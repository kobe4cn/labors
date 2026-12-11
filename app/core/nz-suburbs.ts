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
 * 无长音写法互相匹配），再小写、压空白、词边界上 Mt 展开 Mount
 * （NZ 同一 suburb 常见两种写法）。非字符串或归一化后为空返回
 * undefined。查表输入来自用户资料，不可信，先过这一关。
 */
function normalizeSuburbName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\bmt\b/g, "mount");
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

interface CentroidIndex {
  /** suburb + 所属城镇（LINZ major_name），必须唯一。 */
  byCity: ReadonlyMap<string, SuburbCentroid>;
  /** suburb + 地方政府名；同一键对应多项时视为有歧义，不收录。 */
  byTerritorialAuthority: ReadonlyMap<string, SuburbCentroid>;
  /** 全国只出现一次的 suburb 名。 */
  byUniqueSuburb: ReadonlyMap<string, SuburbCentroid>;
}

/**
 * 建索引（导出给测试）：suburb + city 归一化后重复直接抛错——数据有
 * 问题时宁可启动失败，也不静默让一项顶掉另一项。
 */
export function buildCentroidIndex(
  rows: readonly (readonly [string, string, readonly string[], number, number])[],
): CentroidIndex {
  const byCity = new Map<string, SuburbCentroid>();
  const taCandidates = new Map<string, SuburbCentroid[]>();
  const suburbCandidates = new Map<string, SuburbCentroid[]>();
  for (const [suburb, city, territorialAuthorities, lat, lng] of rows) {
    const entry: SuburbCentroid = { suburb, city, lat, lng };
    const normalizedSuburb = normalizeSuburbName(suburb)!;
    const key = centroidKey(normalizedSuburb, normalizeSuburbName(city)!);
    if (byCity.has(key)) {
      throw new Error(`nz-suburbs: 归一化后重复的 suburb + city：${suburb}, ${city}`);
    }
    byCity.set(key, entry);
    for (const ta of territorialAuthorities) {
      const taCity = territorialAuthorityCity(ta);
      if (taCity === undefined) continue;
      const taKey = centroidKey(normalizedSuburb, taCity);
      taCandidates.set(taKey, [...(taCandidates.get(taKey) ?? []), entry]);
    }
    suburbCandidates.set(normalizedSuburb, [
      ...(suburbCandidates.get(normalizedSuburb) ?? []),
      entry,
    ]);
  }
  const onlyUnambiguous = (candidates: Map<string, SuburbCentroid[]>) =>
    new Map(
      [...candidates]
        .filter(([, entries]) => entries.length === 1)
        .map(([key, entries]) => [key, entries[0]!] as const),
    );
  return {
    byCity,
    byTerritorialAuthority: onlyUnambiguous(taCandidates),
    byUniqueSuburb: onlyUnambiguous(suburbCandidates),
  };
}

const INDEX = buildCentroidIndex(NZ_SUBURB_ROWS);

/**
 * 按 suburb 与 city 查中心点（ADR 0009），两边都先归一化，按顺序：
 * 1. suburb + 所属城镇精确匹配；
 * 2. suburb + 地方政府名匹配（Mount Maunganui + Tauranga）；
 * 3. suburb 名全国唯一时直接用它（Petone + Wellington：用户填的「城市」
 *    常是大区名，和 LINZ 的城镇名对不上）。
 * 同名 suburb 在全国有多处、且 city 对不上时查不到。查不到（含空串、
 * 非字符串）一律 undefined——查不到的 Job 对所有 Worker 不可见
 * （GLOSSARY「Service Area」），偏保守的一侧。
 */
export function lookupSuburb(
  suburb: unknown,
  city: unknown,
): { lat: number; lng: number } | undefined {
  const normalizedSuburb = normalizeSuburbName(suburb);
  const normalizedCity = normalizeSuburbName(city);
  if (normalizedSuburb === undefined || normalizedCity === undefined) {
    return undefined;
  }
  const key = centroidKey(normalizedSuburb, normalizedCity);
  const entry =
    INDEX.byCity.get(key) ??
    INDEX.byTerritorialAuthority.get(key) ??
    INDEX.byUniqueSuburb.get(normalizedSuburb);
  // 返回副本：调用方改坐标不能污染内置表。
  return entry === undefined ? undefined : { lat: entry.lat, lng: entry.lng };
}
