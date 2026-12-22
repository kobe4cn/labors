// 运营后台编辑 Category 参数的表单解析（#180）：纯函数，路由 action 与
// 测试都直接调。金额复用 parseNzdToCents（已拒负数、3 位小数、全角数字、
// 空白），整数按 1–3 位 ASCII 数字先挡格式再查范围，证据类型走白名单——
// 非法值在应用层拦下（返回 400），不落到 categories 表 CHECK 约束的
// 23514 变 5xx。不 trim：首尾带空白一律判错（#180 决定评论 2），所有
// 字段行为一致。范围上限是 #8 决定评论里的占位值。
import { MAX_JOB_PRICE_CENTS, type Cents } from "../core/money";
import { MAX_NO_SHOW_GRACE_MINUTES } from "../core/no-show";
import type { CategoryEvidenceType, CategoryParams } from "../core/ports";
import { parseNzdToCents } from "../i18n/money";

export type CategoryField =
  | "callOutFee"
  | "minPhotos"
  | "priceGuideMin"
  | "priceGuideMax"
  | "warrantyDays"
  | "feePercent"
  | "feeFixed"
  | "evidenceType"
  | "noShowGraceMinutes";

export type CategoryErrorCode =
  | "invalid"
  | "outOfRange"
  | "priceGuideIncomplete"
  | "priceGuideOrder";

export type CategoryFormResult =
  | { ok: true; params: CategoryParams }
  | {
      ok: false;
      errors: Partial<Record<CategoryField, CategoryErrorCode>>;
      /** 用户原样输入，失败时回填表单（非字符串值记成空串）。 */
      values: Record<CategoryField, string>;
    };

/** Call-out Fee 上限：NZ$1,000（占位上限，#8 的决定）。 */
const MAX_CALL_OUT_FEE_CENTS: Cents = 100_000;
/** Service Fee 固定额上限：NZ$10。 */
const MAX_FEE_FIXED_CENTS: Cents = 1_000;
/** Service Fee 百分比上限：30%（bps）。 */
const MAX_FEE_PERCENT_BPS = 3_000;
/** 最少照片张数上限。 */
const MAX_MIN_PHOTOS = 20;
/** 质保期上限（天）。 */
const MAX_WARRANTY_DAYS = 365;

/** 证据类型白名单：与 categories 表的 CHECK 约束保持一致。 */
const EVIDENCE_TYPES: readonly CategoryEvidenceType[] = [
  "pickup-delivery",
  "before-after",
];

/** 整数（张数、天数）：1–3 位 ASCII 数字；位数先挡格式，再查范围。 */
const SMALL_INT = /^\d{1,3}$/;

const EMPTY_VALUES: Record<CategoryField, string> = {
  callOutFee: "",
  minPhotos: "",
  priceGuideMin: "",
  priceGuideMax: "",
  warrantyDays: "",
  feePercent: "",
  feeFixed: "",
  evidenceType: "",
  noShowGraceMinutes: "",
};

/**
 * 可选字段（#2545）：表单里完全没有这个键时不报错、params 也不带，
 * 仓储保留旧值 / 新建取列默认 30——新建类别页不提交它（本票
 * sandcastle:decided 评论选 A）。有键时照常严格校验，空串不算缺键。
 */
const OPTIONAL_FIELDS: ReadonlySet<CategoryField> = new Set(["noShowGraceMinutes"]);

/**
 * 取一个字段：必须恰好一个值且是字符串。File 上传、同名字段重复提交
 * （getAll 长度不是 1）都算 invalid——只留一个合法值会放行数组形态的
 * 篡改（nonStrings 里的「只有一个合法值的数组」）。#364 起新增页的
 * id 与名称字段复用同一套「单值且字符串」规则，不另抄一份。
 */
export function singleString(form: FormData, name: string): string | null {
  const all = form.getAll(name);
  if (all.length !== 1 || typeof all[0] !== "string") {
    return null;
  }
  return all[0];
}

/**
 * 参数字段的回填值（#364）：单值字符串原样、非字符串 / 重复键记空串
 * ——与 parseCategoryForm 第一遍同一语义。参数合法而 id / 名称非法时，
 * 新增页的 400 也要回填参数字段，所以成功结果之外也能取回填值。
 */
export function categoryFormValues(
  form: FormData,
): Record<CategoryField, string> {
  const values = { ...EMPTY_VALUES };
  for (const name of Object.keys(EMPTY_VALUES) as CategoryField[]) {
    const raw = singleString(form, name);
    if (raw !== null) {
      values[name] = raw;
    }
  }
  return values;
}

/**
 * 金额 / 百分比字段：parseNzdToCents 先挡非数字形态（含全角数字、
 * 空白、负号），再查上限；下限 0 由解析的正则保证（不吃负数）。
 */
function parseAmount(
  raw: string,
  max: number,
): { value: number } | { error: "invalid" | "outOfRange" } {
  const cents = parseNzdToCents(raw);
  if (cents === null) {
    return { error: "invalid" };
  }
  if (cents > max) {
    return { error: "outOfRange" };
  }
  return { value: cents };
}

/** 整数字段（张数、天数）：同上，先格式后范围。 */
function parseSmallInt(
  raw: string,
  max: number,
): { value: number } | { error: "invalid" | "outOfRange" } {
  if (!SMALL_INT.test(raw)) {
    return { error: "invalid" };
  }
  const parsed = Number(raw);
  if (parsed > max) {
    return { error: "outOfRange" };
  }
  return { value: parsed };
}

export function parseCategoryForm(form: FormData): CategoryFormResult {
  const values = { ...EMPTY_VALUES };
  const errors: Partial<Record<CategoryField, CategoryErrorCode>> = {};

  // 第一遍：每个字段取唯一字符串值。取不到（File / 重复）记 invalid，
  // 字符串原样进 values 供 400 回填。
  const raws: Partial<Record<CategoryField, string>> = {};
  for (const name of Object.keys(EMPTY_VALUES) as CategoryField[]) {
    if (OPTIONAL_FIELDS.has(name) && !form.has(name)) {
      continue;
    }
    const raw = singleString(form, name);
    if (raw === null) {
      errors[name] = "invalid";
    } else {
      raws[name] = raw;
      values[name] = raw;
    }
  }

  // 第二遍：单字段解析（Price Guide 的两端组合放到第三遍）。
  const callOutFee =
    raws.callOutFee === undefined
      ? undefined
      : parseAmount(raws.callOutFee, MAX_CALL_OUT_FEE_CENTS);
  if (callOutFee && "error" in callOutFee) {
    errors.callOutFee = callOutFee.error;
  }
  const feeFixed =
    raws.feeFixed === undefined
      ? undefined
      : parseAmount(raws.feeFixed, MAX_FEE_FIXED_CENTS);
  if (feeFixed && "error" in feeFixed) {
    errors.feeFixed = feeFixed.error;
  }
  // 百分比用 parseNzdToCents 解析："5.25" → 525 正好是 bps（#180 指引）。
  const feePercent =
    raws.feePercent === undefined
      ? undefined
      : parseAmount(raws.feePercent, MAX_FEE_PERCENT_BPS);
  if (feePercent && "error" in feePercent) {
    errors.feePercent = feePercent.error;
  }
  const minPhotos =
    raws.minPhotos === undefined
      ? undefined
      : parseSmallInt(raws.minPhotos, MAX_MIN_PHOTOS);
  if (minPhotos && "error" in minPhotos) {
    errors.minPhotos = minPhotos.error;
  }
  const warrantyDays =
    raws.warrantyDays === undefined
      ? undefined
      : parseSmallInt(raws.warrantyDays, MAX_WARRANTY_DAYS);
  if (warrantyDays && "error" in warrantyDays) {
    errors.warrantyDays = warrantyDays.error;
  }
  const noShowGraceMinutes =
    raws.noShowGraceMinutes === undefined
      ? undefined
      : parseSmallInt(raws.noShowGraceMinutes, MAX_NO_SHOW_GRACE_MINUTES);
  if (noShowGraceMinutes && "error" in noShowGraceMinutes) {
    errors.noShowGraceMinutes = noShowGraceMinutes.error;
  }
  if (raws.evidenceType === undefined) {
    // 已在第一遍记 invalid。
  } else if (!EVIDENCE_TYPES.includes(raws.evidenceType as CategoryEvidenceType)) {
    errors.evidenceType = "invalid";
  }

  // 第三遍：Price Guide 两端组合。两端都空是合法的「无区间」——params
  // 不放 priceGuide 键（saveCategory 整体覆盖，不会残留旧区间）；只填
  // 一端落在空的那端；两端都有再看大小关系。
  const guideMin =
    raws.priceGuideMin === undefined || raws.priceGuideMin === ""
      ? undefined
      : parseAmount(raws.priceGuideMin, MAX_JOB_PRICE_CENTS);
  if (guideMin && "error" in guideMin) {
    errors.priceGuideMin = guideMin.error;
  }
  const guideMax =
    raws.priceGuideMax === undefined || raws.priceGuideMax === ""
      ? undefined
      : parseAmount(raws.priceGuideMax, MAX_JOB_PRICE_CENTS);
  if (guideMax && "error" in guideMax) {
    errors.priceGuideMax = guideMax.error;
  }
  const minCents = guideMin && !("error" in guideMin) ? guideMin.value : undefined;
  const maxCents = guideMax && !("error" in guideMax) ? guideMax.value : undefined;
  if (minCents !== undefined && maxCents !== undefined) {
    if (minCents > maxCents) {
      errors.priceGuideMin = "priceGuideOrder";
    }
  } else if (minCents !== undefined && maxCents === undefined && errors.priceGuideMax === undefined) {
    errors.priceGuideMax = "priceGuideIncomplete";
  } else if (maxCents !== undefined && minCents === undefined && errors.priceGuideMin === undefined) {
    errors.priceGuideMin = "priceGuideIncomplete";
  }

  if (
    Object.keys(errors).length > 0 ||
    callOutFee === undefined ||
    !("value" in callOutFee) ||
    feeFixed === undefined ||
    !("value" in feeFixed) ||
    feePercent === undefined ||
    !("value" in feePercent) ||
    minPhotos === undefined ||
    !("value" in minPhotos) ||
    warrantyDays === undefined ||
    !("value" in warrantyDays) ||
    raws.evidenceType === undefined
  ) {
    return { ok: false, errors, values };
  }

  const params: CategoryParams = {
    callOutFee: callOutFee.value,
    minPhotos: minPhotos.value,
    warrantyDays: warrantyDays.value,
    serviceFeeRate: { bps: feePercent.value, fixed: feeFixed.value },
    evidenceType: raws.evidenceType as CategoryEvidenceType,
  };
  if (noShowGraceMinutes !== undefined && "value" in noShowGraceMinutes) {
    params.noShowGraceMinutes = noShowGraceMinutes.value;
  }
  if (minCents !== undefined && maxCents !== undefined) {
    params.priceGuide = { min: minCents, max: maxCents };
  }
  return { ok: true, params };
}
