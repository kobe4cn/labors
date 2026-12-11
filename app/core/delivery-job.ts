// 送货类 Job 的送货字段校验（#474，#12 的决定 2/3/4）：delivery 类 Job
// 发布时必填送达地址、Pickup Reference、货物尺寸与重量，缺字段或格式
// 不对就在扣款前拒绝（不扣款、不建单）。取货地址沿用现有 address 四
// 字段（Service Area 照旧按它判断），不在这里校验；所需 Equipment 照
// 旧可以为空（#381）。报错文案不带输入值（隐私与注入面）。

import { normalizeJobAddress, type JobAddress } from "./job-address";
import { PublishJobRejectedError } from "./marketplace/jobs";

/** 规范化后的送货字段：形状与 Job 上的 7 个送货列一致（扁平）。 */
export interface DeliveryFields {
  dropoffStreet: string;
  dropoffSuburb: string;
  dropoffCity: string;
  dropoffPostcode: string;
  pickupReference: string;
  cargoSize: string;
  cargoWeightKg: number;
}

/**
 * Pickup Reference 的字符白名单（#474 的 sandcastle:decided）：trim 后
 * 1–64 个字符，只允许 ASCII 字母、数字、空格和 `. _ - #`。白名单同时
 * 挡下斜杠、反斜杠与非 ASCII 近形字符——只禁反斜杠拦不住 "//"。
 */
const PICKUP_REFERENCE = /^[A-Za-z0-9 ._#-]{1,64}$/;

/** 货物尺寸是自由文本（#12 的决定 3）：trim 后 1–100 个字符。 */
const MAX_CARGO_SIZE_LENGTH = 100;

/** 货物重量（整数 kg，#12 的决定 3）：1–10000，字符串只认 ASCII 数字。 */
const MIN_CARGO_WEIGHT_KG = 1;
const MAX_CARGO_WEIGHT_KG = 10_000;
const CARGO_WEIGHT_STRING = /^[0-9]{1,5}$/;

/** C0 控制字符（U+0000–U+001F）和 DEL（U+007F）。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** 缺字段（undefined / null / 空串）与格式非法各用一个错误码（#474）。 */
function missing(field: "dropoffAddress" | "pickupReference" | "cargoSize" | "cargoWeightKg"): never {
  throw new PublishJobRejectedError(field, "deliveryFieldMissing");
}

function invalid(field: "dropoffAddress" | "pickupReference" | "cargoSize" | "cargoWeightKg"): never {
  throw new PublishJobRejectedError(field, "deliveryFieldInvalid");
}

function normalizePickupReference(raw: unknown): string {
  if (raw === undefined || raw === null) {
    missing("pickupReference");
  }
  if (typeof raw !== "string") {
    invalid("pickupReference");
  }
  const value = raw.trim();
  if (value === "") {
    missing("pickupReference");
  }
  if (!PICKUP_REFERENCE.test(value)) {
    invalid("pickupReference");
  }
  return value;
}

function normalizeCargoSize(raw: unknown): string {
  if (raw === undefined || raw === null) {
    missing("cargoSize");
  }
  if (typeof raw !== "string") {
    invalid("cargoSize");
  }
  const value = raw.trim();
  if (value === "") {
    missing("cargoSize");
  }
  if (value.length > MAX_CARGO_SIZE_LENGTH || CONTROL_CHARS.test(value)) {
    invalid("cargoSize");
  }
  return value;
}

function normalizeCargoWeightKg(raw: unknown): number {
  if (raw === undefined || raw === null) {
    missing("cargoWeightKg");
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) {
      invalid("cargoWeightKg");
    }
    if (raw < MIN_CARGO_WEIGHT_KG || raw > MAX_CARGO_WEIGHT_KG) {
      invalid("cargoWeightKg");
    }
    return raw;
  }
  if (typeof raw === "string") {
    const value = raw.trim();
    if (value === "") {
      missing("cargoWeightKg");
    }
    // 只认 ASCII 数字串（最多 5 位）：全角数字、科学计数、小数点、
    // 正负号一律不认，转成数字后还要落在上下限内。
    if (!CARGO_WEIGHT_STRING.test(value)) {
      invalid("cargoWeightKg");
    }
    const weight = Number(value);
    if (weight < MIN_CARGO_WEIGHT_KG || weight > MAX_CARGO_WEIGHT_KG) {
      invalid("cargoWeightKg");
    }
    return weight;
  }
  invalid("cargoWeightKg");
}

/**
 * 校验并规范化未受信任的送货字段输入（#474）：categoryId 不是
 * "delivery"（按 categoryId 判断、不按 evidenceType，搬运 moving 不算）
 * 时返回 undefined、不读 input——别的 Category 传这些字段不保存
 * （#12 的决定 7）。input 不是对象时按 pickupReference 缺失处理。
 * 送达地址复用 normalizeJobAddress（#163）：它抛的普通 Error 统一转成
 * PublishJobRejectedError，不向调用方漏出第二种错误类型。
 */
export function normalizeDeliveryFields(
  categoryId: string,
  input: unknown,
): DeliveryFields | undefined {
  if (categoryId !== "delivery") {
    return undefined;
  }
  if (typeof input !== "object" || input === null) {
    missing("pickupReference");
  }
  const record = input as Record<string, unknown>;

  const rawDropoff = record.dropoff;
  if (rawDropoff === undefined || rawDropoff === null) {
    missing("dropoffAddress");
  }
  let dropoff: JobAddress;
  try {
    dropoff = normalizeJobAddress(rawDropoff);
  } catch {
    invalid("dropoffAddress");
  }

  return {
    dropoffStreet: dropoff.street,
    dropoffSuburb: dropoff.suburb,
    dropoffCity: dropoff.city,
    dropoffPostcode: dropoff.postcode,
    pickupReference: normalizePickupReference(record.pickupReference),
    cargoSize: normalizeCargoSize(record.cargoSize),
    cargoWeightKg: normalizeCargoWeightKg(record.cargoWeightKg),
  };
}
