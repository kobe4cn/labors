// parseCategoryForm（#180）的契约：对每个字段灌共用恶意输入用例集
// （app/test/malicious-inputs.ts，文件头约定不在别的模块再抄一套），断言
// ok:false 且错误落在被灌的那个字段；再加范围边界、Price Guide 两端
// 组合、证据类型白名单与全部合法时的 params 精确等值。写法照
// app/test/malicious-inputs.test.ts（每类别一个 it.each）。
import { describe, expect, it } from "vitest";

import {
  hasAnyFeeField,
  parseCategoryForm,
  type CategoryField,
} from "./category-form";
import type { ServiceFeeRate } from "../core/ports";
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

// 费率区块的权限处理（#2935，ADR 0033 第 7 条）：finance 按 feeMode 单选
// 解析；ignore（非财务）整体忽略。缺省（新建页）没有 feeMode、费率必填
// ——上面的既有用例就是缺省行为的覆盖，这里只测两种 handling。
describe("parseCategoryForm：fee=finance（财务费率单选）", () => {
  const EXISTING_FEE = { bps: 500, fixed: 30 };

  /** 财务表单：在合法参数上加 feeMode（缺省 custom），可覆写费率字段。 */
  function financeForm(
    overrides: Record<string, string> = { feeMode: "custom" },
  ): FormData {
    const form = validForm();
    for (const [name, value] of Object.entries(overrides)) {
      form.set(name, value);
    }
    return form;
  }

  function parseFinance(form: FormData) {
    return parseCategoryForm(form, {
      handling: "finance",
      existingFee: EXISTING_FEE,
    });
  }

  it("feeMode=custom + 合法费率：params.serviceFeeRate 为新费率，不带 feeFollowsGlobal", () => {
    const result = parseFinance(
      financeForm({ feeMode: "custom", feePercent: "6", feeFixed: "0" }),
    );

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({
        serviceFeeRate: { bps: 600, fixed: 0 },
      }),
    });
    if (result.ok) {
      expect("feeFollowsGlobal" in result).toBe(false);
    }
  });

  it("feeMode=global：不读也不校验费率输入框，费率保留 existingFee，feeFollowsGlobal: true", () => {
    // 费率字段塞恶意值（旧表单残留 / 手搓请求）：选了跟随全局就不看它们。
    const result = parseFinance(
      financeForm({ feeMode: "global", feePercent: "abc", feeFixed: "-1" }),
    );

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      feeFollowsGlobal: true,
    });
  });

  it("feeMode=global 且费率字段整个缺失：同样放行（输入框只在单独设置时显示）", () => {
    const form = financeForm({ feeMode: "global" });
    form.delete("feePercent");
    form.delete("feeFixed");

    const result = parseFinance(form);

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      feeFollowsGlobal: true,
    });
  });

  // #3426「不收」：decided 口径——存储沿用 feeFollowsGlobal=false +
  // serviceFeeRate {bps:0, fixed:0}，不加迁移；输入框塞脏值也不校验。
  it("feeMode=off：不读也不校验费率输入框，费率写 0/0、不带 feeFollowsGlobal", () => {
    const result = parseFinance(
      financeForm({ feeMode: "off", feePercent: "abc", feeFixed: "-1" }),
    );

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: { bps: 0, fixed: 0 } }),
    });
    if (result.ok) {
      expect("feeFollowsGlobal" in result).toBe(false);
    }
  });

  it("feeMode=off 且费率字段整个缺失：同样放行（off 不渲染输入框）", () => {
    const form = financeForm({ feeMode: "off" });
    form.delete("feePercent");
    form.delete("feeFixed");

    const result = parseFinance(form);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.params.serviceFeeRate).toEqual({ bps: 0, fixed: 0 });
      expect("feeFollowsGlobal" in result).toBe(false);
    }
  });

  it("feeMode=custom 但费率字段缺失：ok:false，错误落在两个字段（不是 errors 为空的失败）", () => {
    const form = financeForm({ feeMode: "custom" });
    form.delete("feePercent");
    form.delete("feeFixed");

    const result = parseFinance(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.feePercent).toBe("invalid");
      expect(result.errors.feeFixed).toBe("invalid");
    }
  });

  it.each([
    { field: "feePercent", value: "30.01", code: "outOfRange" },
    { field: "feeFixed", value: "10.01", code: "outOfRange" },
    { field: "feePercent", value: "abc", code: "invalid" },
    { field: "feeFixed", value: "-0.5", code: "invalid" },
  ] as const)(
    "feeMode=custom + $field=$value：ok:false，$code 落在对应字段、不外溢",
    ({ field, value, code }) => {
      const result = parseFinance(financeForm({ feeMode: "custom", [field]: value }));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe(code);
        expect(result.errors.feeMode).toBeUndefined();
      }
    }
  );

  it.each([
    { label: "缺失", set: false, value: "" },
    { label: "大小写不同 Global", set: true, value: "Global" },
    { label: "大小写不同 CUSTOM", set: true, value: "CUSTOM" },
    { label: "大小写不同 OFF", set: true, value: "OFF" },
    { label: "带空格 off（前导）", set: true, value: " off" },
    { label: "带空格 off（尾随）", set: true, value: "off " },
    { label: "空串", set: true, value: "" },
    { label: "带尾随空白 global ", set: true, value: "global " },
    { label: "其他值 both", set: true, value: "both" },
  ])("feeMode $label：ok:false，invalid 落在 feeMode（财务表单必须带合法单选）", ({ set, value }) => {
    const form = financeForm(set ? { feeMode: value } : {});

    const result = parseFinance(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.feeMode).toBe("invalid");
      // 其余字段合法，错误不外溢。
      expect(Object.keys(result.errors)).toEqual(["feeMode"]);
    }
  });

  it.each(controlChars)("feeMode 控制字符 $label：落 invalid", ({ value }) => {
    const result = parseFinance(financeForm({ feeMode: value }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.feeMode).toBe("invalid");
    }
  });

  it.each([
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
  ])("feeMode $label：落 invalid", ({ value }) => {
    const result = parseFinance(financeForm({ feeMode: value }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.feeMode).toBe("invalid");
    }
  });

  // FormData 只装得下字符串与 File：nonStrings 按能出现的形态映射
  // （见 noShowGraceMinutes 一节的注释）。
  it.each(
    nonStrings.map(({ label, value }) => ({
      label,
      entries: Array.isArray(value)
        ? ["custom", ...value.map((item) => String(item))]
        : [typeof value === "symbol" ? new File(["evil"], "evil.txt") : String(value)],
    })),
  )("feeMode 非字符串 $label：落 invalid", ({ entries }) => {
    const form = financeForm({});
    form.delete("feeMode");
    for (const entry of entries) {
      form.append("feeMode", entry);
    }

    const result = parseFinance(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.feeMode).toBe("invalid");
    }
  });
});

describe("parseCategoryForm：fee=ignore（非财务，服务端忽略费率区块）", () => {
  const EXISTING_FEE = { bps: 600, fixed: 0 };

  function parseIgnore(form: FormData, existingFollowsGlobal?: boolean) {
    return parseCategoryForm(form, {
      handling: "ignore",
      existingFee: EXISTING_FEE,
      ...(existingFollowsGlobal === undefined ? {} : { existingFollowsGlobal }),
    });
  }

  it("费率与 feeMode 塞脏值：整体忽略，费率与跟随标记按 existing 写回，其余字段照常解析", () => {
    const form = validForm();
    form.set("feeMode", "custom");
    form.set("feePercent", "999999");
    form.set("feeFixed", "not-a-number");

    const result = parseIgnore(form, true);

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      feeFollowsGlobal: true,
    });
    if (result.ok) {
      expect(result.params.callOutFee).toBe(9000);
    }
  });

  it("费率字段整个缺失：ok（非财务页面不提交这些键，旧表单也不 400）", () => {
    const form = validForm();
    form.delete("feePercent");
    form.delete("feeFixed");

    const result = parseIgnore(form);

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
    });
    if (result.ok) {
      // 库里是单独设置的 Category：保存后仍是单独设置（不带键）。
      expect("feeFollowsGlobal" in result).toBe(false);
    }
  });

  it("existingFollowsGlobal 缺省 / false：结果不带 feeFollowsGlobal（保存后不误改成跟随全局）", () => {
    const result = parseIgnore(validForm(), false);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect("feeFollowsGlobal" in result).toBe(false);
    }
  });

  // 支付手续费（#3045）：非财务不读支付手续费区块，按 existing 原样写回
  // ——saveCategory 整对象覆盖，漏带会把已有设置重置成跟随全局。
  it("支付手续费按 existingPaymentFeeMode / existingPaymentFeeRate 原样写回（custom）", () => {
    const form = validForm();
    form.set("paymentFeeMode", "custom");
    form.set("paymentFeePercent", "999999");
    form.set("paymentFeeFixed", "not-a-number");

    const result = parseCategoryForm(form, {
      handling: "ignore",
      existingFee: EXISTING_FEE,
      existingPaymentFeeMode: "custom",
      existingPaymentFeeRate: { bps: 300, fixed: 50 },
    });

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 300, fixed: 50 },
    });
  });

  it("支付手续费按 existingPaymentFeeMode 原样写回（off），不带费率键", () => {
    const result = parseCategoryForm(validForm(), {
      handling: "ignore",
      existingFee: EXISTING_FEE,
      existingPaymentFeeMode: "off",
    });

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      paymentFeeMode: "off",
    });
    if (result.ok) {
      expect("paymentFeeRate" in result).toBe(false);
    }
  });

  it("existing 不带支付手续费键：结果也不带（跟随全局，保存后不误改成 custom / off）", () => {
    const form = validForm();
    form.set("paymentFeeMode", "off");

    const result = parseCategoryForm(form, {
      handling: "ignore",
      existingFee: EXISTING_FEE,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect("paymentFeeMode" in result).toBe(false);
      expect("paymentFeeRate" in result).toBe(false);
    }
  });
});

/**
 * 支付手续费单选的解析（#3045，照 feeMode 的财务分支）：global 结果不带
 * 键、custom 读两个输入框（必填 + 上限共用 MAX_FEE_RATE_BPS /
 * MAX_FEE_RATE_FIXED_CENTS）、off 只带模式键；单选键整个缺失不算
 * invalid——编辑页旧表单按 existing 写回，不提交这个键的新建页（#2937）
 * 靠它落回跟随全局；键在而值脏照 feeMode 记 invalid。
 */
describe("parseCategoryForm：fee=finance × 支付手续费单选（#3045）", () => {
  const EXISTING_FEE = { bps: 500, fixed: 30 };
  const EXISTING_PAYMENT_FEE = { bps: 300, fixed: 50 };

  function parseFinancePayment(
    form: FormData,
    existing?: { mode?: "custom" | "off"; rate?: ServiceFeeRate },
  ) {
    return parseCategoryForm(form, {
      handling: "finance",
      existingFee: EXISTING_FEE,
      ...(existing?.mode === undefined ? {} : { existingPaymentFeeMode: existing.mode }),
      ...(existing?.rate === undefined ? {} : { existingPaymentFeeRate: existing.rate }),
    });
  }

  function paymentForm(overrides: Record<string, string>): FormData {
    const form = validForm();
    form.set("feeMode", "global");
    for (const [name, value] of Object.entries(overrides)) {
      form.set(name, value);
    }
    return form;
  }

  it("paymentFeeMode=custom + 合法输入：结果带 paymentFeeMode custom + paymentFeeRate，平台服务费不受影响", () => {
    const result = parseFinancePayment(
      paymentForm({
        paymentFeeMode: "custom",
        paymentFeePercent: "3",
        paymentFeeFixed: "0.50",
      }),
    );

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      feeFollowsGlobal: true,
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 300, fixed: 50 },
    });
  });

  it("paymentFeeMode=global：不读也不校验两个输入框，结果不带 payment 键（跟随全局）", () => {
    const result = parseFinancePayment(
      paymentForm({
        paymentFeeMode: "global",
        paymentFeePercent: "abc",
        paymentFeeFixed: "-1",
      }),
    );

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      feeFollowsGlobal: true,
    });
    if (result.ok) {
      expect("paymentFeeMode" in result).toBe(false);
      expect("paymentFeeRate" in result).toBe(false);
    }
  });

  it("paymentFeeMode=off：只带模式键，输入框塞脏值也不校验、不带费率", () => {
    const result = parseFinancePayment(
      paymentForm({
        paymentFeeMode: "off",
        paymentFeePercent: "abc",
        paymentFeeFixed: "-1",
      }),
    );

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      feeFollowsGlobal: true,
      paymentFeeMode: "off",
    });
    if (result.ok) {
      expect("paymentFeeRate" in result).toBe(false);
    }
  });

  it("paymentFeeMode 键缺失：按 existingPaymentFeeMode=custom + existingPaymentFeeRate 写回（旧表单不重置）", () => {
    const result = parseFinancePayment(validFormWithFeeGlobal(), {
      mode: "custom",
      rate: EXISTING_PAYMENT_FEE,
    });

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      feeFollowsGlobal: true,
      paymentFeeMode: "custom",
      paymentFeeRate: EXISTING_PAYMENT_FEE,
    });
  });

  it("paymentFeeMode 键缺失且无 existing：结果不带键（新建页落回跟随全局，不 400）", () => {
    const result = parseFinancePayment(validFormWithFeeGlobal());

    expect(result).toEqual({
      ok: true,
      params: expect.objectContaining({ serviceFeeRate: EXISTING_FEE }),
      feeFollowsGlobal: true,
    });
    if (result.ok) {
      expect("paymentFeeMode" in result).toBe(false);
    }
  });

  it("paymentFeeMode=custom 但两个输入框缺失：ok:false，invalid 落在两个字段", () => {
    const form = paymentForm({ paymentFeeMode: "custom" });
    form.delete("paymentFeePercent");
    form.delete("paymentFeeFixed");

    const result = parseFinancePayment(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.paymentFeePercent).toBe("invalid");
      expect(result.errors.paymentFeeFixed).toBe("invalid");
      expect(result.errors.feeMode).toBeUndefined();
    }
  });

  it.each([
    { field: "paymentFeePercent", value: "30.01", code: "outOfRange" },
    { field: "paymentFeeFixed", value: "10.01", code: "outOfRange" },
    { field: "paymentFeePercent", value: "abc", code: "invalid" },
    { field: "paymentFeeFixed", value: "-0.5", code: "invalid" },
  ] as const)(
    "paymentFeeMode=custom + $field=$value：ok:false，$code 落在对应字段、不外溢",
    ({ field, value, code }) => {
      const result = parseFinancePayment(
        paymentForm({ paymentFeeMode: "custom", [field]: value }),
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe(code);
        expect(result.errors.paymentFeeMode).toBeUndefined();
        expect(result.errors.feeMode).toBeUndefined();
      }
    },
  );

  it.each([
    { label: "大小写不同 Custom", value: "Custom" },
    { label: "空串", value: "" },
    { label: "带尾随空白 off ", value: "off " },
    { label: "其他值 both", value: "both" },
  ])("paymentFeeMode $label：ok:false，invalid 落在 paymentFeeMode（键在必须合法）", ({ value }) => {
    const result = parseFinancePayment(paymentForm({ paymentFeeMode: value }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.paymentFeeMode).toBe("invalid");
      // 其余字段合法，错误不外溢。
      expect(Object.keys(result.errors)).toEqual(["paymentFeeMode"]);
    }
  });

  it.each(controlChars)("paymentFeeMode 控制字符 $label：落 invalid", ({ value }) => {
    const result = parseFinancePayment(paymentForm({ paymentFeeMode: value }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.paymentFeeMode).toBe("invalid");
    }
  });

  it.each([
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
  ])("paymentFeeMode $label：落 invalid", ({ value }) => {
    const result = parseFinancePayment(paymentForm({ paymentFeeMode: value }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.paymentFeeMode).toBe("invalid");
    }
  });

  // FormData 只装得下字符串与 File：nonStrings 按能出现的形态映射
  // （feeMode 一节的同款）。
  it.each(
    nonStrings.map(({ label, value }) => ({
      label,
      entries: Array.isArray(value)
        ? ["custom", ...value.map((item) => String(item))]
        : [typeof value === "symbol" ? new File(["evil"], "evil.txt") : String(value)],
    })),
  )("paymentFeeMode 非字符串 $label：落 invalid", ({ entries }) => {
    const form = paymentForm({ paymentFeeMode: "custom" });
    form.delete("paymentFeeMode");
    for (const entry of entries) {
      form.append("paymentFeeMode", entry);
    }

    const result = parseFinancePayment(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.paymentFeeMode).toBe("invalid");
    }
  });

  /** 在合法参数上带 feeMode=global（编辑页两组单选总是一起提交）。 */
  function validFormWithFeeGlobal(): FormData {
    return paymentForm({});
  }
});

/** hasAnyFeeField（#3045）：非财务提交带任何费率键一律 403 的判定。 */
describe("hasAnyFeeField", () => {
  it.each([
    "feeMode",
    "feePercent",
    "feeFixed",
    "paymentFeeMode",
    "paymentFeePercent",
    "paymentFeeFixed",
  ])("带 %s：true（键存在即算）", (name) => {
    const form = new FormData();
    form.set(name, "");

    expect(hasAnyFeeField(form)).toBe(true);
  });

  it("六个键都没有：false（普通编辑表单不受影响）", () => {
    const form = new FormData();
    form.set("callOutFee", "90");
    form.set("minPhotos", "3");

    expect(hasAnyFeeField(form)).toBe(false);
  });

  it("只有 intent 键：false（停用 / 启用表单不受影响）", () => {
    const form = new FormData();
    form.set("intent", "deactivate");

    expect(hasAnyFeeField(form)).toBe(false);
  });
});
