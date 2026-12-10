/**
 * NZ suburb 中心点表（#378，ADR 0009）：Service Area 的距离判定用
 * suburb 中心点，不用具体地址（隐私 + 精度取舍见 ADR 0009）。
 *
 * ⚠️ 临时子集，坐标为近似值：完整数据的来源是 LINZ「NZ Suburbs and
 * Localities」/ Stats NZ 开放数据（CC BY 4.0，https://data.linz.govt.nz/
 * layer/50287-nz-suburbs-and-localities/）。下载需要账号、许可要人确认，
 * 无人值守会话拿不到原始数据（#10 的代拍板评论），本表只手工整理了
 * 测试 / 种子要用的 suburb 加各主要城市的常见 suburb。完整数据的导入
 * 见 #379，届时整体替换本表并更新 ADR 0009 的数据版本说明。
 */

export interface SuburbCentroid {
  suburb: string;
  city: string;
  lat: number;
  lng: number;
}

export const NZ_SUBURB_CENTROIDS: readonly SuburbCentroid[] = [
  // Auckland
  { suburb: "Ōtāhuhu", city: "Auckland", lat: -36.944, lng: 174.876 },
  { suburb: "Mount Eden", city: "Auckland", lat: -36.879, lng: 174.765 },
  { suburb: "Mount Wellington", city: "Auckland", lat: -36.906, lng: 174.832 },
  { suburb: "Auckland Central", city: "Auckland", lat: -36.849, lng: 174.764 },
  { suburb: "Ponsonby", city: "Auckland", lat: -36.856, lng: 174.745 },
  { suburb: "Grey Lynn", city: "Auckland", lat: -36.857, lng: 174.741 },
  { suburb: "Epsom", city: "Auckland", lat: -36.889, lng: 174.776 },
  { suburb: "Remuera", city: "Auckland", lat: -36.873, lng: 174.805 },
  { suburb: "Howick", city: "Auckland", lat: -36.899, lng: 174.926 },
  { suburb: "Panmure", city: "Auckland", lat: -36.901, lng: 174.853 },
  { suburb: "Avondale", city: "Auckland", lat: -36.882, lng: 174.684 },
  { suburb: "Manukau", city: "Auckland", lat: -36.992, lng: 174.88 },
  { suburb: "Papakura", city: "Auckland", lat: -37.065, lng: 174.944 },
  { suburb: "Takapuna", city: "Auckland", lat: -36.787, lng: 174.777 },
  { suburb: "Henderson", city: "Auckland", lat: -36.86, lng: 174.618 },
  // Wellington
  { suburb: "Wellington Central", city: "Wellington", lat: -41.287, lng: 174.776 },
  { suburb: "Te Aro", city: "Wellington", lat: -41.293, lng: 174.775 },
  { suburb: "Karori", city: "Wellington", lat: -41.284, lng: 174.744 },
  { suburb: "Newtown", city: "Wellington", lat: -41.304, lng: 174.78 },
  { suburb: "Miramar", city: "Wellington", lat: -41.317, lng: 174.817 },
  { suburb: "Lower Hutt", city: "Wellington", lat: -41.217, lng: 174.911 },
  { suburb: "Upper Hutt", city: "Wellington", lat: -41.124, lng: 175.071 },
  { suburb: "Porirua", city: "Wellington", lat: -41.132, lng: 174.84 },
  // Christchurch
  { suburb: "Christchurch Central", city: "Christchurch", lat: -43.531, lng: 172.637 },
  { suburb: "Riccarton", city: "Christchurch", lat: -43.523, lng: 172.599 },
  { suburb: "Sydenham", city: "Christchurch", lat: -43.55, lng: 172.635 },
  { suburb: "Papanui", city: "Christchurch", lat: -43.492, lng: 172.619 },
  { suburb: "Linwood", city: "Christchurch", lat: -43.529, lng: 172.666 },
  { suburb: "Cashmere", city: "Christchurch", lat: -43.578, lng: 172.623 },
  // Hamilton
  { suburb: "Hamilton Central", city: "Hamilton", lat: -37.787, lng: 175.279 },
  { suburb: "Hamilton East", city: "Hamilton", lat: -37.787, lng: 175.299 },
  { suburb: "Flagstaff", city: "Hamilton", lat: -37.756, lng: 175.269 },
  // Tauranga
  { suburb: "Tauranga Central", city: "Tauranga", lat: -37.686, lng: 176.167 },
  { suburb: "Mount Maunganui", city: "Tauranga", lat: -37.642, lng: 176.184 },
  { suburb: "Papamoa", city: "Tauranga", lat: -37.722, lng: 176.284 },
  // Dunedin
  { suburb: "Dunedin Central", city: "Dunedin", lat: -45.874, lng: 170.504 },
  { suburb: "North Dunedin", city: "Dunedin", lat: -45.857, lng: 170.518 },
  { suburb: "Mosgiel", city: "Dunedin", lat: -45.871, lng: 170.352 },
  // Palmerston North
  { suburb: "Palmerston North Central", city: "Palmerston North", lat: -40.355, lng: 175.609 },
  { suburb: "Milson", city: "Palmerston North", lat: -40.328, lng: 175.585 },
  { suburb: "Terrace End", city: "Palmerston North", lat: -40.346, lng: 175.626 },
  // Queenstown
  { suburb: "Queenstown Central", city: "Queenstown", lat: -45.032, lng: 168.662 },
  { suburb: "Frankton", city: "Queenstown", lat: -45.022, lng: 168.74 },
];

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

const CENTROIDS_BY_KEY: ReadonlyMap<string, SuburbCentroid> = new Map(
  NZ_SUBURB_CENTROIDS.map((entry) => [
    centroidKey(
      normalizeSuburbName(entry.suburb)!,
      normalizeSuburbName(entry.city)!,
    ),
    entry,
  ]),
);

/**
 * 按 suburb 与 city 查中心点：两边都归一化后精确匹配（一个 suburb 只在
 * 它自己的 city 下有效）。查不到（表未覆盖、city 不符、空串、非字符串）
 * 一律 undefined——查不到的 Job 对所有 Worker 不可见（GLOSSARY
 * 「Service Area」），偏保守的一侧。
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
  const entry = CENTROIDS_BY_KEY.get(
    centroidKey(normalizedSuburb, normalizedCity),
  );
  // 返回副本：调用方改坐标不能污染内置表。
  return entry === undefined ? undefined : { lat: entry.lat, lng: entry.lng };
}
