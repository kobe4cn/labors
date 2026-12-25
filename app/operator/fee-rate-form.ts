// 财务费率页「排期新费率」表单的解析（#2936，费率 2c/6，ADR 0033）：
// 纯函数，路由 action 与测试都直接调。照 app/operator/category-form.ts
// 的骨架：字段先过 singleString（重复字段 / 非字符串 / File 取不到值），
// 百分比与固定额都走 parseNzdToCents（已挡负数、3 位小数、全角数字、
// 空白）——百分比「5」→ 500 bps、「2.7」→ 270 bps（数值与分一致），
// 固定额「0.30」→ 30 分。范围上限不在解析层挡：30.01 / 10.01 解析得出
// 整数，交给 validateFeeRateSchedule 拒为 out-of-range，上限数值只留在
// core 一处。生效时刻用 nzLocalToUtc 按新西兰时间换算（格式错 / 不存在
// 的时刻返回 null）；勾「立即生效」时生效时刻取调用方传入的 now（action
// 里现取的当前时刻），日期与时间字段整个忽略。
import {
  validateFeeRateSchedule,
  type FeeRateScheduleErrorCode,
  type FeeRateScheduleField,
} from "../core/fee-rates";
import type { FeeRateSchedule, FeeRates } from "../core/ports";
import { parseNzdToCents } from "../i18n/money";
import { nzLocalToUtc } from "../i18n/nz-time";
import { singleString } from "./category-form";

/** 表单字段：四个数、日期、时间与「立即生效」复选框。 */
export type FeeRateFormField =
  | "effectiveDate"
  | "effectiveTime"
  | "immediate"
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
  const numbers: Partial<Record<NumberField, number>> = {};
  for (const field of NUMBER_FIELDS) {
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

  if (
    effectiveFrom === undefined ||
    numbers.serviceFeePercent === undefined ||
    numbers.serviceFeeFixed === undefined ||
    numbers.paymentFeePercent === undefined ||
    numbers.paymentFeeFixed === undefined
  ) {
    return { ok: false, errors, values };
  }

  return {
    ok: true,
    effectiveFrom,
    values,
    rates: {
      serviceFee: {
        bps: numbers.serviceFeePercent,
        fixed: numbers.serviceFeeFixed,
      },
      paymentFee: {
        bps: numbers.paymentFeePercent,
        fixed: numbers.paymentFeeFixed,
      },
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
