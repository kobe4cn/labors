// parseTierRulesForm（#603）的契约：四档 × 四列的 Tier 规则表单解析。
// 写法照 app/operator/category-form.test.ts：每个数字字段灌共用恶意
// 输入用例集（app/test/malicious-inputs.ts，文件头约定不在别的模块再抄
// 一套），断言 ok:false 且错误落在被灌的字段；checkbox 字段单独测
// （未勾选即 false，重复键 / 非 "on" 值判 invalid）；再加范围边界、
// 档位间单调性与全部合法时的 rules 精确等值。
import { describe, expect, it } from "vitest";

import { DEFAULT_TIER_RULES, TIERS, validateTierRules } from "../core/tier";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
  type MaliciousCase,
} from "../test/malicious-inputs";
import { parseTierRulesForm, type TierFieldKey } from "./tier-form";

/**
 * 一份全部合法的表单：DEFAULT_TIER_RULES 反推。平均分 null 记空串
 * （留空表示不要求），checkbox 只在勾选时提交（HTML 表单的默认行为）。
 */
function validForm(): FormData {
  const form = new FormData();
  for (const rule of DEFAULT_TIER_RULES) {
    form.set(`${rule.tier}.minCompletedJobs`, String(rule.minCompletedJobs));
    form.set(
      `${rule.tier}.minAverageRating`,
      rule.minAverageRating === null ? "" : String(rule.minAverageRating),
    );
    form.set(
      `${rule.tier}.maxConcurrentAssignments`,
      String(rule.maxConcurrentAssignments),
    );
    if (rule.requiresCredential) {
      form.set(`${rule.tier}.requiresCredential`, "on");
    }
  }
  return form;
}

/**
 * 覆写若干字段，其余保持合法：被测字段是唯一的不确定来源。checkbox
 * 字段只认 "on"（设置键），其余覆写值一律表示未勾选（删掉键）。
 */
function formWith(overrides: Partial<Record<TierFieldKey, string>>): FormData {
  const form = validForm();
  for (const [name, value] of Object.entries(overrides)) {
    if (name.endsWith(".requiresCredential")) {
      if (value === "on") {
        form.set(name, "on");
      } else {
        form.delete(name);
      }
    } else {
      form.set(name, value);
    }
  }
  return form;
}

/** 四档 × 三个数字字段（checkbox 走单独的 describe）。 */
const NUMERIC_FIELDS: readonly TierFieldKey[] = TIERS.flatMap((tier) =>
  (
    [
      "minCompletedJobs",
      "minAverageRating",
      "maxConcurrentAssignments",
    ] as const
  ).map((suffix): TierFieldKey => `${tier}.${suffix}`),
);

/**
 * 字段 × 用例矩阵：label 带字段名，it.each 输出可读。平均分字段跳过
 * 「空串」用例——留空就是 null（合法，验收标准 1「平均分留空表示不
 * 要求」），矩阵只灌要求判错的用例。
 */
function numericFieldCases(
  category: readonly MaliciousCase<string>[],
): Array<{ label: string; field: TierFieldKey; value: string }> {
  return NUMERIC_FIELDS.flatMap((field) => {
    const cases = field.endsWith(".minAverageRating")
      ? category.filter(({ value }) => value !== "")
      : category;
    return cases.map(({ label, value }) => ({
      label: `${field} = ${label}`,
      field,
      value,
    }));
  });
}

describe("parseTierRulesForm × 恶意输入用例集", () => {
  it.each(numericFieldCases(controlChars))(
    "控制字符 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseTierRulesForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
        // 回填原样字符串，供 400 页面放回输入框。
        expect(result.values[field]).toBe(value);
      }
    },
  );

  it.each(numericFieldCases(slashBackslash))(
    "反斜杠与斜杠组合 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseTierRulesForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(numericFieldCases(protocolAndAt))(
    "协议与 @ 形式 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseTierRulesForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(numericFieldCases(nonAsciiLookalikes))(
    "非 ASCII 近形字符 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseTierRulesForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(numericFieldCases(fullWidthDigits))(
    "全角数字 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseTierRulesForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(numericFieldCases(invisibleAndBidi))(
    "不可见与双向控制字符 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseTierRulesForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(numericFieldCases(emptyAndLong))(
    "空白 / 超长 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseTierRulesForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );
});

describe("parseTierRulesForm × 非字符串值", () => {
  it.each(NUMERIC_FIELDS)("%s：File 值按 invalid 挡下", (field) => {
    const form = validForm();
    form.set(field, new File(["evil"], "evil.txt", { type: "text/plain" }));

    const result = parseTierRulesForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe("invalid");
      // 非字符串回填空串（不把 File 字符串化）。
      expect(result.values[field]).toBe("");
    }
  });

  it.each(NUMERIC_FIELDS)("%s：同名字段提交两次按 invalid 挡下", (field) => {
    const form = validForm();
    form.append(field, "10");
    form.append(field, "20");

    const result = parseTierRulesForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe("invalid");
      expect(result.values[field]).toBe("");
    }
  });
});

describe("parseTierRulesForm：requiresCredential checkbox", () => {
  it("未勾选（键不存在）按 false 解析", () => {
    const result = parseTierRulesForm(
      formWith({ "certified.requiresCredential": "" }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rules[3]!.requiresCredential).toBe(false);
    }
  });

  it("勾选（恰好一个 \"on\"）按 true 解析", () => {
    // senior 勾选后与 certified（默认勾选）同为 true：Credential 要求
    // 单调不减，勾 skilled 会低于 senior 而被判 notMonotonic。
    const result = parseTierRulesForm(
      formWith({ "senior.requiresCredential": "on" }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rules[2]!.requiresCredential).toBe(true);
    }
  });

  it.each(TIERS)("%s.requiresCredential：重复提交两次 on 判 invalid", (tier) => {
    const form = validForm();
    form.append(`${tier}.requiresCredential`, "on");
    form.append(`${tier}.requiresCredential`, "on");

    const result = parseTierRulesForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[`${tier}.requiresCredential`]).toBe("invalid");
      expect(result.values[`${tier}.requiresCredential`]).toBe("");
    }
  });

  it.each(TIERS)("%s.requiresCredential：非 \"on\" 值判 invalid", (tier) => {
    // 不走 formWith（它对 checkbox 的非 "on" 覆写值表示删键）：这里要的
    // 是真的提交一个 "yes"。
    const form = validForm();
    form.set(`${tier}.requiresCredential`, "yes");

    const result = parseTierRulesForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[`${tier}.requiresCredential`]).toBe("invalid");
      // 单值字符串原样回填（复用 singleString 的语义）。
      expect(result.values[`${tier}.requiresCredential`]).toBe("yes");
    }
  });

  it.each(TIERS)("%s.requiresCredential：File 值判 invalid", (tier) => {
    const form = validForm();
    form.set(
      `${tier}.requiresCredential`,
      new File(["evil"], "evil.txt", { type: "text/plain" }),
    );

    const result = parseTierRulesForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[`${tier}.requiresCredential`]).toBe("invalid");
      expect(result.values[`${tier}.requiresCredential`]).toBe("");
    }
  });
});

describe("parseTierRulesForm：范围边界", () => {
  // 完成单数的上界在 certified（最高档）上测，不会牵动对更高档的单调性
  // 判断；下界 0 是 newcomer 的默认值。
  it("完成单数 2147483647（int32 上限）合法，2147483648 落 outOfRange", () => {
    expect(
      parseTierRulesForm(formWith({ "certified.minCompletedJobs": "2147483647" })).ok,
    ).toBe(true);

    const result = parseTierRulesForm(
      formWith({ "certified.minCompletedJobs": "2147483648" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["certified.minCompletedJobs"]).toBe("outOfRange");
    }
  });

  it("并发上限 0 落 outOfRange（下限 1），1 与 int32 上限合法", () => {
    expect(
      parseTierRulesForm(
        formWith({ "certified.maxConcurrentAssignments": "1" }),
      ).ok,
    ).toBe(true);
    expect(
      parseTierRulesForm(
        formWith({ "certified.maxConcurrentAssignments": "2147483647" }),
      ).ok,
    ).toBe(true);

    const zero = parseTierRulesForm(
      formWith({ "certified.maxConcurrentAssignments": "0" }),
    );
    expect(zero.ok).toBe(false);
    if (!zero.ok) {
      expect(zero.errors["certified.maxConcurrentAssignments"]).toBe("outOfRange");
    }

    const over = parseTierRulesForm(
      formWith({ "certified.maxConcurrentAssignments": "2147483648" }),
    );
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.errors["certified.maxConcurrentAssignments"]).toBe("outOfRange");
    }
  });

  it.each([
    "-5", "-0.5", "+5", "5.", ".5", "1e3", "0x10", " 5", "5 ", "1.5", "五",
  ] as const)("非法数字形式 %s：整数字段（完成单数、并发上限）落 invalid", (value) => {
    for (const field of [
      "newcomer.minCompletedJobs",
      "certified.maxConcurrentAssignments",
    ] as const) {
      const result = parseTierRulesForm(formWith({ [field]: value }));
      expect(result.ok, `${field} = ${value}`).toBe(false);
      if (!result.ok) {
        expect(result.errors[field], `${field} = ${value}`).toBe("invalid");
      }
    }
  });

  it.each(["-1", "+4", "4.", ".5", "1e3", " 4", "4 ", "4.55", "十"] as const)(
    "非法数字形式 %s：平均分落 invalid",
    (value) => {
      const result = parseTierRulesForm(
        formWith({ "certified.minAverageRating": value }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors["certified.minAverageRating"]).toBe("invalid");
      }
    },
  );

  it("平均分 1 与 5（边界）合法，0 / 5.1 / 0.5 落 outOfRange", () => {
    // 下界 1 落在 skilled 上测：newcomer 的平均分必须留空（锁定），
    // senior / certified 填 1 又会低于高一档的门槛。
    expect(
      parseTierRulesForm(formWith({ "skilled.minAverageRating": "1" })).ok,
    ).toBe(true);
    expect(
      parseTierRulesForm(formWith({ "certified.minAverageRating": "5" })).ok,
    ).toBe(true);

    for (const value of ["0", "5.1", "0.5"]) {
      const result = parseTierRulesForm(
        formWith({ "skilled.minAverageRating": value }),
      );
      expect(result.ok, value).toBe(false);
      if (!result.ok) {
        // 范围错落在被灌的字段（skilled），不牵动别的字段。
        expect(result.errors["skilled.minAverageRating"], value).toBe("outOfRange");
        expect(result.errors["senior.minAverageRating"], value).toBeUndefined();
      }
    }
  });
});

describe("parseTierRulesForm：档位间单调性", () => {
  it("高一档完成单数低于低一档：notMonotonic 落在高一档字段", () => {
    const result = parseTierRulesForm(
      formWith({ "skilled.minCompletedJobs": "60" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["senior.minCompletedJobs"]).toBe("notMonotonic");
      expect(result.errors["skilled.minCompletedJobs"]).toBeUndefined();
    }
  });

  it("相邻两档完成单数相等：合法（certified 与 senior 默认同为 50）", () => {
    expect(
      parseTierRulesForm(formWith({ "senior.minCompletedJobs": "10" })).ok,
    ).toBe(true);
  });

  it("高一档平均分低于低一档：notMonotonic 落在高一档字段", () => {
    const result = parseTierRulesForm(
      formWith({ "senior.minAverageRating": "4.8" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["certified.minAverageRating"]).toBe("notMonotonic");
      expect(result.errors["senior.minAverageRating"]).toBeUndefined();
    }
  });

  it("低一档设了平均分、高一档留空：notMonotonic 落在高一档字段", () => {
    const result = parseTierRulesForm(
      formWith({ "certified.minAverageRating": "" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["certified.minAverageRating"]).toBe("notMonotonic");
    }
  });

  it("低一档不设平均分、高一档设了：合法", () => {
    // newcomer 的平均分必须留空（锁定），「设了门槛的最低一档」用 skilled。
    expect(
      parseTierRulesForm(formWith({ "skilled.minAverageRating": "3.5" })).ok,
    ).toBe(true);
  });

  it("四档平均分全部留空：合法（都不看平均分）", () => {
    const result = parseTierRulesForm(
      formWith({
        "skilled.minAverageRating": "",
        "senior.minAverageRating": "",
        "certified.minAverageRating": "",
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      for (const rule of result.rules) {
        expect(rule.minAverageRating).toBeNull();
      }
    }
  });

  it("相邻两档平均分相等：合法", () => {
    expect(
      parseTierRulesForm(
        formWith({
          "skilled.minAverageRating": "4.5",
          "certified.minAverageRating": "4.5",
        }),
      ).ok,
    ).toBe(true);
  });

  it("高一档取消 Credential 要求而低一档要求：notMonotonic 落在高一档字段", () => {
    // 默认只有 certified 勾选；把 skilled 勾上后 senior（未勾）低于它。
    const result = parseTierRulesForm(
      formWith({ "skilled.requiresCredential": "on" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["senior.requiresCredential"]).toBe("notMonotonic");
      expect(result.errors["skilled.requiresCredential"]).toBeUndefined();
    }
  });

  it("低一档字段本身非法时不判单调：错误只落在非法字段", () => {
    // skilled 非法时 (skilled, senior) 这一对跳过，senior 的 1 不再触发
    // notMonotonic；(senior, certified) 两档各自合法且 1 ≤ 50。
    const result = parseTierRulesForm(
      formWith({ "skilled.minCompletedJobs": "abc", "senior.minCompletedJobs": "1" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["skilled.minCompletedJobs"]).toBe("invalid");
      expect(result.errors["senior.minCompletedJobs"]).toBeUndefined();
    }
  });

  it("并发上限不参与单调性：高一档低于低一档仍合法", () => {
    expect(
      parseTierRulesForm(
        formWith({ "certified.maxConcurrentAssignments": "1" }),
      ).ok,
    ).toBe(true);
  });
});

describe("parseTierRulesForm：newcomer 锁定", () => {
  // newcomer 是兜底档（一档都不满足时按它），门槛必须全空：字段级错误
  // 落专用码 newcomerLocked（#1159）——值本身在全局范围内合法，只是
  // 不允许出现在这一档；且锁定字段的根因就是它，不再连带报 skilled 的
  // 单调性错误。
  it("newcomer 完成单数非 0：newcomerLocked 落在 newcomer 字段", () => {
    const result = parseTierRulesForm(
      formWith({ "newcomer.minCompletedJobs": "5" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["newcomer.minCompletedJobs"]).toBe("newcomerLocked");
      // 5 ≤ skilled 的 10，本来也不牵动单调性。
      expect(result.errors["skilled.minCompletedJobs"]).toBeUndefined();
    }
  });

  it("newcomer 完成单数高于 skilled：只报锁定错，skilled 不连带 notMonotonic", () => {
    const result = parseTierRulesForm(
      formWith({ "newcomer.minCompletedJobs": "20" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["newcomer.minCompletedJobs"]).toBe("newcomerLocked");
      expect(result.errors["skilled.minCompletedJobs"]).toBeUndefined();
    }
  });

  it("newcomer 平均分不留空：newcomerLocked 落在 newcomer 字段（值本身合法）", () => {
    const result = parseTierRulesForm(
      formWith({ "newcomer.minAverageRating": "3.5" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["newcomer.minAverageRating"]).toBe("newcomerLocked");
      expect(result.errors["skilled.minAverageRating"]).toBeUndefined();
    }
  });

  it("newcomer 平均分高于 skilled：只报锁定错，skilled 不连带 notMonotonic", () => {
    const result = parseTierRulesForm(
      formWith({ "newcomer.minAverageRating": "4.8" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["newcomer.minAverageRating"]).toBe("newcomerLocked");
      expect(result.errors["skilled.minAverageRating"]).toBeUndefined();
    }
  });

  it("newcomer 勾选 requiresCredential：newcomerLocked 落在 checkbox 字段", () => {
    const result = parseTierRulesForm(
      formWith({ "newcomer.requiresCredential": "on" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["newcomer.requiresCredential"]).toBe("newcomerLocked");
      // 根因是同一个勾选，skilled 不再连带报 notMonotonic（#1159）。
      expect(result.errors["skilled.requiresCredential"]).toBeUndefined();
    }
  });

  it("newcomer 锁定不影响其他档位真正的单调性错误", () => {
    // newcomer 完成单数 5 报锁定错的同时，skilled 勾 Credential 而
    // senior 不勾：这一对与 newcomer 无关，照常报 notMonotonic。
    const result = parseTierRulesForm(
      formWith({
        "newcomer.minCompletedJobs": "5",
        "skilled.requiresCredential": "on",
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["newcomer.minCompletedJobs"]).toBe("newcomerLocked");
      expect(result.errors["senior.requiresCredential"]).toBe("notMonotonic");
      expect(result.errors["skilled.requiresCredential"]).toBeUndefined();
    }
  });
});

describe("parseTierRulesForm：全部合法", () => {
  it("DEFAULT_TIER_RULES 反推的表单解析出等值的 rules，且能再过 validateTierRules", () => {
    const result = parseTierRulesForm(validForm());

    expect(result).toEqual({
      ok: true,
      rules: DEFAULT_TIER_RULES.map((rule) => ({ ...rule })),
    });
    if (result.ok) {
      // 验收标准 1：结果能直接交给 saveTierRules（先过 validateTierRules）。
      expect(validateTierRules(result.rules)).toEqual(result.rules);
    }
  });
});
