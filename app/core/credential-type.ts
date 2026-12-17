// Credential 类型的预置与输入校验（#492）：五个预置类型由迁移写进
// credential_types 表（生产环境 seed() 抛错，预置只能放迁移），内存
// fake 构造时装入同一份常量，保证两个实现行为一致。
// 预置类型的名称直接存 names 列，不像 Category 预置那样走 i18n 字典
// （#14 的 sandcastle:decided 决定）。纯 TS，不 import 数据库（ADR 0005）。

import { CATEGORY_ID } from "./marketplace/jobs";
import type { CredentialType } from "./ports";
import {
  INVISIBLE_FORMATTING_RE,
  MAX_NAME_LENGTH,
  NAME_INVISIBLE,
} from "./display-name";

/**
 * 预置的五个 Credential 类型（#492）：sortOrder 按票正文的列出顺序。
 * 后续的 Operator 维护页、Worker 申请、Job 所需 Credential 都从这里读。
 */
export const PRESET_CREDENTIAL_TYPES: readonly CredentialType[] = [
  {
    id: "electrician",
    names: { en: "Licensed Electrician", "zh-CN": "持牌电工" },
    active: true,
    sortOrder: 1,
  },
  {
    id: "plumber",
    names: { en: "Licensed Plumber", "zh-CN": "持牌水管工" },
    active: true,
    sortOrder: 2,
  },
  {
    id: "gasfitter",
    names: { en: "Licensed Gasfitter", "zh-CN": "持牌燃气工" },
    active: true,
    sortOrder: 3,
  },
  {
    id: "police-vetting",
    // Police Vetting 在中文语境也沿用英文名（票正文即如此列出）。
    names: { en: "Police Vetting", "zh-CN": "Police Vetting" },
    active: true,
    sortOrder: 4,
  },
  {
    id: "public-liability",
    names: { en: "Public Liability Insurance", "zh-CN": "公众责任险" },
    active: true,
    sortOrder: 5,
  },
];

/** 输入校验失败的字段名（#492）：字段名沿用 Category 新增页的写法。 */
export type CredentialTypeField =
  "id" | "name.en" | "name.zh-CN" | "sortOrder" | "active";

export type CredentialTypeErrorCode =
  | "invalid"
  | "reserved"
  | "nameRequired"
  | "nameInvalid"
  | "nameTooLong"
  | "sortOrderInvalid"
  | "activeInvalid";

export type CredentialTypeInputResult =
  | { ok: true; value: CredentialType }
  | {
      ok: false;
      errors: Partial<Record<CredentialTypeField, CredentialTypeErrorCode>>;
    };

/**
 * 单个名称的校验（两个语言键共用）：非字符串、含不可见 / 控制字符、
 * 不可见格式字符与 tag 字符拒（查 trim 之前的原串——trim 会把首尾
 * U+FEFF 当空白去掉，只查 trim 后的串会漏），空 / 只有空白是
 * nameRequired（Credential 类型的两种语言都必填，区别于
 * Category.names 的可选键），超长按 trim 后的长度算。通过时返回
 * trim 后的值：两侧空白不进库。
 */
function validateName(
  raw: unknown,
):
  | { ok: true; value: string }
  | { ok: false; code: "nameRequired" | "nameInvalid" | "nameTooLong" } {
  if (typeof raw !== "string") {
    return { ok: false, code: "nameInvalid" };
  }
  if (NAME_INVISIBLE.test(raw) || INVISIBLE_FORMATTING_RE.test(raw)) {
    return { ok: false, code: "nameInvalid" };
  }
  // 单独的高 / 低代理字符（PG 的 jsonb 会静默存成 U+FFFD）；成对的合法。
  if (!raw.isWellFormed()) {
    return { ok: false, code: "nameInvalid" };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, code: "nameRequired" };
  }
  if (trimmed.length > MAX_NAME_LENGTH) {
    return { ok: false, code: "nameTooLong" };
  }
  return { ok: true, value: trimmed };
}

/**
 * 校验外部输入的 Credential 类型（#492）：运营维护页的表单 / 接口
 * 数据先过这里再进库——credential_types 表只有 NOT NULL 约束，任何
 * 字段非法都必须在写库之前挡成业务错误，不能冒成 5xx（含 NUL 的
 * 名称会让 PG 的 jsonb 抛 invalid byte sequence）。
 *
 * id 与 Category 共用 CATEGORY_ID 这一条 slug 白名单（保证新建的 id
 * 一定能当路由段用），另排除保留字 new（留给新建路由的静态段）。
 * sortOrder 与 active 缺省时取 0 / true；给了就必须是整数 / 布尔，
 * 不做静默强转（"7"、1 之类的脏值原样放行会把排序变成语义化字符串）。
 * 各字段的错误合并成一个 errors 返回，不抛错。
 */
export function validateCredentialTypeInput(
  input: unknown,
): CredentialTypeInputResult {
  const errors: Partial<Record<CredentialTypeField, CredentialTypeErrorCode>> =
    {};

  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      errors: {
        id: "invalid",
        "name.en": "nameInvalid",
        "name.zh-CN": "nameInvalid",
      },
    };
  }
  const raw = input as Record<string, unknown>;

  // 每个字段只在验过形状后才写进 value（占位值不会随错误分支返回），
  // 各字段的错误合并成一个 errors，全部通过才组装 CredentialType。
  let id = "";
  const rawId = raw.id;
  if (typeof rawId !== "string" || !CATEGORY_ID.test(rawId)) {
    errors.id = "invalid";
  } else if (rawId === "new") {
    errors.id = "reserved";
  } else {
    id = rawId;
  }

  const names: { en: string; "zh-CN": string } = { en: "", "zh-CN": "" };
  const rawNames = raw.names;
  if (typeof rawNames !== "object" || rawNames === null) {
    errors["name.en"] = "nameInvalid";
    errors["name.zh-CN"] = "nameInvalid";
  } else {
    for (const [field, key] of [
      ["name.en", "en"],
      ["name.zh-CN", "zh-CN"],
    ] as const) {
      const result = validateName((rawNames as Record<string, unknown>)[key]);
      if (result.ok) {
        names[key] = result.value;
      } else {
        errors[field] = result.code;
      }
    }
  }

  let sortOrder = 0;
  const rawSortOrder = raw.sortOrder;
  if (rawSortOrder === undefined) {
    sortOrder = 0;
  } else if (
    typeof rawSortOrder === "number" &&
    Number.isInteger(rawSortOrder) &&
    // PG integer 列是 int32，超出范围写库会 5xx。
    rawSortOrder >= -2147483648 &&
    rawSortOrder <= 2147483647
  ) {
    sortOrder = rawSortOrder;
  } else {
    errors.sortOrder = "sortOrderInvalid";
  }

  let active = true;
  const rawActive = raw.active;
  if (rawActive === undefined) {
    active = true;
  } else if (typeof rawActive === "boolean") {
    active = rawActive;
  } else {
    errors.active = "activeInvalid";
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: { id, names, active, sortOrder } };
}
