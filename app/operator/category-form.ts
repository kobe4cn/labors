// 运营后台编辑 Category 参数的表单解析（#180）：纯函数，路由 action 与
// 测试都直接调。金额复用 parseNzdToCents（已拒负数、3 位小数、全角数字、
// 空白），整数按 1–3 位 ASCII 数字先挡格式再查范围，证据类型走白名单——
// 非法值在应用层拦下（返回 400），不落到 categories 表 CHECK 约束的
// 23514 变 5xx。不 trim：首尾带空白一律判错（#180 决定评论 2），所有
// 字段行为一致。费率上限与全局费率共用一套（#2935，core/fee-rates）。
import {
  MAX_FEE_RATE_BPS,
  MAX_FEE_RATE_FIXED_CENTS,
} from "../core/fee-rates";
import { MAX_JOB_PRICE_CENTS, type Cents } from "../core/money";
import { MAX_NO_SHOW_GRACE_MINUTES } from "../core/no-show";
import type {
  CategoryEvidenceType,
  CategoryParams,
  ServiceFeeRate,
} from "../core/ports";
import { parseNzdToCents } from "../i18n/money";

export type CategoryField =
  | "callOutFee"
  | "minPhotos"
  | "priceGuideMin"
  | "priceGuideMax"
  | "warrantyDays"
  | "feeMode"
  | "feePercent"
  | "feeFixed"
  | "evidenceType"
  | "noShowGraceMinutes";

/**
 * 支付手续费区块的表单字段（#3045）：不并进 CategoryField——那套
 * Record 同时是 EMPTY_VALUES 的键集（键集 = 必填判定，#364 起新建页
 * 复用），不提交这些键的新建页（#2937，一律跟随全局）会被打成 400。
 * 三个键在 finance 分支单独读，错误与回填走这组独立的键。
 */
export type CategoryPaymentFeeField =
  | "paymentFeeMode"
  | "paymentFeePercent"
  | "paymentFeeFixed";

export type CategoryErrorCode =
  | "invalid"
  | "outOfRange"
  | "priceGuideIncomplete"
  | "priceGuideOrder";

export type CategoryFormResult =
  | {
      ok: true;
      params: CategoryParams;
      /**
       * true = 本次保存要把 Category 改成「跟随全局」（#2935：财务选了
       * feeMode=global）。只有 true 才带键，与 Category.feeFollowsGlobal
       * 的「没有键 = 单独设置」语义一致；ignore（非财务）按调用方传入的
       * existingFollowsGlobal 回填，缺省（新建页）不带。
       */
      feeFollowsGlobal?: true;
      /**
       * 支付手续费覆盖模式（#3045）：custom / off 才带键，没有键 =
       * 跟随全局——与 Category.paymentFeeMode 同语义（注意与
       * feeFollowsGlobal 的「没有键 = 单独设置」正好方向相反）。
       * ignore（非财务）按调用方传入的 existingPaymentFeeMode 原样带回，
       * 防止整对象覆盖把已有设置重置成跟随全局。
       */
      paymentFeeMode?: "custom" | "off";
      /**
       * 自定义支付手续费费率（#3045）：只在 paymentFeeMode 为 custom 时
       * 带——custom 读表单输入框，键缺失（旧表单）时按 existingPaymentFeeRate
       * 原样带回。
       */
      paymentFeeRate?: ServiceFeeRate;
    }
  | {
      ok: false;
      errors: Partial<
        Record<CategoryField | CategoryPaymentFeeField, CategoryErrorCode>
      >;
      /** 用户原样输入，失败时回填表单（非字符串值记成空串）。 */
      values: Record<CategoryField, string> &
        Partial<Record<CategoryPaymentFeeField, string>>;
    };

/**
 * 费率区块的处理方式（#2935，ADR 0033 第 7 条：Category 单独费率只有
 * 财务能改；#3045 起支付手续费同规则，且非财务提交任何费率键在路由层
 * 一律 403）。缺省（页面测试 / 旧调用）：表单必须带费率字段，没有
 * feeMode。
 * - "finance"：解析 feeMode 单选——global 时不读、不校验费率输入框，
 *   费率保留 existingFee、结果带 feeFollowsGlobal: true；custom 时按新
 *   费率校验；off（#3426「不收」）时不读、不校验费率输入框，费率写
 *   { bps: 0, fixed: 0 }（decided 口径：与手填「自定义 0%」计费完全
 *   相同，存储不另加列）、结果不带 feeFollowsGlobal（没有键 = 单独
 *   设置）。feeMode 只认这三个值，其余（缺失、大小写不同、File、数组）
 *   记 invalid 落 400。支付手续费（#3045）照同一规则解析 paymentFeeMode
 *   （global / custom / off），例外是单选键整个缺失不算 invalid——编辑页
 *   旧表单按 existing 模式写回（requiredCredential 先例），不提交这个键
 *   的新建页（#2937，一律跟随全局）靠它落回跟随全局。
 * - "ignore"：非财务提交——feeMode 与费率输入框全部不读（服务端忽略，
 *   不只靠前端隐藏），费率与跟随标记按 existingFee / existingFollowsGlobal
 *   原样写回，支付手续费按 existingPaymentFeeMode / existingPaymentFeeRate
 *   原样写回，其余字段照常保存。路由把带费率键的非财务提交 403 掉之后
 *  （编辑页 #3045、新建页 #3480 同一口径），走到这里的表单已没有费率键。
 */
export type CategoryFeeOptions =
  | {
      handling: "finance";
      existingFee: ServiceFeeRate;
      /** 表单缺 paymentFeeMode 键时按它写回（#3045）；缺省 = 跟随全局。 */
      existingPaymentFeeMode?: "custom" | "off";
      /** paymentFeeMode 落 custom 且表单没读输入框时按它写回（#3045）。 */
      existingPaymentFeeRate?: ServiceFeeRate;
    }
  | {
      handling: "ignore";
      existingFee: ServiceFeeRate;
      existingFollowsGlobal?: boolean;
      /** 非财务保存写回的现有支付手续费模式（#3045）。 */
      existingPaymentFeeMode?: "custom" | "off";
      /** 非财务保存写回的现有自定义支付手续费费率（#3045）。 */
      existingPaymentFeeRate?: ServiceFeeRate;
    };

/** 两个费率区块的六个表单键（#2935 平台服务费 + #3045 支付手续费）。 */
const FEE_FIELD_KEYS: readonly string[] = [
  "feeMode",
  "feePercent",
  "feeFixed",
  "paymentFeeMode",
  "paymentFeePercent",
  "paymentFeeFixed",
];

/**
 * 表单带了任何一个费率键（#3045）：非财务提交这样的表单一律 403——
 * 用户口径（2026-12-26 议题评论确认），取代 #2935 的「忽略费率字段照
 * 存」。用 has 判断：键存在即算，值是什么（空串、脏值、File）都算。
 */
export function hasAnyFeeField(form: FormData): boolean {
  return FEE_FIELD_KEYS.some((key) => form.has(key));
}

/** Call-out Fee 上限：NZ$1,000（占位上限，#8 的决定）。 */
const MAX_CALL_OUT_FEE_CENTS: Cents = 100_000;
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
  feeMode: "",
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
): Record<CategoryField, string> &
  Partial<Record<CategoryPaymentFeeField, string>> {
  const values: Record<CategoryField, string> &
    Partial<Record<CategoryPaymentFeeField, string>> = { ...EMPTY_VALUES };
  for (const name of Object.keys(EMPTY_VALUES) as CategoryField[]) {
    const raw = singleString(form, name);
    if (raw !== null) {
      values[name] = raw;
    }
  }
  // 支付手续费区块（#3045）单独读：新建页的表单不提交这些键（缺键不放，
  // 那边的行为不变），编辑页 400 回填照已读的键原样带出。
  for (const name of ["paymentFeeMode", "paymentFeePercent", "paymentFeeFixed"] as const) {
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

export function parseCategoryForm(
  form: FormData,
  fee?: CategoryFeeOptions,
): CategoryFormResult {
  const values: Record<CategoryField, string> &
    Partial<Record<CategoryPaymentFeeField, string>> = { ...EMPTY_VALUES };
  const errors: Partial<
    Record<CategoryField | CategoryPaymentFeeField, CategoryErrorCode>
  > = {};

  // 费率区块（#2935）：finance 按 feeMode 单选决定读不读两个费率输入框；
  // ignore（非财务）三个字段全不读——提交什么都不影响费率与跟随标记，
  // 服务端忽略必须在解析层做，不能只靠前端隐藏。缺省（新建页）没有
  // feeMode、费率输入框必填。
  const handling = fee?.handling;
  let readFeeInputs = fee === undefined;
  let feeFollowsGlobal: true | undefined;
  // 「不收」（#3426）：不读输入框，费率写 0/0（decided 口径）。
  let feeOff = false;
  // 支付手续费区块（#3045）：结果键照 Category.paymentFeeMode 的语义——
  // 没有键 = 跟随全局，custom / off 才带键。
  let paymentFeeMode: "custom" | "off" | undefined;
  let readPaymentFeeInputs = false;
  if (handling === "finance") {
    const rawFeeMode = singleString(form, "feeMode");
    if (rawFeeMode === "global") {
      // 跟随全局：费率保留库里现值（existingFee），结果带 true。
      feeFollowsGlobal = true;
    } else if (rawFeeMode === "custom") {
      readFeeInputs = true;
    } else if (rawFeeMode === "off") {
      // 不收（#3426）：不读费率输入框，费率写 0/0、不带 feeFollowsGlobal
      //（没有键 = 单独设置，与「自定义 0%」的存储完全一致）。
      feeOff = true;
    } else {
      // 缺失、大小写不同、File、同名键重复（数组形态）都记 invalid。
      errors.feeMode = "invalid";
    }
    // paymentFeeMode 键整个缺失不算 invalid：编辑页旧表单按 existing 模式
    // 写回（requiredCredential 先例），不提交这个键的新建页（#2937）靠它
    // 落回跟随全局——照 feeMode 记 invalid 会把新建页打成 400。键在而值
    // 脏（大小写不同、空串、File、重复键）照 feeMode 记 invalid。
    if (!form.has("paymentFeeMode")) {
      paymentFeeMode = fee?.existingPaymentFeeMode;
    } else {
      const rawPaymentFeeMode = singleString(form, "paymentFeeMode");
      if (rawPaymentFeeMode === "global") {
        // 跟随全局：结果不带键，整对象覆盖正好落回「跟随全局」。
      } else if (rawPaymentFeeMode === "custom") {
        readPaymentFeeInputs = true;
        paymentFeeMode = "custom";
      } else if (rawPaymentFeeMode === "off") {
        // 关闭（不收，平台承担）：不读费率输入框，只带模式键。
        paymentFeeMode = "off";
      } else {
        errors.paymentFeeMode = "invalid";
      }
    }
  } else if (handling === "ignore") {
    feeFollowsGlobal = fee?.existingFollowsGlobal === true ? true : undefined;
    // 非财务不读支付手续费区块：按 existing 原样带回（带费率键的提交已
    // 在路由层 403，走到这里的表单没有这些键）。
    paymentFeeMode = fee?.existingPaymentFeeMode;
  }

  // 第一遍：每个字段取唯一字符串值。取不到（File / 重复）记 invalid，
  // 字符串原样进 values 供 400 回填。feeMode 在上面单独读过；费率输入框
  // 在不读的模式（global / ignore / feeMode 脏值）下整个跳过——缺键不报
  // 错，选「跟随全局」时不要求也不校验两个输入框。
  const raws: Partial<Record<CategoryField, string>> = {};
  for (const name of Object.keys(EMPTY_VALUES) as CategoryField[]) {
    if (name === "feeMode") {
      continue;
    }
    if (
      (name === "feePercent" || name === "feeFixed") &&
      !readFeeInputs
    ) {
      continue;
    }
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

  // 支付手续费的两个输入框（#3045）：只有 custom 模式被读，读取后照第一
  // 遍同一规则——File / 同名键重复记 invalid，字符串原样进 values 供 400
  // 回填；不读的模式（global / off / 键缺失 / ignore）不校验也不回显。
  let paymentFeePercent:
    | { value: number }
    | { error: "invalid" | "outOfRange" }
    | undefined;
  let paymentFeeFixed:
    | { value: number }
    | { error: "invalid" | "outOfRange" }
    | undefined;
  if (readPaymentFeeInputs) {
    const rawPaymentFeePercent = singleString(form, "paymentFeePercent");
    if (rawPaymentFeePercent === null) {
      errors.paymentFeePercent = "invalid";
    } else {
      values.paymentFeePercent = rawPaymentFeePercent;
      paymentFeePercent = parseAmount(rawPaymentFeePercent, MAX_FEE_RATE_BPS);
      if ("error" in paymentFeePercent) {
        errors.paymentFeePercent = paymentFeePercent.error;
      }
    }
    const rawPaymentFeeFixed = singleString(form, "paymentFeeFixed");
    if (rawPaymentFeeFixed === null) {
      errors.paymentFeeFixed = "invalid";
    } else {
      values.paymentFeeFixed = rawPaymentFeeFixed;
      paymentFeeFixed = parseAmount(rawPaymentFeeFixed, MAX_FEE_RATE_FIXED_CENTS);
      if ("error" in paymentFeeFixed) {
        errors.paymentFeeFixed = paymentFeeFixed.error;
      }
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
      : parseAmount(raws.feeFixed, MAX_FEE_RATE_FIXED_CENTS);
  if (feeFixed && "error" in feeFixed) {
    errors.feeFixed = feeFixed.error;
  }
  // 百分比用 parseNzdToCents 解析："5.25" → 525 正好是 bps（#180 指引）。
  const feePercent =
    raws.feePercent === undefined
      ? undefined
      : parseAmount(raws.feePercent, MAX_FEE_RATE_BPS);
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

  // 费率结果：读输入框的模式用解析出的新费率（任一字段缺 / 非法时整体
  // 失败）；off（#3426）写 0/0；不读的模式（global / ignore）保留库里
  // 现值 existingFee。
  let serviceFeeRate: ServiceFeeRate | undefined;
  if (readFeeInputs) {
    if (
      feePercent !== undefined &&
      "value" in feePercent &&
      feeFixed !== undefined &&
      "value" in feeFixed
    ) {
      serviceFeeRate = { bps: feePercent.value, fixed: feeFixed.value };
    }
  } else if (feeOff) {
    serviceFeeRate = { bps: 0, fixed: 0 };
  } else {
    serviceFeeRate = fee?.existingFee;
  }

  // 支付手续费结果（#3045）：custom 读输入框（任一字段缺 / 非法时整体
  // 失败）；模式是 custom 而输入框没被读（表单缺 paymentFeeMode 键的旧
  // 表单、ignore）时按 existing 写回——否则整对象覆盖会把自定义费率
  // 静默清掉。global / off 不带费率键。
  let paymentFeeRate: ServiceFeeRate | undefined;
  if (readPaymentFeeInputs) {
    if (
      paymentFeePercent !== undefined &&
      "value" in paymentFeePercent &&
      paymentFeeFixed !== undefined &&
      "value" in paymentFeeFixed
    ) {
      paymentFeeRate = {
        bps: paymentFeePercent.value,
        fixed: paymentFeeFixed.value,
      };
    }
  } else if (paymentFeeMode === "custom") {
    paymentFeeRate = fee?.existingPaymentFeeRate;
  }

  if (
    Object.keys(errors).length > 0 ||
    serviceFeeRate === undefined ||
    callOutFee === undefined ||
    !("value" in callOutFee) ||
    minPhotos === undefined ||
    !("value" in minPhotos) ||
    warrantyDays === undefined ||
    !("value" in warrantyDays) ||
    raws.evidenceType === undefined ||
    (readPaymentFeeInputs && paymentFeeRate === undefined)
  ) {
    return { ok: false, errors, values };
  }

  const params: CategoryParams = {
    callOutFee: callOutFee.value,
    minPhotos: minPhotos.value,
    warrantyDays: warrantyDays.value,
    serviceFeeRate,
    evidenceType: raws.evidenceType as CategoryEvidenceType,
  };
  if (noShowGraceMinutes !== undefined && "value" in noShowGraceMinutes) {
    params.noShowGraceMinutes = noShowGraceMinutes.value;
  }
  if (minCents !== undefined && maxCents !== undefined) {
    params.priceGuide = { min: minCents, max: maxCents };
  }
  return {
    ok: true,
    params,
    ...(feeFollowsGlobal === true ? { feeFollowsGlobal: true as const } : {}),
    ...(paymentFeeMode === undefined ? {} : { paymentFeeMode }),
    ...(paymentFeeMode === "custom" && paymentFeeRate !== undefined
      ? { paymentFeeRate }
      : {}),
  };
}
