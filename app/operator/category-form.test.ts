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
  protocolAndAt,
  slashBackslash,
  type MaliciousCase,
} from "../test/malicious-inputs";

/** 一份全部合法的表单（覆盖八个字段，含 Price Guide 两端）。 */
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
      },
    });
  });
});
