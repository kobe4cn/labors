// 财务费率页「排期新费率」表单的解析（#2936，费率 2c/6，ADR 0033）：
// 纯函数，路由 action 与测试都直接调。照 app/operator/category-form.ts
// 的骨架：字段先过 singleString（重复字段 / 非字符串 / File 取不到值），
// 百分比与固定额都走 parseNzdToCents（已挡负数、3 位小数、全角数字、
// 空白）——百分比「5」→ 500 bps、「2.7」→ 270 bps（数值与分一致），
// 固定额「0.30」→ 30 分。范围上限不在解析层挡：30.01 / 10.01 解析得出
// 整数，交给 validateFeeRateSchedule 拒为 out-of-range，上限数值只留在
// core 一处。生效时刻用 nzLocalToUtc 按新西兰时间换算（格式错 / 不存在
// 的时刻返回 null）；勾「立即生效」时生效时刻取调用方传入的 now（action
// 里现取的当前时刻），日期与时间字段整个忽略。两项「不收」勾选框（#3041）
// 勾上后那一项固定按 0/0 写进排期（ADR 0033 §1：「关」就是 0/0），它的
// 两个数字框整个跳过——必填与格式校验都不做。
import {
  effectiveFeeRates,
  validateFeeRateSchedule,
  type FeeRateScheduleErrorCode,
  type FeeRateScheduleField,
} from "../core/fee-rates";
import type { FeeRateSchedule, FeeRates, ServiceFeeRate } from "../core/ports";
import { parseNzdToCents } from "../i18n/money";
import { nzLocalToUtc } from "../i18n/nz-time";
import { singleString } from "./category-form";

/** 表单字段：四个数、日期、时间、「立即生效」与两项「不收」复选框。 */
export type FeeRateFormField =
  | "effectiveDate"
  | "effectiveTime"
  | "immediate"
  | "serviceFeeOff"
  | "paymentFeeOff"
  | "serviceFeePercent"
  | "serviceFeeFixed"
  | "paymentFeePercent"
  | "paymentFeeFixed";

/** 错误码：文案按码查字典（operator.feeRates.error.*）。 */
export type FeeRateFormErrorCode =
  | "invalidDate"
  | "invalidNumber"
  | "percentOutOfRange"
  | "fixedOutOfRange"
  | "inThePast"
  | "tooFarFuture";

export type FeeRateFormResult =
  | {
      ok: true;
      effectiveFrom: Date;
      rates: FeeRates;
      /**
       * 用户原样输入（非字符串值记成空串）。成功结果也带着：解析过了、
       * 排期校验（范围 / 时刻窗口）被拒时，回填靠它。
       */
      values: Record<FeeRateFormField, string>;
    }
  | {
      ok: false;
      errors: Partial<Record<FeeRateFormField, FeeRateFormErrorCode>>;
      /** 用户原样输入，失败时回填表单（非字符串值记成空串）。 */
      values: Record<FeeRateFormField, string>;
    };

/** validateFeeRateSchedule 的 field 映射回表单字段（400 错误落框）。 */
export const feeRateFormFieldOf: Record<FeeRateScheduleField, FeeRateFormField> =
  {
    effectiveFrom: "effectiveDate",
    "serviceFee.bps": "serviceFeePercent",
    "serviceFee.fixed": "serviceFeeFixed",
    "paymentFee.bps": "paymentFeePercent",
    "paymentFee.fixed": "paymentFeeFixed",
  };

/** validateFeeRateSchedule 的拒绝原因映射成表单错误码；范围错误按比例
 * 还是固定额分开文案，core 的 out-of-range 一个码在这拆开。 */
export function feeRateFormErrorOf(
  field: FeeRateScheduleField,
  code: FeeRateScheduleErrorCode,
): FeeRateFormErrorCode {
  switch (code) {
    case "not-date":
      return "invalidDate";
    case "in-the-past":
      return "inThePast";
    case "too-far-future":
      return "tooFarFuture";
    case "not-integer":
      return "invalidNumber";
    case "out-of-range":
      return field === "serviceFee.bps" || field === "paymentFee.bps"
        ? "percentOutOfRange"
        : "fixedOutOfRange";
  }
}

const EMPTY_VALUES: Record<FeeRateFormField, string> = {
  effectiveDate: "",
  effectiveTime: "",
  immediate: "",
  serviceFeeOff: "",
  paymentFeeOff: "",
  serviceFeePercent: "",
  serviceFeeFixed: "",
  paymentFeePercent: "",
  paymentFeeFixed: "",
};

/** 四个数字段：解析与回填共用同一份字段表。 */
const NUMBER_FIELDS = [
  "serviceFeePercent",
  "serviceFeeFixed",
  "paymentFeePercent",
  "paymentFeeFixed",
] as const;

type NumberField = (typeof NUMBER_FIELDS)[number];

/**
 * 「不收」勾选框的预填（#3079）：某项按「最新一条待生效排期（没有待生效
 * 就取当前生效）」是 0/0（ADR 0033 §1 的「关」）时默认勾上——表单表达
 * 「下一条排期从哪里接着改」，只改另一项直接提交时，这项按 0/0 带回，
 * 不会在下一条排期里悄悄恢复收费。取值用 effectiveFeeRates 在
 * max(now, 最晚生效时刻) 处算：同一生效时刻取 createdAt 最晚的一条，
 * 撤销行自然覆盖原排期（不能只看 pending 最后一条：里面含已被替代的行）。
 */
export function feeRateFormPrefill(
  schedules: readonly FeeRateSchedule[],
  now: Date,
): { serviceFeeOff: boolean; paymentFeeOff: boolean } {
  const at = schedules.reduce(
    (max, schedule) =>
      schedule.effectiveFrom.getTime() > max.getTime()
        ? schedule.effectiveFrom
        : max,
    now,
  );
  const rates = effectiveFeeRates(schedules, at);
  const isOff = (rate: ServiceFeeRate): boolean =>
    rate.bps === 0 && rate.fixed === 0;
  return {
    serviceFeeOff: isOff(rates.serviceFee),
    paymentFeeOff: isOff(rates.paymentFee),
  };
}

export function parseFeeRateForm(
  form: FormData,
  now: Date,
): FeeRateFormResult {
  const values = { ...EMPTY_VALUES };
  const errors: Partial<Record<FeeRateFormField, FeeRateFormErrorCode>> = {};

  // 「立即生效」复选框：勾了浏览器才提交这个键（value=on）；提交了唯一
  // 字符串值就按勾选处理，日期与时间字段整个忽略。
  const immediateRaw = singleString(form, "immediate");
  const immediate = immediateRaw !== null;
  if (immediateRaw !== null) {
    values.immediate = immediateRaw;
  }

  // 两项「不收（平台承担）」复选框（#3041，ADR 0033 §1）：勾了浏览器才
  // 提交这个键；勾选的那一项固定按 0/0 写进排期，它的两个数字框整个
  // 跳过（框在页面上禁用，提交里带不带值、带什么值都不看）。File /
  // 重复键取不到唯一值，按未勾选处理（同 immediate）。
  const serviceFeeOffRaw = singleString(form, "serviceFeeOff");
  const paymentFeeOffRaw = singleString(form, "paymentFeeOff");
  const serviceFeeOff = serviceFeeOffRaw !== null;
  const paymentFeeOff = paymentFeeOffRaw !== null;
  if (serviceFeeOffRaw !== null) {
    values.serviceFeeOff = serviceFeeOffRaw;
  }
  if (paymentFeeOffRaw !== null) {
    values.paymentFeeOff = paymentFeeOffRaw;
  }

  // 生效时刻：勾「立即生效」取调用方传入的 now（validateFeeRateSchedule
  // 的 in-the-past 判定恰好放行 effectiveFrom === now）；否则按新西兰
  // 本地墙钟换算，取不到唯一字符串（缺键 / File / 重复键）、格式错或不
  // 存在的时刻一律错误落 effectiveDate——时间是日期的一部分，不单独报错。
  let effectiveFrom: Date | undefined;
  if (immediate) {
    effectiveFrom = now;
  } else {
    const date = singleString(form, "effectiveDate");
    const time = singleString(form, "effectiveTime");
    if (date !== null) {
      values.effectiveDate = date;
    }
    if (time !== null) {
      values.effectiveTime = time;
    }
    const utc = date !== null && time !== null ? nzLocalToUtc(date, time) : null;
    if (utc === null) {
      errors.effectiveDate = "invalidDate";
    } else {
      effectiveFrom = utc;
    }
  }

  // 四个数：先唯一字符串再 parseNzdToCents，负数 / 全角 / 空白 / 三位
  // 小数都返回 null；上限（30% / NZ$10）由 validateFeeRateSchedule 拒。
  // 勾了「不收」的那一项：两个数字框整个跳过，values 留空串。
  const numbers: Partial<Record<NumberField, number>> = {};
  for (const field of NUMBER_FIELDS) {
    const off =
      field === "serviceFeePercent" || field === "serviceFeeFixed"
        ? serviceFeeOff
        : paymentFeeOff;
    if (off) {
      continue;
    }
    const raw = singleString(form, field);
    if (raw === null) {
      errors[field] = "invalidNumber";
      continue;
    }
    values[field] = raw;
    const cents = parseNzdToCents(raw);
    if (cents === null) {
      errors[field] = "invalidNumber";
    } else {
      numbers[field] = cents;
    }
  }

  // 勾「不收」的那一项固定 0/0，没勾的照旧必须两个数都解析出来。
  const serviceFeePercent = serviceFeeOff ? 0 : numbers.serviceFeePercent;
  const serviceFeeFixed = serviceFeeOff ? 0 : numbers.serviceFeeFixed;
  const paymentFeePercent = paymentFeeOff ? 0 : numbers.paymentFeePercent;
  const paymentFeeFixed = paymentFeeOff ? 0 : numbers.paymentFeeFixed;
  if (
    effectiveFrom === undefined ||
    serviceFeePercent === undefined ||
    serviceFeeFixed === undefined ||
    paymentFeePercent === undefined ||
    paymentFeeFixed === undefined
  ) {
    return { ok: false, errors, values };
  }

  return {
    ok: true,
    effectiveFrom,
    values,
    rates: {
      serviceFee: { bps: serviceFeePercent, fixed: serviceFeeFixed },
      paymentFee: { bps: paymentFeePercent, fixed: paymentFeeFixed },
    },
  };
}

/** 表单解析通过后，action 还要过 core 的排期校验（范围与时刻窗口）；
 *  失败时把 core 的字段与原因映射回表单错误码，400 照样落框。 */
export function validateFeeRateForm(
  input: Omit<FeeRateSchedule, "id">,
  now: Date,
): { ok: true } | {
  ok: false;
  field: FeeRateFormField;
  code: FeeRateFormErrorCode;
} {
  const valid = validateFeeRateSchedule(input, now);
  if (valid.ok) {
    return valid;
  }
  return {
    ok: false,
    field: feeRateFormFieldOf[valid.field],
    code: feeRateFormErrorOf(valid.field, valid.code),
  };
}
