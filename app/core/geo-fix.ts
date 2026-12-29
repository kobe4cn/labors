/**
 * 浏览器定位（#165）：Check-in 与 Completion Evidence 可选携带的
 * 定位规范化。定位是隐私数据（#40 人的决定 2-A）：校验失败的报错
 * 文案只写字段名和问题类别，绝不带坐标值；调用方同样不得把定位
 * 打进日志。拒绝授权或拿不到定位时允许提交（调用方不传 location，
 * 记为「未提供定位」）；传了但不合法的定位整单拒绝、不产生副作用
 * （#40 的 sandcastle:decided 评论），不静默当成未提供。
 */

import type { LatLng } from "./geo";
import type { GeoFix } from "./ports";

/** 坐标保留的小数位数（#40 决定 2-A）。 */
const COORDINATE_DECIMALS = 4;

/**
 * 精度上限（米，#240）：浏览器正常给不出更大的值；更大的 accuracyM
 * 之后落库到 integer 列会溢出，所以入口整单拒绝。
 */
const MAX_ACCURACY_M = 100_000;

/** 采集时间允许超前服务端时钟的容差（#240）：设备时钟略快照收。 */
const CAPTURED_AT_FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;

/**
 * 采集时间的下限（#241 评审）：不早于 1970-01-01 UTC。浏览器定位给不出
 * 更早的值，而超范围的 Date（如 new Date(-8.64e15)，公元前 27 万年）在
 * 本票落库后会超出 PostgreSQL timestamptz 下界——照片已经上传、状态
 * 已要推进时才写库失败，变成带副作用的 500，所以在入口整单拒绝。
 */
const MIN_CAPTURED_AT_MS = 0;

/** 定位字段的取值范围：纬度 ±90、经度 ±180（精度非负单独判）。 */
const RANGES = {
  lat: [-90, 90],
  lng: [-180, 180],
} as const;

/** 数字必须是有限的 number：字符串数字、数组、NaN、Infinity 都拒。 */
function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 四舍五入到固定小数位，-0 归成 0（避免存储与展示出现负零）。 */
function roundCoordinate(value: number): number {
  const factor = 10 ** COORDINATE_DECIMALS;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

/**
 * 坐标按落库精度（4 位小数）规范化（#3347）：偏离判定与距离显示都用
 * 落库精度坐标，工人端拿浏览器原始坐标判定、服务端按落库坐标重算，
 * 两边结论才一致。对已落库坐标幂等；负零照 roundCoordinate 归 0。
 */
export function snapLatLng(point: LatLng): LatLng {
  return { lat: roundCoordinate(point.lat), lng: roundCoordinate(point.lng) };
}

/**
 * 校验并规范化未受信任的定位输入：非法抛 Error（文案不含坐标值）。
 * 坐标四舍五入到 4 位小数，精度取整（米），上限 100000 米；采集时间
 * 不得晚于 `now` + 24h（设备误差容差），也不得早于 1970-01-01（超出
 * timestamptz 落库范围，#241 评审）；两者之间偏旧照收（#240）。
 */
export function normalizeGeoFix(input: unknown, now: Date): GeoFix {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input)
  ) {
    throw new Error(
      "location must be an object with lat, lng, accuracyM and capturedAt",
    );
  }
  const record = input as Record<string, unknown>;

  const lat = coordinate(record.lat, "lat");
  const lng = coordinate(record.lng, "lng");

  const rawAccuracyM = record.accuracyM;
  if (!finiteNumber(rawAccuracyM) || rawAccuracyM < 0) {
    throw new Error("location.accuracyM must be a non-negative finite number");
  }
  if (rawAccuracyM > MAX_ACCURACY_M) {
    throw new Error(
      `location.accuracyM must be at most ${MAX_ACCURACY_M} meters`,
    );
  }

  const rawCapturedAt = record.capturedAt;
  if (
    !(rawCapturedAt instanceof Date) ||
    Number.isNaN(rawCapturedAt.getTime())
  ) {
    throw new Error("location.capturedAt must be a valid Date");
  }
  if (rawCapturedAt.getTime() < MIN_CAPTURED_AT_MS) {
    throw new Error("location.capturedAt must not be before 1970-01-01");
  }
  if (
    rawCapturedAt.getTime() >
    now.getTime() + CAPTURED_AT_FUTURE_TOLERANCE_MS
  ) {
    throw new Error(
      "location.capturedAt must not be more than 24h in the future",
    );
  }

  return {
    lat,
    lng,
    accuracyM: Math.round(rawAccuracyM),
    capturedAt: rawCapturedAt,
  };
}

/** 数值字段：有限数字且在取值范围内，四舍五入到 4 位小数。 */
function coordinate(value: unknown, field: keyof typeof RANGES): number {
  const [min, max] = RANGES[field];
  if (!finiteNumber(value) || value < min || value > max) {
    throw new Error(
      `location.${field} must be a finite number between ${min} and ${max}`,
    );
  }
  return roundCoordinate(value);
}
