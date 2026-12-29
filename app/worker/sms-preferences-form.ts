// /worker/me 短信推送卡片（#651）的表单解析：纯函数，路由 action 与
// 测试直接调。三个字段——免打扰开始 / 结束（HH:MM）与每日短信上限
//——都可选，空串（""）一律表示「不限」：成功结果不放对应键
//（WorkerProfile 的三个键可选，存储层整行覆盖、缺键写 NULL，即清掉
// 旧值）。不 trim：只有空白的输入按格式错误处理（issue #651 的
// decided 决定 4）。开始、结束只填一个时，pairRequired 挂在空着的
// 那个字段上（决定 2）。存储层没有 CHECK 约束，这里是短信偏好的唯一
// 校验关口；跨午夜区间的语义由 pushNewJob 判定，本模块只管格式。
import type { WorkerProfile } from "../core/ports/worker-profile";
import { singleString } from "../operator/category-form";

/** 每日短信上限的上界（0 表示不发，下界由只认数字的格式挡住）。 */
export const MAX_DAILY_SMS_LIMIT = 50;

export type SmsPreferencesField = "quietStart" | "quietEnd" | "dailySmsLimit";

/**
 * 错误码：invalid 是非字符串 / 重复提交 / 上限格式；invalidTime 只给
 * 时刻格式；limitOutOfRange 只给上限越界——过了格式但超出 0–50，以及
 * 负整数（#3310，字段级文案已写明非负）；pairRequired 只给开始、结束
 * 只填了一个的空字段（profileRequired 在路由 action 里发，不在本模块）。
 */
export type SmsPreferencesErrorCode =
  | "invalid"
  | "invalidTime"
  | "limitOutOfRange"
  | "pairRequired";

/** 失败时回填表单的值：单值字段原样字符串（非字符串记空串）。 */
export interface SmsPreferencesFormValues {
  quietStart: string;
  quietEnd: string;
  dailySmsLimit: string;
}

export type SmsPreferencesFormResult =
  | {
      ok: true;
      value: Pick<WorkerProfile, "quietStart" | "quietEnd" | "dailySmsLimit">;
    }
  | {
      ok: false;
      errors: Partial<Record<SmsPreferencesField, SmsPreferencesErrorCode>>;
      values: SmsPreferencesFormValues;
    };

// 合法 "HH:MM"（00:00–23:59）：定长两位、只认 ASCII 数字（全角数字 /
// 全角冒号一律不匹配，不加 u 标志）。app/core/quiet-hours.ts 有一份
// 同形的 HH_MM 兜底存储脏值，那边刻意不导出——本票不改那个文件，这里
// 另写一份（decided 决定 3），改其中一处时另一处要同步。
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
// 上限的 1–2 位 ASCII 数字（0–99）：小数点、指数、全角数字都先在这里
// 挡掉，0–50 的范围另查；负整数在 NEGATIVE_INTEGER 先接住（#3310）。
const LIMIT_FORMAT = /^\d{1,2}$/;
// 负整数（-1、-012 也算）：单独给 limitOutOfRange——上限的字段级文案
// 已写明「非负」（#3310），比通用格式错误更有指向；-abc 之类仍 invalid。
const NEGATIVE_INTEGER = /^-[0-9]+$/;

export function parseSmsPreferencesForm(
  form: FormData,
): SmsPreferencesFormResult {
  const errors: Partial<Record<SmsPreferencesField, SmsPreferencesErrorCode>> =
    {};
  const values: SmsPreferencesFormValues = {
    quietStart: "",
    quietEnd: "",
    dailySmsLimit: "",
  };

  // 第一遍：单值字段取唯一字符串。取不到（File / 重复）记 invalid，
  // 字符串原样进 values 供 400 回填（同 parseWorkerProfileForm）。
  const raws: Partial<Record<SmsPreferencesField, string>> = {};
  for (const field of ["quietStart", "quietEnd", "dailySmsLimit"] as const) {
    const raw = singleString(form, field);
    if (raw === null) {
      errors[field] = "invalid";
    } else {
      raws[field] = raw;
      values[field] = raw;
    }
  }

  // 时刻：空串是「不限」，非空的必须过 HH:MM。
  for (const field of ["quietStart", "quietEnd"] as const) {
    const raw = raws[field];
    if (raw !== undefined && raw !== "" && !HH_MM.test(raw)) {
      errors[field] = "invalidTime";
    }
  }
  // 成对：只填一个时，pairRequired 挂在空着的那个上（另一个即使另有
  // 格式错误也各归各，不互相覆盖）。
  if (raws.quietStart !== undefined && raws.quietEnd !== undefined) {
    if (raws.quietStart === "" && raws.quietEnd !== "") {
      errors.quietStart = errors.quietStart ?? "pairRequired";
    } else if (raws.quietEnd === "" && raws.quietStart !== "") {
      errors.quietEnd = errors.quietEnd ?? "pairRequired";
    }
  }

  // 上限：先负整数与格式后范围（同半径的次序）。负整数给 limitOutOfRange
  // （文案已说明非负，#3310），小数、指数、混杂仍是格式错。
  const limit = raws.dailySmsLimit;
  if (limit !== undefined && limit !== "" && errors.dailySmsLimit === undefined) {
    if (NEGATIVE_INTEGER.test(limit)) {
      errors.dailySmsLimit = "limitOutOfRange";
    } else if (!LIMIT_FORMAT.test(limit)) {
      errors.dailySmsLimit = "invalid";
    } else if (Number(limit) > MAX_DAILY_SMS_LIMIT) {
      errors.dailySmsLimit = "limitOutOfRange";
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, values };
  }

  // 成功：非空才放键——三个都空是「全部不限」，value 一个键都不带。
  const value: Pick<
    WorkerProfile,
    "quietStart" | "quietEnd" | "dailySmsLimit"
  > = {};
  if (raws.quietStart !== undefined && raws.quietStart !== "") {
    value.quietStart = raws.quietStart;
  }
  if (raws.quietEnd !== undefined && raws.quietEnd !== "") {
    value.quietEnd = raws.quietEnd;
  }
  if (raws.dailySmsLimit !== undefined && raws.dailySmsLimit !== "") {
    value.dailySmsLimit = Number(raws.dailySmsLimit);
  }
  return { ok: true, value };
}
