// parseCategoryForm（#180）的契约：对每个字段灌共用恶意输入用例集
// （app/test/malicious-inputs.ts，文件头约定不在别的模块再抄一套），断言
// ok:false 且错误落在被灌的那个字段；再加范围边界、Price Guide 两端
// 组合、证据类型白名单与全部合法时的 params 精确等值。写法照
// app/test/malicious-inputs.test.ts（每类别一个 it.each）。
import { describe, expect, it } from "vitest";

import {
  parseCategoryForm,
  type CategoryField,
} from "./category-form";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
  type MaliciousCase,
} from "../test/malicious-inputs";

/** 一份全部合法的表单（覆盖九个字段，含 Price Guide 两端）。 */
function validForm(): FormData {
  const form = new FormData();
  form.set("callOutFee", "90");
  form.set("minPhotos", "3");
  form.set("priceGuideMin", "50");
  form.set("priceGuideMax", "100");
  form.set("warrantyDays", "30");
  form.set("feePercent", "5.25");
  form.set("feeFixed", "0.50");
  form.set("evidenceType", "before-after");
  form.set("noShowGraceMinutes", "45");
  return form;
}

/** 覆写若干字段，其余保持合法：被测字段是唯一的不确定来源。 */
function formWith(overrides: Partial<Record<CategoryField, string>>): FormData {
  const form = validForm();
  for (const [name, value] of Object.entries(overrides)) {
    form.set(name, value);
  }
  return form;
}

const ALL_FIELDS: readonly CategoryField[] = [
  "callOutFee",
  "minPhotos",
  "priceGuideMin",
  "priceGuideMax",
  "warrantyDays",
  "feePercent",
  "feeFixed",
  "evidenceType",
];

/**
 * 字段 × 用例矩阵：Price Guide 两端「单端恶意、另一端合法」（票的
 * Tests 一节），其余字段单独灌。label 带字段名，it.each 输出可读。
 */
function fieldCases(
  category: readonly MaliciousCase<string>[],
): Array<{ label: string; field: CategoryField; value: string }> {
  return ALL_FIELDS.flatMap((field) =>
    category.map(({ label, value }) => ({
      label: `${field} = ${label}`,
      field,
      value,
    })),
  );
}

describe("parseCategoryForm × 恶意输入用例集", () => {
  it.each(fieldCases(controlChars))(
    "控制字符 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseCategoryForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
        // 回填原样字符串，供 400 页面放回输入框。
        expect(result.values[field]).toBe(value);
      }
    },
  );

  it.each(fieldCases(slashBackslash))(
    "反斜杠与斜杠组合 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseCategoryForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(protocolAndAt))(
    "协议与 @ 形式 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseCategoryForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(nonAsciiLookalikes))(
    "非 ASCII 近形字符 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseCategoryForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(fullWidthDigits))(
    "全角数字 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseCategoryForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(emptyAndLong))(
    "空串 / 空白 / 超长 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseCategoryForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );
});

describe("parseCategoryForm × 非字符串值", () => {
  it.each(ALL_FIELDS)("%s：File 值按 invalid 挡下", (field) => {
    const form = validForm();
    form.set(field, new File(["evil"], "evil.txt", { type: "text/plain" }));

    const result = parseCategoryForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe("invalid");
      // 非字符串回填空串（不把 File 字符串化）。
      expect(result.values[field]).toBe("");
    }
  });

  it.each(ALL_FIELDS)("%s：同名字段提交两次按 invalid 挡下", (field) => {
    const form = validForm();
    form.append(field, "90");
    form.append(field, "80");

    const result = parseCategoryForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe("invalid");
      // getAll 取回的是字符串，原样回填最后一个之前不偏袒任何一个值。
      expect(typeof result.values[field]).toBe("string");
    }
  });
});

describe("parseCategoryForm：范围边界", () => {
  // Price Guide 的两端互为约束：测某一端的边界时把另一端放到不干扰的值。
  it.each([
    { field: "callOutFee", ok: "0", edge: "1000", over: "1000.01", with: {} },
    { field: "feeFixed", ok: "0", edge: "10", over: "10.01", with: {} },
    { field: "feePercent", ok: "0", edge: "30", over: "30.01", with: {} },
    { field: "minPhotos", ok: "0", edge: "20", over: "21", with: {} },
    { field: "warrantyDays", ok: "0", edge: "365", over: "366", with: {} },
    { field: "priceGuideMin", ok: "0", edge: "1000000", over: "1000000.01", with: { priceGuideMax: "1000000" } },
    { field: "priceGuideMax", ok: "0", edge: "1000000", over: "1000000.01", with: { priceGuideMin: "0" } },
  ] as const)(
    "$field：下限 $ok 与上限 $edge 合法，超上限 $over 落 outOfRange",
    ({ field, ok, edge, over, with: peerOverrides }) => {
      expect(parseCategoryForm(formWith({ [field]: ok, ...peerOverrides })).ok).toBe(true);
      expect(parseCategoryForm(formWith({ [field]: edge, ...peerOverrides })).ok).toBe(true);

      const result = parseCategoryForm(formWith({ [field]: over, ...peerOverrides }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("outOfRange");
      }
    },
  );

  it.each(["-5", "-0.01", "5.123", "+5", "5.", ".5", "1e3", "0x10", " 5", "5 "] as const)(
    "非法数字形式 %s：金额 / 整数字段都落 invalid",
    (value) => {
      for (const field of [
        "callOutFee",
        "feeFixed",
        "feePercent",
        "minPhotos",
        "warrantyDays",
        "priceGuideMin",
        "priceGuideMax",
      ] as const) {
        const result = parseCategoryForm(formWith({ [field]: value }));
        expect(result.ok, `${field} = ${value}`).toBe(false);
        if (!result.ok) {
          expect(result.errors[field], `${field} = ${value}`).toBe("invalid");
        }
      }
    },
  );

  it("整数超过 3 位数（1000 张照片）：格式先挡成 invalid，不进范围判断", () => {
    const result = parseCategoryForm(formWith({ minPhotos: "1000" }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.minPhotos).toBe("invalid");
    }
  });
});

describe("parseCategoryForm：Price Guide 两端组合", () => {
  it("两端都空：params 不带 priceGuide 键（清空区间是合法操作）", () => {
    const result = parseCategoryForm(
      formWith({ priceGuideMin: "", priceGuideMax: "" }),
    );
    expect(result).toEqual({
      ok: true,
      params: expect.not.objectContaining({ priceGuide: expect.anything() }),
    });
    if (result.ok) {
      expect("priceGuide" in result.params).toBe(false);
    }
  });

  it("只填下限：错误落在空的 priceGuideMax（priceGuideIncomplete）", () => {
    const result = parseCategoryForm(
      formWith({ priceGuideMin: "50", priceGuideMax: "" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.priceGuideMax).toBe("priceGuideIncomplete");
      expect(result.errors.priceGuideMin).toBeUndefined();
    }
  });

  it("只填上限：错误落在空的 priceGuideMin（priceGuideIncomplete）", () => {
    const result = parseCategoryForm(
      formWith({ priceGuideMin: "", priceGuideMax: "100" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.priceGuideMin).toBe("priceGuideIncomplete");
      expect(result.errors.priceGuideMax).toBeUndefined();
    }
  });

  it("下限大于上限：错误落在 priceGuideMin（priceGuideOrder）", () => {
    const result = parseCategoryForm(
      formWith({ priceGuideMin: "100", priceGuideMax: "50" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.priceGuideMin).toBe("priceGuideOrder");
    }
  });

  it("下限等于上限：合法（单点区间）", () => {
    const result = parseCategoryForm(
      formWith({ priceGuideMin: "50", priceGuideMax: "50" }),
    );
    expect(result.ok).toBe(true);
  });
});

describe("parseCategoryForm：证据类型白名单", () => {
  it.each(["pickup-delivery", "before-after"] as const)(
    "%s 合法",
    (evidenceType) => {
      const result = parseCategoryForm(formWith({ evidenceType }));
      expect(result.ok).toBe(true);
    },
  );

  it.each(["other", "Pickup-delivery", " pickup-delivery", ""] as const)(
    "%s 落 invalid（应用层先挡，不落到 CHECK 约束的 23514）",
    (evidenceType) => {
      const result = parseCategoryForm(formWith({ evidenceType }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.evidenceType).toBe("invalid");
      }
    },
  );
});

describe("parseCategoryForm：全部合法", () => {
  it("params 精确等值：金额成分、百分比成 bps、Price Guide 两端", () => {
    const result = parseCategoryForm(validForm());

    expect(result).toEqual({
      ok: true,
      params: {
        callOutFee: 9000,
        minPhotos: 3,
        priceGuide: { min: 5000, max: 10000 },
        warrantyDays: 30,
        serviceFeeRate: { bps: 525, fixed: 50 },
        evidenceType: "before-after",
        noShowGraceMinutes: 45,
      },
    });
  });
});

// No-show 宽限分钟数（#2545）：不进 ALL_FIELDS——它是「缺键不报错」的
// 可选字段（新建类别页不提交，见本票 sandcastle:decided 评论），放进
// 矩阵会改变「缺字段」类用例的语义。有键时与其他整数字段同样严格。
describe("parseCategoryForm：noShowGraceMinutes", () => {
  function graceForm(value: string): FormData {
    const form = validForm();
    form.set("noShowGraceMinutes", value);
    return form;
  }

  function expectGraceError(form: FormData, code: "invalid" | "outOfRange"): void {
    const result = parseCategoryForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.noShowGraceMinutes).toBe(code);
      // 只有这个字段出错：其余字段合法，错误不外溢。
      expect(Object.keys(result.errors)).toEqual(["noShowGraceMinutes"]);
    }
  }

  it.each([
    { value: "0", minutes: 0 },
    { value: "30", minutes: 30 },
    { value: "240", minutes: 240 },
  ])("合法值 $value：params.noShowGraceMinutes 为 $minutes", ({ value, minutes }) => {
    const result = parseCategoryForm(graceForm(value));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.params.noShowGraceMinutes).toBe(minutes);
    }
  });

  it("超过上限 241：落 outOfRange", () => {
    expectGraceError(graceForm("241"), "outOfRange");
  });

  it.each(["-5", "-0", "4.5", "45.0", "+45", "1e2", "0x10", " 45", "45 ", "1000"])(
    "负数 / 小数 / 其他非整数形式 %s：落 invalid",
    (value) => {
      expectGraceError(graceForm(value), "invalid");
    },
  );

  it.each(controlChars)("控制字符 $label：落 invalid 并原样回填", ({ value }) => {
    expectGraceError(graceForm(value), "invalid");
    const result = parseCategoryForm(graceForm(value));
    if (!result.ok) {
      expect(result.values.noShowGraceMinutes).toBe(value);
    }
  });

  it.each([
    ...nonAsciiLookalikes,
    ...fullWidthDigits,
    { label: "全角数字 ４５", value: "４５" },
    { label: "阿拉伯-印度数字 ٤٥", value: "٤٥" },
  ])("非 ASCII 近形字符 $label：落 invalid", ({ value }) => {
    expectGraceError(graceForm(value), "invalid");
  });

  it.each(emptyAndLong)("空串 / 空白 / 超长 $label：落 invalid（空串不当缺键）", ({ value }) => {
    expectGraceError(graceForm(value), "invalid");
  });

  // FormData 只装得下字符串与 File：nonStrings 里的标量经浏览器提交时
  // 已被字符串化（"null"、"[object Object]"），数组则表现为同名键重复。
  // 所以按 FormData 能出现的形态逐条映射；「只有一个合法值的数组」
  // 映射成合法值与另一项并存，必须整体判 invalid、不能挑出合法值放行。
  it.each(
    nonStrings.map(({ label, value }) => ({
      label,
      entries: Array.isArray(value)
        ? ["45", ...value.map((item) => String(item))]
        : [typeof value === "symbol" ? new File(["evil"], "evil.txt") : String(value), "45"],
    })),
  )("非字符串 $label（以同名键重复提交）：落 invalid", ({ entries }) => {
    const form = validForm();
    form.delete("noShowGraceMinutes");
    for (const entry of entries) {
      form.append("noShowGraceMinutes", entry);
    }
    expectGraceError(form, "invalid");
  });

  it.each([
    { label: "File 值", entries: [new File(["45"], "45.txt")] },
    { label: "合法值提交两次 [45, 45]", entries: ["45", "45"] },
  ])("$label：落 invalid", ({ entries }) => {
    const form = validForm();
    form.delete("noShowGraceMinutes");
    for (const entry of entries) {
      form.append("noShowGraceMinutes", entry);
    }
    expectGraceError(form, "invalid");
  });

  it("表单完全没有这个键：ok 且 params 不带 noShowGraceMinutes（仓储保留旧值）", () => {
    const form = validForm();
    form.delete("noShowGraceMinutes");

    const result = parseCategoryForm(form);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect("noShowGraceMinutes" in result.params).toBe(false);
    }
  });
});
