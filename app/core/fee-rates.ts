// 全局费率（#2883，GLOSSARY「Service Fee」「Payment Fee」，ADR 0033）：
// 全平台一套 Service Fee 与支付手续费的费率，财务排期预先配置、读取时
// 解析生效（不加调度任务，符合多实例约定）。排期只追加：撤销一条未
// 生效的排期不删行，在同一生效时刻追加一条当前值。纯 TS，不 import
// 数据库（ADR 0005）；两种费用都用 serviceFeeFor 算（接入在 #2878）。

import type { Cents } from "./money";
import type { FeeRateSchedule, FeeRates } from "./ports";

/**
 * 全局费率初始值（#2883）：与迁移写入的初始行（drizzle/0101，
 * id `initial`）完全一致。上线前要按 Stripe 账户的实际费率核对（#512）；
 * 改这里的数值要连迁移一起改。
 */
export const DEFAULT_FEE_RATES: FeeRates = {
  serviceFee: { bps: 500, fixed: 0 },
  paymentFee: { bps: 270, fixed: 30 },
};

/**
 * 费率百分比上限：30%（bps）。全局排期与 Category 单独费率共用这一个
 * 常量（#2935 起 category-form 直接 import 这里，不再各留一份）。
 */
export const MAX_FEE_RATE_BPS = 3_000;

/**
 * 固定额上限：NZ$10（分）。全局排期与 Category 单独费率共用这一个
 * 常量（#2935 起 category-form 直接 import 这里，不再各留一份）。
 */
export const MAX_FEE_RATE_FIXED_CENTS: Cents = 1_000;

/** 排期的最远生效时刻：now 起最多 366 天。 */
const MAX_SCHEDULE_AHEAD_DAYS = 366;

const DAY_MS = 86_400_000;

/**
 * 生效费率（#2883）：取 effectiveFrom ≤ at 中最晚的一条；生效时刻相同
 * 取 createdAt 最晚的（排期只追加，同刻重排即取最后录入的一条）。并发
 * 追加的 createdAt 可能落在同一毫秒（FEE-012）：同刻同毫秒时取列表中
 * 靠后的一条——依赖端口的排序约定（listFeeRateSchedules 按插入序号
 * seq 排序），列表即插入顺序。没有一条已生效时回落 DEFAULT_FEE_RATES。
 * 返回副本，改结果不动排期。
 */
export function effectiveFeeRates(
  schedules: readonly FeeRateSchedule[],
  at: Date,
): FeeRates {
  let best: FeeRateSchedule | undefined;
  for (const schedule of schedules) {
    if (schedule.effectiveFrom.getTime() > at.getTime()) continue;
    if (
      best === undefined ||
      schedule.effectiveFrom.getTime() > best.effectiveFrom.getTime() ||
      (schedule.effectiveFrom.getTime() === best.effectiveFrom.getTime() &&
        schedule.createdAt.getTime() >= best.createdAt.getTime())
    ) {
      best = schedule;
    }
  }
  const rates = best === undefined ? DEFAULT_FEE_RATES : best.rates;
  return {
    serviceFee: { ...rates.serviceFee },
    paymentFee: { ...rates.paymentFee },
  };
}

/** 展示用的排期行（#2934 财务费率页）：排期本体 + 是否已被替代。 */
export type FeeRateScheduleRow = FeeRateSchedule & { superseded: boolean };

/** 按「是否已到生效时刻」分好组的排期（#2934 财务费率页展示）。 */
export type FeeRateScheduleGroups = {
  /** effectiveFrom 晚于 at 的排期，保持传入顺序（effectiveFrom、createdAt 升序）。 */
  pending: FeeRateScheduleRow[];
  /** effectiveFrom ≤ at 的排期（当前生效的与历史的），同样保持传入顺序。 */
  history: FeeRateScheduleRow[];
};

/**
 * 排期按生效时刻分组（#2934 财务费率页只读展示）：effectiveFrom > at 的
 * 进待生效，其余（含当前生效）进历史。排期只追加：同一生效时刻后录入的
 * 一条生效（effectiveFeeRates 同刻取 createdAt 最晚），前一条由这里从数据
 * 推出 superseded（存在另一条同刻、createdAt 更晚，或 createdAt 相同且
 * 在列表中下标更靠后的排期——并发追加落在同一毫秒（FEE-012）时按插入
 * 顺序打破并列，依赖端口的排序约定），待生效与历史用同一口径——同刻
 * 追加当前值撤销一条未生效排期（ADR 0033）时，原排期也要标出。返回
 * 副本，改结果不动排期。
 */
export function groupFeeRateSchedules(
  schedules: readonly FeeRateSchedule[],
  at: Date,
): FeeRateScheduleGroups {
  const superseded = (schedule: FeeRateSchedule, index: number): boolean =>
    schedules.some(
      (other, otherIndex) =>
        otherIndex !== index &&
        other.effectiveFrom.getTime() === schedule.effectiveFrom.getTime() &&
        (other.createdAt.getTime() > schedule.createdAt.getTime() ||
          (other.createdAt.getTime() === schedule.createdAt.getTime() &&
            otherIndex > index)),
    );
  const row = (
    schedule: FeeRateSchedule,
    index: number,
  ): FeeRateScheduleRow => ({
    ...schedule,
    rates: {
      serviceFee: { ...schedule.rates.serviceFee },
      paymentFee: { ...schedule.rates.paymentFee },
    },
    superseded: superseded(schedule, index),
  });
  const groups: FeeRateScheduleGroups = { pending: [], history: [] };
  for (const [index, schedule] of schedules.entries()) {
    const target =
      schedule.effectiveFrom.getTime() > at.getTime()
        ? groups.pending
        : groups.history;
    target.push(row(schedule, index));
  }
  return groups;
}

/** 排期校验（feeRateScheduleErrors、validateFeeRateSchedule）覆盖的字段。 */
export type FeeRateScheduleField =
  | "effectiveFrom"
  | "serviceFee.bps"
  | "serviceFee.fixed"
  | "paymentFee.bps"
  | "paymentFee.fixed";

/** 排期校验的拒绝原因。 */
export type FeeRateScheduleErrorCode =
  | "not-date"
  | "in-the-past"
  | "too-far-future"
  | "not-integer"
  | "out-of-range";

/** 校验结果：通过时 ok，失败时给出第一个出错字段与原因。 */
export type FeeRateScheduleValid =
  | { ok: true }
  | { ok: false; field: FeeRateScheduleField; code: FeeRateScheduleErrorCode };

/** 一处非法：出错的字段与原因（feeRateScheduleErrors 的一项）。 */
export type FeeRateScheduleError = {
  field: FeeRateScheduleField;
  code: FeeRateScheduleErrorCode;
};

/**
 * 校验一条新排期、报出全部非法字段（#3810，FEE-028）。规则与
 * validateFeeRateSchedule 是同一份：effectiveFrom 必须 ≥ now（不允许补写
 * 过去时刻）且不晚于 now + 366 天；比例是 0–3000 的整数、固定额是 0–1000
 * 分的整数（上限与 Category 单独费率一致）。输入来自表单等不可信来源：
 * 非数值、小数、缺键、非法 Date 都拒绝。这里不短路：时刻窗口与四个费率
 * 各自检查，每个字段至多一条（同一字段先撞上的原因算数），顺序固定为
 * effectiveFrom、serviceFee.bps、serviceFee.fixed、paymentFee.bps、
 * paymentFee.fixed；全部合法返回空数组。只读 effectiveFrom 与 rates
 * （createdBy、createdAt 由 action 补，不校验）。
 */
export function feeRateScheduleErrors(
  input: Pick<FeeRateSchedule, "effectiveFrom" | "rates">,
  now: Date,
): FeeRateScheduleError[] {
  // 类型只是声明：调用方可能从表单等不可信来源拼出任何形状，逐项自查。
  const candidate = input as Partial<FeeRateSchedule> | null | undefined;
  const errors: FeeRateScheduleError[] = [];
  const effectiveFrom = candidate?.effectiveFrom;
  if (
    !(effectiveFrom instanceof Date) ||
    Number.isNaN(effectiveFrom.getTime())
  ) {
    errors.push({ field: "effectiveFrom", code: "not-date" });
  } else if (effectiveFrom.getTime() < now.getTime()) {
    errors.push({ field: "effectiveFrom", code: "in-the-past" });
  } else if (
    effectiveFrom.getTime() >
    now.getTime() + MAX_SCHEDULE_AHEAD_DAYS * DAY_MS
  ) {
    errors.push({ field: "effectiveFrom", code: "too-far-future" });
  }
  const rates = candidate?.rates;
  for (const base of ["serviceFee", "paymentFee"] as const) {
    const rate = rates?.[base];
    for (const key of ["bps", "fixed"] as const) {
      const value = rate?.[key];
      if (typeof value !== "number" || !Number.isInteger(value)) {
        errors.push({ field: `${base}.${key}`, code: "not-integer" });
        continue;
      }
      const max = key === "bps" ? MAX_FEE_RATE_BPS : MAX_FEE_RATE_FIXED_CENTS;
      if (value < 0 || value > max) {
        errors.push({ field: `${base}.${key}`, code: "out-of-range" });
      }
    }
  }
  return errors;
}

/**
 * 校验一条新排期（#2883，#2877 的财务配置页接入），规则见
 * feeRateScheduleErrors。只报第一处非法；要一次报出全部的调用方用
 * feeRateScheduleErrors（#3810）。
 */
export function validateFeeRateSchedule(
  input: Omit<FeeRateSchedule, "id">,
  now: Date,
): FeeRateScheduleValid {
  const first = feeRateScheduleErrors(input, now)[0];
  if (first === undefined) {
    return { ok: true };
  }
  return { ok: false, field: first.field, code: first.code };
}
