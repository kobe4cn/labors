// /operator/open-phases 表单（#737，开放阶段 3/14）的解析：纯函数，
// 路由 action 与测试直接调。两个分钟数字段共用一套「先取唯一字符串值，
// 再挡格式（正则，不 trim——首尾带空白一律判错，与 category-form 的
// #180 决定一致），最后查范围」的顺序；非法输入在应用层拦下（400 落
// 字段），不撞 open_phase_config 的 CHECK。范围上限 1440（一天）只在
// 表单层判：DB 的 CHECK 只要求 ≥0（#735 迁移），1441 不会被静默存进去
// 之前就挡住。
import type { OpenPhaseConfig } from "../core/ports/open-phase";
import { singleString } from "./category-form";

/** 两个分钟数字段（Favorite 专属期、Priority Window）。 */
export type OpenPhaseField = "favoriteMinutes" | "priorityMinutes";

/** 错误码照 tier-form / category-form 的约定：格式 / 形态、范围。 */
export type OpenPhaseFieldError = "invalid" | "outOfRange";

export type OpenPhaseFormResult =
  | { ok: true; config: OpenPhaseConfig }
  | {
      ok: false;
      errors: Partial<Record<OpenPhaseField, OpenPhaseFieldError>>;
      /** 用户原样输入，失败时回填表单（非字符串值 / 重复键记成空串）。 */
      values: Record<OpenPhaseField, string>;
    };

/**
 * 0–1440 的上限最多 4 位：位数先挡格式（连带挡掉负号、小数点、指数、
 * 全角数字、空白），再查范围，5 位以上的纯数字落 invalid 而不是
 * outOfRange（与 tier-form 的 TIER_INT 同一口径）。
 */
const MINUTES = /^\d{1,4}$/;

/** 0–1440 的整数分钟（含两端）：1440 = 一天，封闭区间。 */
const MAX_MINUTES = 1440;

const FIELDS: readonly OpenPhaseField[] = ["favoriteMinutes", "priorityMinutes"];

/** 单个分钟数字段：先格式后范围。 */
function parseMinutes(
  raw: string,
): { value: number } | { error: "invalid" | "outOfRange" } {
  if (!MINUTES.test(raw)) {
    return { error: "invalid" };
  }
  const parsed = Number(raw);
  if (parsed > MAX_MINUTES) {
    return { error: "outOfRange" };
  }
  return { value: parsed };
}

export function parseOpenPhaseConfigForm(form: FormData): OpenPhaseFormResult {
  const values: Record<OpenPhaseField, string> = {
    favoriteMinutes: "",
    priorityMinutes: "",
  };
  const errors: Partial<Record<OpenPhaseField, OpenPhaseFieldError>> = {};
  const parsed: Partial<Record<OpenPhaseField, number>> = {};

  // 取不到唯一字符串值（缺字段 / File / 重复键）记 invalid，字符串原样进
  // values 供 400 回填。
  for (const field of FIELDS) {
    const raw = singleString(form, field);
    if (raw === null) {
      errors[field] = "invalid";
      continue;
    }
    values[field] = raw;
    const minutes = parseMinutes(raw);
    if ("error" in minutes) {
      errors[field] = minutes.error;
    } else {
      parsed[field] = minutes.value;
    }
  }

  if (
    parsed.favoriteMinutes === undefined ||
    parsed.priorityMinutes === undefined
  ) {
    return { ok: false, errors, values };
  }
  return {
    ok: true,
    config: {
      favoriteMinutes: parsed.favoriteMinutes,
      priorityMinutes: parsed.priorityMinutes,
    },
  };
}