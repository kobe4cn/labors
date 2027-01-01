// parseFeeRateForm（#2936，费率 2c/6）的契约：财务费率页排期表单的
// 解析。写法照 app/operator/auto-grab-form.test.ts：数字字段灌共用恶意
// 输入用例集（app/test/malicious-inputs.ts），断言 ok:false 且错误落在
// 被灌的字段、原样回填；范围上限不在解析层挡（30.01 / 10.01 解析放行、
// 由 core 的排期校验拒为 out-of-range，见 fee-rate-form.ts 文件头），这里
// 把两层分开锁住；日期 / 时间格式错、不存在的时刻、夏令时跳过的时刻错误
// 落 effectiveDate；「立即生效」用调用方传入的 now。多处非法一次报全、
// 恶意值与规则错误并存（#3810）的用例在文件末尾。
import { describe, expect, it } from "vitest";

import { validateFeeRateSchedule } from "../core/fee-rates";
import type { FeeRateSchedule, FeeRates } from "../core/ports";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  type MaliciousCase,
} from "../test/malicious-inputs";
import {
  feeRateFormFieldOf,
  feeRateFormErrorOf,
  feeRateFormErrors,
  feeRateFormPrefill,
  parseFeeRateForm,
  validateFeeRateForm,
  type FeeRateFormField,
  type FeeRateFormResult,
} from "./fee-rate-form";

/** 固定的「现在」：新西兰时间 2026-12-25 16:00（NZDT，UTC+13）。 */
const NOW = new Date("2026-12-25T03:00:00.000Z");

/** 一份全部合法的表单：明天 10:00（新西兰时间）生效。 */
function validForm(): FormData {
  const form = new FormData();
  form.set("effectiveDate", "2026-12-26");
  form.set("effectiveTime", "10:00");
  form.set("serviceFeePercent", "5");
  form.set("serviceFeeFixed", "0");
  form.set("paymentFeePercent", "2.7");
  form.set("paymentFeeFixed", "0.30");
  return form;
}

/** 覆写若干字段，其余保持合法：被测字段是唯一的不确定来源。 */
function formWith(
  overrides: Partial<Record<FeeRateFormField, string>>,
): FormData {
  const form = validForm();
  for (const [name, value] of Object.entries(overrides)) {
    form.set(name, value);
  }
  return form;
}

/** 删掉若干字段：勾「不收」后浏览器不再提交被禁用的数字框。 */
function formWithout(...fields: FeeRateFormField[]): FormData {
  const form = validForm();
  for (const field of fields) {
    form.delete(field);
  }
  return form;
}

/** 四个数字字段（日期 / 时间 / 复选框的字段错误另测）。 */
const NUMBER_FIELDS: readonly FeeRateFormField[] = [
  "serviceFeePercent",
  "serviceFeeFixed",
  "paymentFeePercent",
  "paymentFeeFixed",
];

/** 断言解析失败并收窄类型：意外成功时直接抛错，测试不空过。 */
function expectRejected(
  result: FeeRateFormResult,
): asserts result is Extract<FeeRateFormResult, { ok: false }> {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("parseFeeRateForm 不该成功");
  }
}

/** 字段 × 用例矩阵：label 带字段名，it.each 输出可读。 */
function fieldCases(
  category: readonly MaliciousCase<string>[],
): Array<{ label: string; field: FeeRateFormField; value: string }> {
  return NUMBER_FIELDS.flatMap((field) =>
    category.map(({ label, value }) => ({
      label: `${field} = ${label}`,
      field,
      value,
    })),
  );
}

describe("parseFeeRateForm：合法表单", () => {
  it("全部合法：生效时刻按新西兰时间换算成 UTC，四个数换算成 bps / 分", () => {
    const result = parseFeeRateForm(validForm(), NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 明天 10:00 新西兰时间（NZDT）= 2026-12-25T21:00Z。
    expect(result.effectiveFrom.toISOString()).toBe("2026-12-25T21:00:00.000Z");
    expect(result.rates).toEqual({
      serviceFee: { bps: 500, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    });
  });

  it("百分比按两位小数换算成 bps：2.7% → 270 bps（数值与分一致）", () => {
    const result = parseFeeRateForm(formWith({ paymentFeePercent: "2.7" }), NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rates.paymentFee.bps).toBe(270);
  });

  it("成功结果也带回 values：解析放行、校验被拒（31%）时回填还能用它", () => {
    const result = parseFeeRateForm(formWith({ serviceFeePercent: "31" }), NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.values.serviceFeePercent).toBe("31");
    expect(result.values.serviceFeeFixed).toBe("0");
  });

  it("勾「立即生效」：生效时刻用传入的 now，日期 / 时间字段缺失或非法都不牵动", () => {
    for (const form of [
      formWith({ immediate: "on" }),
      (() => {
        // 勾选 + 日期时间整个缺失（复选框表单不提交这两个框也成立）。
        const bare = new FormData();
        bare.set("immediate", "on");
        bare.set("serviceFeePercent", "5");
        bare.set("serviceFeeFixed", "0");
        bare.set("paymentFeePercent", "2.7");
        bare.set("paymentFeeFixed", "0.30");
        return bare;
      })(),
      formWith({ immediate: "on", effectiveDate: "not-a-date", effectiveTime: "25:99" }),
    ]) {
      const result = parseFeeRateForm(form, NOW);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      // 同一时刻（effectiveFrom === now，validateFeeRateSchedule 恰好放行）。
      expect(result.effectiveFrom.getTime()).toBe(NOW.getTime());
    }
  });
});

describe("parseFeeRateForm × 共用恶意输入用例集（数字字段）", () => {
  // 控制字符（TAB / LF / NUL 等夹在数字里）与全角数字：parseNzdToCents
  // 的正则只认 ASCII 数字与小数点，全部挡为 invalidNumber。
  it.each(fieldCases(controlChars))("控制字符（$label）：invalidNumber 落字段", ({ field, value }) => {
    const result = parseFeeRateForm(formWith({ [field]: value }), NOW);

    expectRejected(result);
    expect(result.errors[field]).toBe("invalidNumber");
    // 其余字段合法：格式错也要过 core（#3810），但不能带出连带错误。
    expect(Object.keys(result.errors)).toEqual([field]);
    // 非法输入原样回填（400 时用户改一个字符就行）。
    expect(result.values[field]).toBe(value);
  });

  it.each(fieldCases(fullWidthDigits))("非 ASCII 近形字符（$label）：invalidNumber 落字段", ({ field, value }) => {
    const result = parseFeeRateForm(formWith({ [field]: value }), NOW);

    expectRejected(result);
    expect(result.errors[field]).toBe("invalidNumber");
    expect(Object.keys(result.errors)).toEqual([field]);
  });

  it.each(fieldCases(emptyAndLong))("空串与超长串（$label）：invalidNumber 落字段", ({ field, value }) => {
    const result = parseFeeRateForm(formWith({ [field]: value }), NOW);

    expectRejected(result);
    expect(result.errors[field]).toBe("invalidNumber");
    expect(Object.keys(result.errors)).toEqual([field]);
  });
});

describe("parseFeeRateForm：数字形态与非字符串", () => {
  it.each([
    ["负数 -5", "-5"],
    ["负零 -0", "-0"],
    ["三位小数 0.001", "0.001"],
    ["正号 +5", "+5"],
    ["科学计数 1e3", "1e3"],
    ["首尾空白  5 ", " 5 "],
  ])("%s：invalidNumber 落字段（负数 / 小数超两位 / 空白都不放行）", (_label, value) => {
    const result = parseFeeRateForm(formWith({ serviceFeePercent: value }), NOW);

    expectRejected(result);
    expect(result.errors.serviceFeePercent).toBe("invalidNumber");
    expect(result.values.serviceFeePercent).toBe(value);
  });

  // FormData 里能出现的非字符串只有 File（append 对数字等会强转成字符
  // 串）：File 代表这一类（先例 app/worker/credential-form.test.ts）。
  it.each(NUMBER_FIELDS)("File 值（%s）：invalidNumber 挡下，回填空串", (field) => {
    const form = validForm();
    form.set(field, new File(["evil"], "evil.txt", { type: "text/plain" }));

    const result = parseFeeRateForm(form, NOW);

    expectRejected(result);
    expect(result.errors[field]).toBe("invalidNumber");
    // 非字符串回填空串（不把 File 字符串化）。
    expect(result.values[field]).toBe("");
  });

  it.each(NUMBER_FIELDS)("同名字段提交两次（%s）：invalidNumber 挡下", (field) => {
    const form = validForm();
    form.append(field, "2");
    form.append(field, "3");

    const result = parseFeeRateForm(form, NOW);

    expectRejected(result);
    expect(result.errors[field]).toBe("invalidNumber");
    expect(result.values[field]).toBe("");
  });

  it("缺字段：缺失的数字字段逐个 invalidNumber，已填的原样回填", () => {
    const form = new FormData();
    form.set("effectiveDate", "2026-12-26");
    form.set("effectiveTime", "10:00");
    form.set("serviceFeePercent", "5");

    const result = parseFeeRateForm(form, NOW);

    expectRejected(result);
    expect(result.errors.serviceFeePercent).toBeUndefined();
    expect(result.errors.serviceFeeFixed).toBe("invalidNumber");
    expect(result.errors.paymentFeePercent).toBe("invalidNumber");
    expect(result.errors.paymentFeeFixed).toBe("invalidNumber");
    expect(result.values.serviceFeePercent).toBe("5");
  });
});

describe("parseFeeRateForm：生效时刻", () => {
  it.each([
    ["日期格式错 26-12-2026", "26-12-2026", "10:00"],
    ["日期格式错 20261226", "20261226", "10:00"],
    ["日期带控制字符", "2026-12-26\t", "10:00"],
    ["日期不存在 2026-02-30", "2026-02-30", "10:00"],
    ["时间格式错 9:00（缺前导零）", "2026-12-26", "9:00"],
    ["时间格式错 10:00:00（带秒）", "2026-12-26", "10:00:00"],
    ["时间越界 24:00", "2026-12-26", "24:00"],
    ["夏令时跳过的时刻 2026-09-27 02:30", "2026-09-27", "02:30"],
  ])("%s：invalidDate 落 effectiveDate，不落时间框", (_label, date, time) => {
    const result = parseFeeRateForm(formWith({ effectiveDate: date, effectiveTime: time }), NOW);

    expectRejected(result);
    expect(result.errors.effectiveDate).toBe("invalidDate");
    expect(result.errors.effectiveTime).toBeUndefined();
  });

  it("缺日期或缺时间键：同样 invalidDate 落 effectiveDate，时间框不单独报错", () => {
    const noDate = validForm();
    noDate.delete("effectiveDate");
    const noTime = validForm();
    noTime.delete("effectiveTime");
    for (const form of [noDate, noTime]) {
      const result = parseFeeRateForm(form, NOW);
      expectRejected(result);
      expect(result.errors.effectiveDate).toBe("invalidDate");
      expect(result.errors.effectiveTime).toBeUndefined();
    }
  });

  it("重复的日期键：invalidDate 挡下（singleString 取不到唯一值）", () => {
    const form = validForm();
    form.append("effectiveDate", "2026-12-27");

    const result = parseFeeRateForm(form, NOW);

    expectRejected(result);
    expect(result.errors.effectiveDate).toBe("invalidDate");
    // 重复键回填空串（不回填其中任何一个）。
    expect(result.values.effectiveDate).toBe("");
  });

  it("生效时刻早于现在 / 超过 366 天：解析放行，由 validateFeeRateForm 拒", () => {
    // 昨天 16:00（新西兰时间）= 2026-12-24T03:00Z。
    const past = parseFeeRateForm(
      formWith({ effectiveDate: "2026-12-24", effectiveTime: "16:00" }),
      NOW,
    );
    expect(past.ok).toBe(true);
    if (past.ok) {
      const valid = validateFeeRateForm(
        { effectiveFrom: past.effectiveFrom, rates: past.rates, createdAt: NOW },
        NOW,
      );
      expect(valid.ok).toBe(false);
      if (!valid.ok) {
        expect(valid.field).toBe("effectiveDate");
        expect(valid.code).toBe("inThePast");
      }
    }

    // 2028-01-01 10:00（新西兰时间）距 NOW 超过 366 天。
    const far = parseFeeRateForm(
      formWith({ effectiveDate: "2028-01-01", effectiveTime: "10:00" }),
      NOW,
    );
    expect(far.ok).toBe(true);
    if (far.ok) {
      const valid = validateFeeRateForm(
        { effectiveFrom: far.effectiveFrom, rates: far.rates, createdAt: NOW },
        NOW,
      );
      expect(valid.ok).toBe(false);
      if (!valid.ok) {
        expect(valid.field).toBe("effectiveDate");
        expect(valid.code).toBe("tooFarFuture");
      }
    }
  });
});

describe("parseFeeRateForm：「不收」勾选框（#3041）", () => {
  /** 勾「不收」的表单：那一项的两个数字框按 mode 造「没填」的形态
   *  （缺失 = 页面上禁用后浏览器不再提交；空串 / 留旧值 = 篡改或 JS
   *  没跑时的提交），另一项照常。 */
  function offForm(
    fee: "serviceFee" | "paymentFee",
    mode: "missing" | "empty" | "stale",
  ): FormData {
    const percent = `${fee}Percent` as FeeRateFormField;
    const fixed = `${fee}Fixed` as FeeRateFormField;
    const form =
      mode === "missing"
        ? formWithout(percent, fixed)
        : formWith(
            mode === "empty"
              ? { [percent]: "", [fixed]: "" }
              : { [percent]: "6", [fixed]: "0.50" },
          );
    form.set(`${fee}Off`, "on");
    return form;
  }

  it.each(["serviceFee", "paymentFee"] as const)(
    "只勾 %sOff：这一项按 0/0（数字框缺失 / 空串 / 留旧值都放行），另一项照常解析",
    (fee) => {
      const other = fee === "serviceFee" ? "paymentFee" : "serviceFee";
      for (const mode of ["missing", "empty", "stale"] as const) {
        const result = parseFeeRateForm(offForm(fee, mode), NOW);

        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.rates[fee]).toEqual({ bps: 0, fixed: 0 });
        // 另一项不受勾选影响，照常按表单值解析。
        expect(result.rates[other]).toEqual(
          fee === "serviceFee"
            ? { bps: 270, fixed: 30 }
            : { bps: 500, fixed: 0 },
        );
        expect(result.values[`${fee}Off`]).toBe("on");
        // 跳过的数字框回填空串：400 重渲染时框保持禁用且为空。
        expect(result.values[`${fee}Percent`]).toBe("");
      }
    },
  );

  it("两项都勾：四个数字框整个缺失也通过，两项都按 0/0", () => {
    const form = formWithout(...NUMBER_FIELDS);
    form.set("serviceFeeOff", "on");
    form.set("paymentFeeOff", "on");

    const result = parseFeeRateForm(form, NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rates).toEqual({
      serviceFee: { bps: 0, fixed: 0 },
      paymentFee: { bps: 0, fixed: 0 },
    });
  });

  it("勾选框原样回填：日期非法时 values.serviceFeeOff 带回 on（400 重渲染勾选保持）", () => {
    const result = parseFeeRateForm(
      formWith({ serviceFeeOff: "on", effectiveDate: "26-12-2026" }),
      NOW,
    );

    expectRejected(result);
    expect(result.errors.effectiveDate).toBe("invalidDate");
    expect(result.values.serviceFeeOff).toBe("on");
  });

  it("勾选框是 File 或重复键：按未勾选处理，数字框缺失照旧 invalidNumber", () => {
    const file = formWithout("serviceFeePercent");
    file.set("serviceFeeOff", new File(["x"], "x.txt", { type: "text/plain" }));
    const fileResult = parseFeeRateForm(file, NOW);
    expectRejected(fileResult);
    expect(fileResult.errors.serviceFeePercent).toBe("invalidNumber");

    const duplicated = formWithout("paymentFeePercent");
    duplicated.append("paymentFeeOff", "on");
    duplicated.append("paymentFeeOff", "on");
    const dupResult = parseFeeRateForm(duplicated, NOW);
    expectRejected(dupResult);
    expect(dupResult.errors.paymentFeePercent).toBe("invalidNumber");
  });

  it("没勾（键缺失）：数字框缺失照旧 invalidNumber，不放宽现有校验", () => {
    const result = parseFeeRateForm(formWithout("paymentFeePercent"), NOW);

    expectRejected(result);
    expect(result.errors.paymentFeePercent).toBe("invalidNumber");
    expect(result.errors.paymentFeeFixed).toBeUndefined();
  });
});

describe("feeRateFormPrefill：「不收」勾选框的默认勾选（#3079）", () => {
  const NON_ZERO: FeeRates = {
    serviceFee: { bps: 600, fixed: 0 },
    paymentFee: { bps: 270, fixed: 30 },
  };
  const SERVICE_ZERO: FeeRates = {
    serviceFee: { bps: 0, fixed: 0 },
    paymentFee: { bps: 270, fixed: 30 },
  };
  const PAYMENT_ZERO: FeeRates = {
    serviceFee: { bps: 600, fixed: 0 },
    paymentFee: { bps: 0, fixed: 0 },
  };
  /** 排期只追加：造行 helper（id 按录入时刻造，不重复）。 */
  const scheduleOf = (
    effectiveFrom: Date,
    createdAt: Date,
    rates: FeeRates,
  ): FeeRateSchedule => ({
    id: `s-${createdAt.getTime()}`,
    effectiveFrom,
    rates,
    createdAt,
  });
  const PAST_FROM = new Date("2026-01-01T00:00:00.000Z");
  const PAST_AT = new Date("2025-12-01T00:00:00.000Z");
  const FUTURE_FROM = new Date("2027-06-01T00:00:00.000Z");
  const FUTURE_AT = new Date("2026-12-20T00:00:00.000Z");

  it("没有排期：回落默认费率（两项都非 0/0），两个勾选框都不勾", () => {
    expect(feeRateFormPrefill([], NOW)).toEqual({
      serviceFeeOff: false,
      paymentFeeOff: false,
    });
  });

  it("两项当前生效都非 0/0：两个勾选框都不勾（行为不变）", () => {
    expect(
      feeRateFormPrefill([scheduleOf(PAST_FROM, PAST_AT, NON_ZERO)], NOW),
    ).toEqual({ serviceFeeOff: false, paymentFeeOff: false });
  });

  it("当前支付手续费 0/0、没有待生效：paymentFeeOff 勾上，serviceFeeOff 不勾", () => {
    expect(
      feeRateFormPrefill([scheduleOf(PAST_FROM, PAST_AT, PAYMENT_ZERO)], NOW),
    ).toEqual({ serviceFeeOff: false, paymentFeeOff: true });
  });

  it("当前平台服务费 0/0、没有待生效：serviceFeeOff 勾上，paymentFeeOff 不勾", () => {
    expect(
      feeRateFormPrefill([scheduleOf(PAST_FROM, PAST_AT, SERVICE_ZERO)], NOW),
    ).toEqual({ serviceFeeOff: true, paymentFeeOff: false });
  });

  it("判定口径以最新一条待生效为准：当前 0/0 但最新待生效非 0/0 → 不勾", () => {
    const schedules = [
      scheduleOf(PAST_FROM, PAST_AT, PAYMENT_ZERO),
      scheduleOf(FUTURE_FROM, FUTURE_AT, NON_ZERO),
    ];
    expect(feeRateFormPrefill(schedules, NOW)).toEqual({
      serviceFeeOff: false,
      paymentFeeOff: false,
    });
  });

  it("当前非 0/0 但最新待生效 0/0 → 勾上（表单表达下一条排期的最终状态）", () => {
    const schedules = [
      scheduleOf(PAST_FROM, PAST_AT, NON_ZERO),
      scheduleOf(FUTURE_FROM, FUTURE_AT, PAYMENT_ZERO),
    ];
    expect(feeRateFormPrefill(schedules, NOW)).toEqual({
      serviceFeeOff: false,
      paymentFeeOff: true,
    });
  });

  it("同一生效时刻取 createdAt 最晚的一条：撤销行把排期改回 0/0 → 勾上，改回非 0/0 → 不勾", () => {
    const revokedToZero = [
      scheduleOf(FUTURE_FROM, FUTURE_AT, NON_ZERO),
      scheduleOf(FUTURE_FROM, new Date(FUTURE_AT.getTime() + 1), PAYMENT_ZERO),
    ];
    expect(feeRateFormPrefill(revokedToZero, NOW)).toEqual({
      serviceFeeOff: false,
      paymentFeeOff: true,
    });
    const revokedToNonZero = [
      scheduleOf(FUTURE_FROM, FUTURE_AT, PAYMENT_ZERO),
      scheduleOf(FUTURE_FROM, new Date(FUTURE_AT.getTime() + 1), NON_ZERO),
    ];
    expect(feeRateFormPrefill(revokedToNonZero, NOW)).toEqual({
      serviceFeeOff: false,
      paymentFeeOff: false,
    });
  });
});

describe("范围上限：解析层放行、validateFeeRateForm 拒（上限数值只留在 core）", () => {
  /** 组装 validateFeeRateForm 的输入（解析结果 + action 补的字段）。 */
  function inputOf(result: { effectiveFrom: Date; rates: FeeRates }) {
    return {
      effectiveFrom: result.effectiveFrom,
      rates: result.rates,
      createdBy: "operator-1",
      createdAt: NOW,
    };
  }

  it("边界 30% / NZ$10：解析与校验都放行", () => {
    const result = parseFeeRateForm(
      formWith({ serviceFeePercent: "30", serviceFeeFixed: "10" }),
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(validateFeeRateForm(inputOf(result), NOW)).toEqual({ ok: true });
  });

  it("30.01%：解析放行（3001 bps），校验拒 percentOutOfRange 落 serviceFeePercent", () => {
    const result = parseFeeRateForm(formWith({ serviceFeePercent: "30.01" }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const valid = validateFeeRateForm(inputOf(result), NOW);
    expect(valid.ok).toBe(false);
    if (!valid.ok) {
      expect(valid.field).toBe("serviceFeePercent");
      expect(valid.code).toBe("percentOutOfRange");
    }
  });

  it("NZ$10.01：解析放行（1001 分），校验拒 fixedOutOfRange 落 serviceFeeFixed", () => {
    const result = parseFeeRateForm(formWith({ serviceFeeFixed: "10.01" }), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const valid = validateFeeRateForm(inputOf(result), NOW);
    expect(valid.ok).toBe(false);
    if (!valid.ok) {
      expect(valid.field).toBe("serviceFeeFixed");
      expect(valid.code).toBe("fixedOutOfRange");
    }
  });

  it("支付手续费两端同样受上限：30.01% / 10.01 落各自字段", () => {
    const result = parseFeeRateForm(
      formWith({ paymentFeePercent: "30.01", paymentFeeFixed: "10.01" }),
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // core 只报第一个错：比例先于固定额，两个数分开测。
    const first = validateFeeRateForm(inputOf(result), NOW);
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.field).toBe("paymentFeePercent");
    }
    const second = validateFeeRateForm(
      {
        ...inputOf(result),
        rates: { ...result.rates, paymentFee: { bps: 0, fixed: result.rates.paymentFee.fixed } },
      },
      NOW,
    );
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.field).toBe("paymentFeeFixed");
    }
  });
});

describe("core 校验字段 / 原因映射回表单", () => {
  it("feeRateFormFieldOf：五个 core 字段各映射到表单字段", () => {
    expect(feeRateFormFieldOf.effectiveFrom).toBe("effectiveDate");
    expect(feeRateFormFieldOf["serviceFee.bps"]).toBe("serviceFeePercent");
    expect(feeRateFormFieldOf["serviceFee.fixed"]).toBe("serviceFeeFixed");
    expect(feeRateFormFieldOf["paymentFee.bps"]).toBe("paymentFeePercent");
    expect(feeRateFormFieldOf["paymentFee.fixed"]).toBe("paymentFeeFixed");
  });

  it("feeRateFormErrorOf：时刻三类映射日期字段文案码，范围按比例 / 固定额拆开", () => {
    expect(feeRateFormErrorOf("effectiveFrom", "not-date")).toBe("invalidDate");
    expect(feeRateFormErrorOf("effectiveFrom", "in-the-past")).toBe("inThePast");
    expect(feeRateFormErrorOf("effectiveFrom", "too-far-future")).toBe("tooFarFuture");
    expect(feeRateFormErrorOf("serviceFee.bps", "out-of-range")).toBe("percentOutOfRange");
    expect(feeRateFormErrorOf("paymentFee.bps", "out-of-range")).toBe("percentOutOfRange");
    expect(feeRateFormErrorOf("serviceFee.fixed", "out-of-range")).toBe("fixedOutOfRange");
    expect(feeRateFormErrorOf("paymentFee.fixed", "out-of-range")).toBe("fixedOutOfRange");
    // 表单解析给不出非整数，防御性映射仍在（Date 对象直接进 core 才会撞）。
    expect(feeRateFormErrorOf("serviceFee.bps", "not-integer")).toBe("invalidNumber");
  });

  it("validateFeeRateSchedule 直接拒非 Date 的 effectiveFrom：映射成 invalidDate（挡住绕过表单的调用）", () => {
    const valid = validateFeeRateSchedule(
      {
        effectiveFrom: "2026-12-26" as unknown as Date,
        rates: { serviceFee: { bps: 0, fixed: 0 }, paymentFee: { bps: 0, fixed: 0 } },
        createdAt: NOW,
      },
      NOW,
    );
    expect(valid.ok).toBe(false);
    if (!valid.ok) {
      expect(valid.field).toBe("effectiveFrom");
      expect(valid.code).toBe("not-date");
      expect(feeRateFormFieldOf[valid.field]).toBe("effectiveDate");
      expect(feeRateFormErrorOf(valid.field, valid.code)).toBe("invalidDate");
    }
  });
});

describe("多处非法一次报全（#3810，FEE-028）", () => {
  it("abc + 31 + 过去时刻：三个字段各报各的，abc 那格是解析层的 invalidNumber", () => {
    const result = parseFeeRateForm(
      formWith({
        effectiveDate: "2026-12-24",
        effectiveTime: "16:00",
        serviceFeePercent: "31",
        paymentFeePercent: "abc",
      }),
      NOW,
    );

    expectRejected(result);
    // toStrictEqual：键集合恰好这三个（toEqual 会放过值为 undefined 的键）。
    expect(result.errors).toStrictEqual({
      effectiveDate: "inThePast",
      serviceFeePercent: "percentOutOfRange",
      paymentFeePercent: "invalidNumber",
    });
    // 非法输入原样回填。
    expect(result.values.effectiveDate).toBe("2026-12-24");
    expect(result.values.serviceFeePercent).toBe("31");
    expect(result.values.paymentFeePercent).toBe("abc");
  });

  it("日期格式错 + 比例 31：日期落 invalidDate，比例照样报 percentOutOfRange", () => {
    const result = parseFeeRateForm(
      formWith({ effectiveDate: "26-12-2026", serviceFeePercent: "31" }),
      NOW,
    );

    expectRejected(result);
    expect(result.errors).toStrictEqual({
      effectiveDate: "invalidDate",
      serviceFeePercent: "percentOutOfRange",
    });
  });

  it("四个数都解析不出：四格都是 invalidNumber，合法的生效时刻不带连带错误", () => {
    const result = parseFeeRateForm(
      formWith({
        serviceFeePercent: "abc",
        serviceFeeFixed: "",
        paymentFeePercent: "３",
        paymentFeeFixed: "-1",
      }),
      NOW,
    );

    expectRejected(result);
    expect(result.errors).toStrictEqual({
      serviceFeePercent: "invalidNumber",
      serviceFeeFixed: "invalidNumber",
      paymentFeePercent: "invalidNumber",
      paymentFeeFixed: "invalidNumber",
    });
  });

  it("解析层报错不影响 core 报其余字段的规则错（固定额超限与解析失败的字段并存）", () => {
    const result = parseFeeRateForm(
      formWith({ serviceFeePercent: "abc", serviceFeeFixed: "10.01" }),
      NOW,
    );

    expectRejected(result);
    expect(result.errors).toStrictEqual({
      serviceFeePercent: "invalidNumber",
      serviceFeeFixed: "fixedOutOfRange",
    });
  });

  // 恶意值与规则错误同在一次提交里：恶意值灌进 Service Fee 比例、支付
  // 手续费固定额同时超上限。恶意值只落自己那一格（解析层的
  // invalidNumber），另一格的规则错误照常报出，不带连带错误。
  it.each([
    ...allMaliciousStrings,
    ...fullWidthDigits,
    ...invisibleAndBidi,
    ...invisibleFormatting,
  ])("恶意输入（$label）+ 固定额超上限：两处各报各的，不带连带错误", ({ value }) => {
    const form = formWith({
      serviceFeePercent: value,
      paymentFeeFixed: "10.01",
    });
    const result = parseFeeRateForm(form, NOW);

    expectRejected(result);
    expect(result.errors).toStrictEqual({
      serviceFeePercent: "invalidNumber",
      paymentFeeFixed: "fixedOutOfRange",
    });
    // 恶意值原样回填（400 时用户改一个字符就行），不串到别的字段。比对
    // 表单里实际存的值：单独代理字符 FormData 存不进，set 时就换成了
    // U+FFFD（真实请求体是 UTF-8 字节，同样到不了解析层）。
    expect(result.values.serviceFeePercent).toBe(form.get("serviceFeePercent"));
    expect(result.values.paymentFeeFixed).toBe("10.01");
  });

  it("feeRateFormErrors：规则错误一次全报（时刻、两项比例、一项固定额），全部合法返回空对象", () => {
    const parsed = parseFeeRateForm(
      formWith({
        effectiveDate: "2026-12-24",
        effectiveTime: "16:00",
        serviceFeePercent: "31",
        paymentFeePercent: "30.01",
        paymentFeeFixed: "10.01",
      }),
      NOW,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(
      feeRateFormErrors(
        { effectiveFrom: parsed.effectiveFrom, rates: parsed.rates, createdAt: NOW },
        NOW,
      ),
    ).toStrictEqual({
      effectiveDate: "inThePast",
      serviceFeePercent: "percentOutOfRange",
      paymentFeePercent: "percentOutOfRange",
      paymentFeeFixed: "fixedOutOfRange",
    });

    const valid = parseFeeRateForm(validForm(), NOW);
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    expect(
      feeRateFormErrors(
        { effectiveFrom: valid.effectiveFrom, rates: valid.rates, createdAt: NOW },
        NOW,
      ),
    ).toStrictEqual({});
  });

  it("feeRateFormErrors 与 validateFeeRateForm（旧签名，只报第一处）指向同一处", () => {
    const parsed = parseFeeRateForm(
      formWith({ serviceFeePercent: "31", paymentFeeFixed: "10.01" }),
      NOW,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const input = { effectiveFrom: parsed.effectiveFrom, rates: parsed.rates, createdAt: NOW };
    const first = validateFeeRateForm(input, NOW);
    expect(first.ok).toBe(false);
    if (first.ok) return;
    // 旧签名报的第一处就是 feeRateFormErrors 的第一项（Service Fee 先于
    // 支付手续费），后一项只在 feeRateFormErrors 里出现。
    expect(Object.entries(feeRateFormErrors(input, NOW))).toStrictEqual([
      [first.field, first.code],
      ["paymentFeeFixed", "fixedOutOfRange"],
    ]);
    expect(first).toStrictEqual({
      ok: false,
      field: "serviceFeePercent",
      code: "percentOutOfRange",
    });
  });
});
