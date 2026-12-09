/**
 * 浏览器定位（#165）：Check-in 与 Completion Evidence 可选携带的
 * 定位规范化。定位是隐私数据（#40 人的决定 2-A）：校验失败的报错
 * 文案只写字段名和问题类别，绝不带坐标值；调用方同样不得把定位
 * 打进日志。拒绝授权或拿不到定位时允许提交（调用方不传 location，
 * 记为「未提供定位」）；传了但不合法的定位整单拒绝、不产生副作用
 * （#40 的 sandcastle:decided 评论），不静默当成未提供。
 */

import type { GeoFix } from "./ports";

/** 坐标保留的小数位数（#40 决定 2-A）。 */
const COORDINATE_DECIMALS = 4;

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
 * 校验并规范化未受信任的定位输入：非法抛 Error（文案不含坐标值）。
 * 坐标四舍五入到 4 位小数，精度取整（米）。
 */
export function normalizeGeoFix(input: unknown): GeoFix {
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

  const rawCapturedAt = record.capturedAt;
  if (
    !(rawCapturedAt instanceof Date) ||
    Number.isNaN(rawCapturedAt.getTime())
  ) {
    throw new Error("location.capturedAt must be a valid Date");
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
