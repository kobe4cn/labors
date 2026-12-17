// /operator/open-phases 自动抢单配置表单（#1896，ADR 0014）的解析：纯
// 函数，路由 action 与测试直接调。写法照 open-phase-form.ts（#737）：
// 先取唯一字符串值，再挡格式（正则，不 trim——首尾带空白一律判错，与
// category-form 的 #180 决定一致），最后查范围；非法输入在应用层拦下
// （400 落字段），不撞 auto_grab_config 的 CHECK。各字段的位数上限随
// 范围走，超位数的纯数字落 invalid 而不是 outOfRange（与 tier-form 的
// TIER_INT 同一口径）。范围上限只在表单层判：auto_grab_config 的
// CHECK 只挡负数（#1894 迁移），表上的上限靠这里挡住。
import type { AutoGrabConfig } from "../core/ports/open-phase";
import { singleString } from "./category-form";

/** 自动抢单配置的四个表单字段（字段名与 AutoGrabConfig 一致）。 */
export type AutoGrabField =
  | "manualGrabMinutes"
  | "dailyCap"
  | "minIntervalMinutes"
  | "minReliability";

/** 错误码照 tier-form / category-form 的约定：格式 / 形态、范围。 */
export type AutoGrabFieldError = "invalid" | "outOfRange";

export type AutoGrabFormResult =
  | { ok: true; config: AutoGrabConfig }
  | {
      ok: false;
      errors: Partial<Record<AutoGrabField, AutoGrabFieldError>>;
      /** 用户原样输入，失败时回填表单（非字符串值 / 重复键记成空串）。 */
      values: Record<AutoGrabField, string>;
    };

/** 单个字段的格式与封闭范围：位数先挡格式，再查范围。 */
interface FieldSpec {
  pattern: RegExp;
  min: number;
  max: number;
}

/**
 * 范围见 #1112 的 decided 评论：手动时长与两单间隔 0–1440（一天，四
 * 位）、每天上限 1–99（两位）、Reliability 门槛 0–100（三位）。
 */
const FIELD_SPECS: Record<AutoGrabField, FieldSpec> = {
  manualGrabMinutes: { pattern: /^\d{1,4}$/, min: 0, max: 1440 },
  dailyCap: { pattern: /^\d{1,2}$/, min: 1, max: 99 },
  minIntervalMinutes: { pattern: /^\d{1,4}$/, min: 0, max: 1440 },
  minReliability: { pattern: /^\d{1,3}$/, min: 0, max: 100 },
};

const FIELDS: readonly AutoGrabField[] = [
  "manualGrabMinutes",
  "dailyCap",
  "minIntervalMinutes",
  "minReliability",
];

/** 单个字段：先格式后范围。 */
function parseField(
  raw: string,
  spec: FieldSpec,
): { value: number } | { error: "invalid" | "outOfRange" } {
  if (!spec.pattern.test(raw)) {
    return { error: "invalid" };
  }
  const parsed = Number(raw);
  if (parsed < spec.min || parsed > spec.max) {
    return { error: "outOfRange" };
  }
  return { value: parsed };
}

export function parseAutoGrabConfigForm(form: FormData): AutoGrabFormResult {
  const values: Record<AutoGrabField, string> = {
    manualGrabMinutes: "",
    dailyCap: "",
    minIntervalMinutes: "",
    minReliability: "",
  };
  const errors: Partial<Record<AutoGrabField, AutoGrabFieldError>> = {};
  const parsed: Partial<Record<AutoGrabField, number>> = {};

  // 取不到唯一字符串值（缺字段 / File / 重复键）记 invalid，字符串原样进
  // values 供 400 回填。
  for (const field of FIELDS) {
    const raw = singleString(form, field);
    if (raw === null) {
      errors[field] = "invalid";
      continue;
    }
    values[field] = raw;
    const result = parseField(raw, FIELD_SPECS[field]);
    if ("error" in result) {
      errors[field] = result.error;
    } else {
      parsed[field] = result.value;
    }
  }

  if (
    parsed.manualGrabMinutes === undefined ||
    parsed.dailyCap === undefined ||
    parsed.minIntervalMinutes === undefined ||
    parsed.minReliability === undefined
  ) {
    return { ok: false, errors, values };
  }
  return {
    ok: true,
    config: {
      manualGrabMinutes: parsed.manualGrabMinutes,
      dailyCap: parsed.dailyCap,
      minIntervalMinutes: parsed.minIntervalMinutes,
      minReliability: parsed.minReliability,
    },
  };
}
