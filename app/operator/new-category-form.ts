// 运营后台新增 Category（#364）的表单解析：纯函数，路由 action 与测试
// 都直接调。id（key）与各语言名称在本模块校验；八个参数字段复用
// parseCategoryForm（#180，已挡负数、Price Guide min > max、bps 越界与
// 证据类型白名单）；费率区块照编辑页收紧到财务（#2937）：普通运营提交
// 的费率字段服务端整体忽略、新建的一律跟随全局（ADR 0033 第 7 条）。
// 无论参数是否合法都校验 id / 名称，两边错误合并成
// 一个 errors 返回：categories 表只有证据类型一条 CHECK，任何字段非法
// 都必须在调用 createCategory 之前挡成 400，不能冒成 5xx（#369 评审）。
// duplicate 不在本模块（表单里查不到已有行）：action 由 createCategory
// 返回的 duplicate-id 决定，错误码并入 NewCategoryErrorCode 供路由用。
import { CATEGORY_ID } from "../core/marketplace";
import {
  INVISIBLE_FORMATTING_RE,
  MAX_NAME_LENGTH,
  NAME_INVISIBLE,
} from "../core/display-name";
import type { CategoryParams } from "../core/ports";
import {
  categoryFormValues,
  parseCategoryForm,
  singleString,
  type CategoryErrorCode,
  type CategoryFeeOptions,
  type CategoryField,
} from "./category-form";

/** id 保留字：静态段 new 挡住 id 为 new 的编辑页（#364 的 Watch out）。 */
const RESERVED_IDS = ["new"] as const;

/** 名称字段的字段名 → names 的语言键（SUPPORTED_LANGS 目前是 en / zh-CN）。 */
const NAME_FIELDS = {
  "name.en": "en",
  "name.zh-CN": "zh-CN",
} as const;

// 名称长度上限 MAX_NAME_LENGTH 与不可见字符正则 NAME_INVISIBLE 已搬进
// app/core/display-name.ts（#492：Credential 类型的名称共用）；那里的
// INVISIBLE_FORMATTING_RE（不可见格式字符与 tag 字符）这里也查（#1767）。

export type NewCategoryField = CategoryField | "id" | keyof typeof NAME_FIELDS;

export type NewCategoryErrorCode =
  | CategoryErrorCode
  | "reserved"
  | "duplicate"
  | "nameRequired"
  | "nameInvalid"
  | "nameTooLong";

/** 失败时回填表单的原始输入（非字符串 / 重复键记空串）。 */
export type NewCategoryValues = {
  id: string;
} & Record<keyof typeof NAME_FIELDS, string> &
  Record<CategoryField, string>;

export type NewCategoryFormResult =
  | {
      ok: true;
      id: string;
      /** 只含填了的语言（trim 后的值），空语言不放键。 */
      names: Record<string, string>;
      params: CategoryParams;
      /**
       * true = 新建的 Category 跟随全局费率（#2937，ADR 0033 第 7 条）：
       * 财务选了 feeMode=global，或普通运营建的一律跟随全局（ignore）。
       * 只在 true 时带键，与 Category.feeFollowsGlobal 的语义一致。
       */
      feeFollowsGlobal?: true;
      /** 表单合法但 createCategory 撞 duplicate-id 时，400 回填仍要用。 */
      values: NewCategoryValues;
    }
  | {
      ok: false;
      errors: Partial<Record<NewCategoryField, NewCategoryErrorCode>>;
      values: NewCategoryValues;
    };

/** 空表单的回填值（全部空串）：页面首次进入与 400 回填共用。 */
export const EMPTY_NEW_CATEGORY_VALUES: NewCategoryValues = {
  id: "",
  "name.en": "",
  "name.zh-CN": "",
  callOutFee: "",
  minPhotos: "",
  priceGuideMin: "",
  priceGuideMax: "",
  warrantyDays: "",
  // feeMode 是财务「跟随全局 / 单独设置」单选的键（#2935 / #2937）：
  // 新建页只有财务提交它，普通运营的模式不读、回填键在、值为空。
  feeMode: "",
  feePercent: "",
  feeFixed: "",
  evidenceType: "",
  // 新建页不提交这个键（#2545 decided A），只为满足 CategoryField 的键集。
  noShowGraceMinutes: "",
};

/**
 * 费率区块照编辑页（#2935）收紧到财务（#2937，ADR 0033 第 7 条）：
 * - 不传（页面测试 / 旧调用）：费率输入框必填，没有 feeMode。
 * - "finance"：解析 feeMode 单选，global 不读不校验两个输入框、结果带
 *   feeFollowsGlobal: true；custom 按新费率校验。
 * - "ignore"：普通运营新建——feeMode 与费率输入框全部不读（服务端
 *   忽略，不只靠前端隐藏），新建的一律跟随全局（费率用 existingFee
 *   占位，即全局当前 Service Fee），其余字段照常保存。
 */
export function parseNewCategoryForm(
  form: FormData,
  fee?: CategoryFeeOptions,
): NewCategoryFormResult {
  const params = parseCategoryForm(form, fee);
  // 参数字段的回填值：失败时 parseCategoryForm 已给（非字符串记空串，
  // 没被读的费率字段按 parseCategoryForm 的模式留空串）；成功时字段全是
  // 合法串，也取原样字符串——参数合法而 id / 名称非法的 400 同样回填
  // 参数字段。但 categoryFormValues 不分模式全量读：没被读、没被校验的
  // 费率原文（普通运营的全部费率字段、财务选「跟随全局」时的两个输入框）
  // 不能回显，照编辑页 action 的做法清掉（#2935 / #2937）。
  const paramValues = params.ok ? categoryFormValues(form) : params.values;
  if (params.ok && fee !== undefined) {
    if (fee.handling === "ignore" || paramValues.feeMode !== "custom") {
      paramValues.feePercent = "";
      paramValues.feeFixed = "";
    }
    if (fee.handling === "ignore") {
      paramValues.feeMode = "";
    }
  }
  const values: NewCategoryValues = { ...EMPTY_NEW_CATEGORY_VALUES, ...paramValues };
  const errors: Partial<Record<NewCategoryField, NewCategoryErrorCode>> =
    params.ok ? {} : { ...params.errors };

  // id：恰好一个值且是字符串（File / 重复键记 invalid）。原值不 trim，
  // 直接过 CATEGORY_ID（与 Core 同一条格式白名单，#363 导出），再排除
  // 保留字 new。
  const rawId = singleString(form, "id");
  if (rawId === null) {
    errors.id = "invalid";
  } else {
    values.id = rawId;
    if (!CATEGORY_ID.test(rawId)) {
      errors.id = "invalid";
    } else if ((RESERVED_IDS as readonly string[]).includes(rawId)) {
      errors.id = "reserved";
    }
  }

  // 名称：单值字符串；trim 后为空视为没填（两种语言都不填才报
  // nameRequired）。字符校验查 trim 之前的原串：trim 会把首尾的
  // U+FEFF 等空白去掉，只查 trim 后的串会漏（malicious-inputs 注释）。
  // 单独代理字符不另设正则：Node 的 FormData 在 set / append 时就按
  // WHATWG 规范清洗成 U+FFFD，走不到这里；来自 HTTP 的百分号编码
  // （%ED%A0%80 一类）解码也是 U+FFFD，PG 的 jsonb 收到的都是原样
  // U+FFFD，没有静默改写。
  const names: Record<string, string> = {};
  for (const [field, lang] of Object.entries(NAME_FIELDS) as [
    keyof typeof NAME_FIELDS,
    string,
  ][]) {
    // 字段完全没提交（长度 0）视为没填：正常表单都带这两个字段，手搓
    // 请求空着也是「没填」；File / 重复键才是非字符串攻击形态 → nameInvalid。
    if (form.getAll(field).length === 0) {
      continue;
    }
    const raw = singleString(form, field);
    if (raw === null) {
      errors[field] = "nameInvalid";
      continue;
    }
    values[field] = raw;
    const trimmed = raw.trim();
    if (trimmed === "") {
      continue;
    }
    if (NAME_INVISIBLE.test(raw) || INVISIBLE_FORMATTING_RE.test(raw)) {
      errors[field] = "nameInvalid";
      continue;
    }
    if (trimmed.length > MAX_NAME_LENGTH) {
      errors[field] = "nameTooLong";
      continue;
    }
    names[lang] = trimmed;
  }
  if (
    Object.keys(names).length === 0 &&
    errors["name.en"] === undefined &&
    errors["name.zh-CN"] === undefined
  ) {
    errors["name.en"] = "nameRequired";
  }

  if (params.ok && Object.keys(errors).length === 0) {
    return {
      ok: true,
      id: values.id,
      names,
      params: params.params,
      ...(params.feeFollowsGlobal === true
        ? { feeFollowsGlobal: true as const }
        : {}),
      values,
    };
  }
  return { ok: false, errors, values };
}