// Auto-Grab Rule 表单（#1906，ADR 0014）的解析与校验：纯函数，路由
// action 与测试直接调；页面由「页面」子票接上——action 先调本函数，
// 通过后再调 saveAutoGrabRule（#1905 验收后续评论说的「命令层校验」，
// 见本票 decided 评论 6）。不读库、不读时钟：平台上限与 Worker 已获
// 资格的 Category 集合由调用方传进来（config 来自 autoGrabConfig，
// 资格集合来自 qualifiedCategoryIds / validCredentialTypeIdsFor）。
// 本模块是规则内容（Category 资格、时段、与平台上限的关系）的唯一
// 校验关口：表 auto_grab_rules 只兜底枚举与非负（#1905），删掉任何
// 一处检查对应的用例都会变红。
//
// 结构照 sms-preferences-form.ts（取单值、失败回填、错误码挂在字段
// 上）：第一遍取值并回填，第二遍逐字段先格式后范围。所有字段必填
// （空串也是 invalid）——没有「不限」形态，规则要么完整要么不保存；
// 停用走「启停」子票加的开关，不用 0 上限表达（decided 1）。
// serviceArea 时忽略提交的最大距离（缺键、空串、垃圾值都不报错，
// decided 4：页面切单选时隐藏的输入框可能还留着值），成功结果不带
// maxDistanceKm 键——PG 读回 NULL 也不带键，与契约测试一致。
import type { AutoGrabEligibility, AutoGrabIneligibleReason } from "../core/auto-grab-eligibility";
import type { AutoGrabConfig } from "../core/ports/open-phase";
import type { AutoGrabRule } from "../core/ports/worker-profile";
import { MAX_JOB_PRICE_CENTS } from "../core/money";
import { parseNzdToCents } from "../i18n/money";
import { singleString } from "../operator/category-form";
import { MAX_RADIUS_KM, MIN_RADIUS_KM } from "./profile-form";

/** 两单最小间隔的上界（分钟，decided 2：一天，超长数字串进不了 integer 列）。 */
export const MAX_INTERVAL_MINUTES = 1440;

export type AutoGrabRuleField =
  | "categoryIds"
  | "areaMode"
  | "maxDistanceKm"
  | "minPrice"
  | "days"
  | "startTime"
  | "endTime"
  | "dailyCap"
  | "minIntervalMinutes"
  | "enabled";

/**
 * 错误码：invalid 是非字符串 / 重复提交 / 缺失 / 格式（含 days 的
 * 0–6 与不重复、areaMode 枚举、HH:MM、整数形态、enabled 只认恰好一
 * 个 "on"）；aboveCap 只给 dailyCap 过平台上限；belowMin 只给
 * minIntervalMinutes 低于平台最低值；notQualified 只给 categoryIds
 * 不在资格集合里（存在但没资格与不存在区分不出，decided 5）；
 * startNotBeforeEnd 只给开始不早于结束（挂在 endTime 上）；negative
 * 只给 minPrice 负数；outOfRange 给过了格式但数值越界（dailyCap 0、
 * minInterval > 1440、minPrice 过 MAX_JOB_PRICE_CENTS、maxDistanceKm
 * 出 1–200）；notEligible 只给 enabled——没资格的 Worker 要从关改开
 * （#1908，资格由调用方在服务端现算后经 decideAutoGrabEnabled 判定）。
 */
export type AutoGrabRuleError =
  | "invalid"
  | "aboveCap"
  | "belowMin"
  | "notQualified"
  | "startNotBeforeEnd"
  | "negative"
  | "outOfRange"
  | "notEligible";

/** 解析结果：成功给规则（不含 workerId / enabled，由调用方补）。 */
export type AutoGrabRuleFormResult =
  | { ok: true; rule: Omit<AutoGrabRule, "workerId" | "enabled"> }
  | {
      ok: false;
      errors: Partial<Record<AutoGrabRuleField, AutoGrabRuleError>>;
      /** 失败时回填表单的值：单值原样字符串（非字符串记空串），多选只含字符串条目。 */
      values: Record<string, string | string[]>;
    };

export interface AutoGrabRuleFormContext {
  /** 平台参数（dailyCap、minIntervalMinutes 用到）。 */
  config: AutoGrabConfig;
  /** Worker 已获资格的 Category id 集合（app/core/auto-grab-rule-categories.ts）。 */
  qualifiedCategoryIds: ReadonlySet<string>;
}

// 合法 "HH:MM"（00:00–23:59）：定长两位、只认 ASCII 数字（全角数字 /
// 全角冒号一律不匹配）。app/worker/sms-preferences-form.ts 与
// app/core/quiet-hours.ts 各有一份同形正则，那边刻意不导出——这里照抄
// 同一份（改其中一处要同步），定长两位也让开始 / 结束能直接比字符串。
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
// 整数字段（dailyCap、minIntervalMinutes、maxDistanceKm）只认 ASCII
// 数字（全角数字、小数点、指数、符号、前后空白一律挡下），与
// profile-form.ts 的 RADIUS_FORMAT 同口径；数值是否越界另查。
const INTEGER_FORMAT = /^[0-9]+$/;
// days 只认单个数字 0–6：两位及以上的 "07" 一并挡下。
const DAY_FORMAT = /^[0-6]$/;

/**
 * 整数字段：过了严格格式再转数字；超出 safe integer（超长数字串在
 * 双精度浮点里已丢精度）返回 null，调用方按格式错误处理，不让不精确
 * 的数进 integer 列。
 */
function parseInteger(raw: string): number | null {
  if (!INTEGER_FORMAT.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/** 单值字段名（maxDistanceKm 单独处理，见下）。 */
const SINGLE_FIELDS = [
  "areaMode",
  "minPrice",
  "startTime",
  "endTime",
  "dailyCap",
  "minIntervalMinutes",
] as const;

export function parseAutoGrabRuleForm(
  form: FormData,
  ctx: AutoGrabRuleFormContext,
): AutoGrabRuleFormResult {
  const errors: Partial<Record<AutoGrabRuleField, AutoGrabRuleError>> = {};
  const values: Record<string, string | string[]> = {
    categoryIds: [],
    areaMode: "",
    maxDistanceKm: "",
    minPrice: "",
    days: [],
    startTime: "",
    endTime: "",
    dailyCap: "",
    minIntervalMinutes: "",
  };

  // ---- 第一遍：取值并回填。单值字段必须恰好一个字符串（File、重复
  // 提交、缺失都记 invalid），多选只留字符串条目供 400 回填。
  const raws: Partial<Record<AutoGrabRuleField, string>> = {};
  for (const field of SINGLE_FIELDS) {
    const raw = singleString(form, field);
    if (raw === null) {
      errors[field] = "invalid";
    } else {
      raws[field] = raw;
      values[field] = raw;
    }
  }

  // categoryIds：至少一个；每个都要在资格集合里；同一 id 重复提交、
  // File 条目按 invalid（同 parseWorkerProfileForm 的多选约定）。
  const categoryKept: string[] = [];
  const seenCategories = new Set<string>();
  let categoryHasNonString = false;
  let categoryHasDuplicate = false;
  let categoryHasUnqualified = false;
  for (const entry of form.getAll("categoryIds")) {
    if (typeof entry !== "string") {
      categoryHasNonString = true;
      continue;
    }
    categoryKept.push(entry);
    if (seenCategories.has(entry)) {
      categoryHasDuplicate = true;
      continue;
    }
    seenCategories.add(entry);
    if (!ctx.qualifiedCategoryIds.has(entry)) {
      categoryHasUnqualified = true;
    }
  }
  values.categoryIds = categoryKept;
  if (categoryKept.length === 0 || categoryHasNonString || categoryHasDuplicate) {
    errors.categoryIds = "invalid";
  } else if (categoryHasUnqualified) {
    errors.categoryIds = "notQualified";
  }
  const qualifiedCategoryIds = [...seenCategories];

  // days：0–6 且至少一天、不重复（0=周日 … 6=周六）。
  const daysKept: string[] = [];
  const seenDays = new Set<string>();
  let daysInvalid = false;
  for (const entry of form.getAll("days")) {
    if (typeof entry !== "string" || !DAY_FORMAT.test(entry)) {
      daysInvalid = true;
      continue;
    }
    daysKept.push(entry);
    if (seenDays.has(entry)) {
      daysInvalid = true;
      continue;
    }
    seenDays.add(entry);
  }
  values.days = daysKept;
  if (daysKept.length === 0 || daysInvalid) {
    errors.days = "invalid";
  }
  const days = [...seenDays].map(Number);

  // ---- 第二遍：逐字段校验（先格式后范围）。每一处都用 errors 里还没
  // 挂错做前提——取值阶段已经 invalid 的字段不再叠加范围错误。

  // 地区方式：只能是两个枚举值。
  const areaMode = raws.areaMode;
  let areaModeValue: "serviceArea" | "maxDistance" | undefined;
  if (areaMode !== undefined && errors.areaMode === undefined) {
    if (areaMode === "serviceArea" || areaMode === "maxDistance") {
      areaModeValue = areaMode;
    } else {
      errors.areaMode = "invalid";
    }
  }

  // 最大距离：只在 maxDistance 模式下必填且 1–200 的整数；serviceArea
  // 整个忽略（decided 4），缺键也不报错，所以不进 SINGLE_FIELDS。
  const distanceRaw = singleString(form, "maxDistanceKm");
  if (distanceRaw !== null) {
    values.maxDistanceKm = distanceRaw;
  }
  let distanceValue: number | undefined;
  if (areaModeValue === "maxDistance") {
    const distance = distanceRaw === null ? null : parseInteger(distanceRaw);
    if (distance === null) {
      errors.maxDistanceKm = "invalid";
    } else if (distance < MIN_RADIUS_KM || distance > MAX_RADIUS_KM) {
      errors.maxDistanceKm = "outOfRange";
    } else {
      distanceValue = distance;
    }
  }

  // 时段：各自过 HH:MM；开始不早于结束（相等、跨午夜）挂 endTime。
  const startTime = raws.startTime;
  const endTime = raws.endTime;
  let startTimeValue: string | undefined;
  let endTimeValue: string | undefined;
  if (startTime !== undefined && errors.startTime === undefined) {
    if (HH_MM.test(startTime)) {
      startTimeValue = startTime;
    } else {
      errors.startTime = "invalid";
    }
  }
  if (endTime !== undefined && errors.endTime === undefined) {
    if (HH_MM.test(endTime)) {
      endTimeValue = endTime;
    } else {
      errors.endTime = "invalid";
    }
  }
  if (
    startTimeValue !== undefined &&
    endTimeValue !== undefined &&
    startTimeValue >= endTimeValue
  ) {
    errors.endTime = "startNotBeforeEnd";
  }

  // 最低价格：NZD 文本。负数单独给 negative（开头是 - 且去掉后是合法
  // 金额，-1、-0.01 都算）；去掉后也不合法的（-abc）还是格式错。
  const minPrice = raws.minPrice;
  let minPriceCents: number | undefined;
  if (minPrice !== undefined && errors.minPrice === undefined) {
    const stripped =
      minPrice.startsWith("-") && parseNzdToCents(minPrice.slice(1)) !== null;
    const cents = parseNzdToCents(minPrice);
    if (stripped) {
      errors.minPrice = "negative";
    } else if (cents === null) {
      errors.minPrice = "invalid";
    } else if (cents > MAX_JOB_PRICE_CENTS) {
      errors.minPrice = "outOfRange";
    } else {
      minPriceCents = cents;
    }
  }

  // 每天上限：整数、1–平台上限（0 报 outOfRange，decided 1）。
  const dailyCap = raws.dailyCap;
  let dailyCapValue: number | undefined;
  if (dailyCap !== undefined && errors.dailyCap === undefined) {
    const value = parseInteger(dailyCap);
    if (value === null) {
      errors.dailyCap = "invalid";
    } else if (value === 0) {
      errors.dailyCap = "outOfRange";
    } else if (value > ctx.config.dailyCap) {
      errors.dailyCap = "aboveCap";
    } else {
      dailyCapValue = value;
    }
  }

  // 两单最小间隔：整数、不低于平台最低、不超过一天（decided 2）。
  const minInterval = raws.minIntervalMinutes;
  let minIntervalValue: number | undefined;
  if (minInterval !== undefined && errors.minIntervalMinutes === undefined) {
    const value = parseInteger(minInterval);
    if (value === null) {
      errors.minIntervalMinutes = "invalid";
    } else if (value < ctx.config.minIntervalMinutes) {
      errors.minIntervalMinutes = "belowMin";
    } else if (value > MAX_INTERVAL_MINUTES) {
      errors.minIntervalMinutes = "outOfRange";
    } else {
      minIntervalValue = value;
    }
  }

  // errors 为空时上面每个字段都已解析成功；TS 收口分支走不到。
  if (
    Object.keys(errors).length > 0 ||
    areaModeValue === undefined ||
    dailyCapValue === undefined ||
    minIntervalValue === undefined ||
    minPriceCents === undefined ||
    startTimeValue === undefined ||
    endTimeValue === undefined ||
    (areaModeValue === "maxDistance" && distanceValue === undefined)
  ) {
    return { ok: false, errors, values };
  }

  const rule: Omit<AutoGrabRule, "workerId" | "enabled"> = {
    categoryIds: qualifiedCategoryIds,
    areaMode: areaModeValue,
    minPriceCents,
    days,
    startTime: startTimeValue,
    endTime: endTimeValue,
    dailyCap: dailyCapValue,
    minIntervalMinutes: minIntervalValue,
  };
  // serviceArea 不放 maxDistanceKm 键（连 undefined 都不放），与 PG 读回
  // NULL 的形态一致。
  if (areaModeValue === "maxDistance") {
    rule.maxDistanceKm = distanceValue;
  }
  return { ok: true, rule };
}

/** parseAutoGrabEnabled 的结果：拿到表单要的开关状态，或解析失败。 */
export type AutoGrabEnabledParseResult =
  | { ok: true; requested: boolean }
  | { ok: false };

/**
 * 启停开关（#1908）的解析：checkbox 不勾选时不随表单提交，所以字段
 * 缺省是合法的 false——先用 has 区分「缺省」与「重复 / File」（后者
 * singleString 回 null）。恰好一个 "on" 是 true；其余（"true"、空串、
 * 控制字符、超长串、同名提交两次、File 条目）都算 invalid，调用方按
 * `enabled: "invalid"` 返回 400。HTML 表单里 checkbox 的提交值就是
 * "on"，不认别的写法。
 */
export function parseAutoGrabEnabled(
  form: FormData,
): AutoGrabEnabledParseResult {
  if (!form.has("enabled")) {
    return { ok: true, requested: false };
  }
  const raw = singleString(form, "enabled");
  if (raw === null) {
    return { ok: false };
  }
  return raw === "on" ? { ok: true, requested: true } : { ok: false };
}

/** decideAutoGrabEnabled 的结果：按决定后的值保存，或拒绝及原因。 */
export type AutoGrabEnabledDecision =
  | { ok: true; enabled: boolean }
  | { ok: false; reason: AutoGrabIneligibleReason };

/**
 * 启停决定（#1908，ADR 0014「资格」）：唯一拒绝的情况是「没资格、
 * 表单要启用、库里原来不是启用」——已暂停的 Worker 可以停用；已暂停
 * 时保存其他字段、开关保持开，规则仍是启用（资格恢复后自动生效）；
 * 有资格时按表单的值保存。eligibility 由调用方在服务端现算，不信
 * 表单与 loader 下发的值。
 */
export function decideAutoGrabEnabled(input: {
  requested: boolean;
  stored: boolean;
  eligibility: AutoGrabEligibility;
}): AutoGrabEnabledDecision {
  if (!input.eligibility.ok && input.requested && !input.stored) {
    return { ok: false, reason: input.eligibility.reason };
  }
  return { ok: true, enabled: input.requested };
}
