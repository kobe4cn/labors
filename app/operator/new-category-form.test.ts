// parseNewCategoryForm（#364）的契约：id 与名称按共用恶意输入用例集
// （app/test/malicious-inputs.ts，文件头约定不在别的模块再抄一套）逐类
// 挡下；八个参数字段的校验复用 parseCategoryForm（app/operator/
// category-form.test.ts 已覆盖），这里只测错误合并与 id / 名称规则。
import { describe, expect, it } from "vitest";

import { parseNewCategoryForm } from "./new-category-form";
import {
  controlChars,
  emptyAndLong,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

/** 一份全部合法的新增表单：id、两种名称、八个参数字段（值同 #180 用例）。 */
function validForm(): FormData {
  const form = new FormData();
  form.set("id", "test-hvac");
  form.set("name.en", "Garden care");
  form.set("name.zh-CN", "园艺");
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
function formWith(overrides: Record<string, string>): FormData {
  const form = validForm();
  for (const [name, value] of Object.entries(overrides)) {
    form.set(name, value);
  }
  return form;
}

describe("parseNewCategoryForm × id 恶意输入", () => {
  it.each(controlChars)("控制字符 id（$label）：ok:false 且错误落在 id", ({ value }) => {
    const result = parseNewCategoryForm(formWith({ id: value }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("invalid");
      // 原样回填，不 trim（供 400 页面放回输入框）。
      expect(result.values.id).toBe(value);
    }
  });

  it.each(slashBackslash)("反斜杠与斜杠组合 id（$label）：invalid", ({ value }) => {
    const result = parseNewCategoryForm(formWith({ id: value }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("invalid");
    }
  });

  it.each(protocolAndAt)("协议与 @ 形式 id（$label）：invalid", ({ value }) => {
    const result = parseNewCategoryForm(formWith({ id: value }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("invalid");
    }
  });

  it.each(nonAsciiLookalikes)("非 ASCII 近形字符 id（$label）：invalid", ({ value }) => {
    const result = parseNewCategoryForm(formWith({ id: value }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("invalid");
    }
  });

  it.each(emptyAndLong)("空串 / 空白 / 超长 id（$label）：invalid", ({ value }) => {
    const result = parseNewCategoryForm(formWith({ id: value }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // 空串不满足 {1,64}；空白不 trim（原值过白名单）；10k 超上限。
      expect(result.errors.id).toBe("invalid");
    }
  });
});

describe("parseNewCategoryForm × id 非字符串值", () => {
  it("File 值的 id：invalid，values.id 回填空串", () => {
    const form = validForm();
    form.set("id", new File(["evil"], "evil.txt", { type: "text/plain" }));

    const result = parseNewCategoryForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("invalid");
      expect(result.values.id).toBe("");
    }
  });

  it("同名字段 id 提交两次：invalid，不偏袒任何一个值", () => {
    const form = validForm();
    form.append("id", "test-hvac");
    form.append("id", "test-hvac-2");

    const result = parseNewCategoryForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("invalid");
      expect(typeof result.values.id).toBe("string");
    }
  });
});

describe("parseNewCategoryForm：id 规则", () => {
  it.each(["Plumbing", "Garden Care", "NEW"] as const)(
    "大写字母 id（%s）：invalid（CATEGORY_ID 只收小写）",
    (id) => {
      const result = parseNewCategoryForm(formWith({ id }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.id).toBe("invalid");
      }
    },
  );

  it("保留字 new：reserved（静态段 new 挡住 id 为 new 的编辑页）", () => {
    const result = parseNewCategoryForm(formWith({ id: "new" }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("reserved");
    }
  });

  it("65 字符：invalid（上限 64，#363 导出的 CATEGORY_ID 同一条规则）", () => {
    const result = parseNewCategoryForm(formWith({ id: "a".repeat(65) }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("invalid");
    }
  });

  it("64 字符：合法（上限内）", () => {
    const result = parseNewCategoryForm(formWith({ id: "a".repeat(64) }));
    expect(result.ok).toBe(true);
  });

  it("合法 id 附近带空白（\" new\"）：不 trim，按原值判 invalid", () => {
    const result = parseNewCategoryForm(formWith({ id: " new" }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("invalid");
    }
  });
});

describe("parseNewCategoryForm × 名称恶意输入", () => {
  // 名称是展示型字段：C1 与双向控制在渲染时不可见或改变方向，零宽字符
  // 不可见但参与匹配——都得拒（invisibleAndBidi 注释：名称一类展示型
  // 字段必须拒）。单独代理那两条除外：Node 的 FormData 在 set 时就按
  // WHATWG 规范清洗成 U+FFFD，lone surrogate 走不进校验函数。
  it.each(
    invisibleAndBidi.filter(({ label }) => !label.includes("代理")),
  )("不可见 / 双向字符名称（$label）：nameInvalid", ({ value }) => {
    const result = parseNewCategoryForm(formWith({ "name.en": value }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["name.en"]).toBe("nameInvalid");
    }
  });

  // #1767：Category 名称还要挡不可见格式字符与 tag 字符（#1513 定
  // 名称一类展示字段要挡 tag 字符，invisibleFormatting 注释）——
  // 名称里没有正当用途；与上面 invisibleAndBidi 用例一样不含代理。
  it.each(invisibleFormatting)(
    "不可见格式 / tag 字符名称（$label）：nameInvalid",
    ({ value }) => {
      const result = parseNewCategoryForm(formWith({ "name.en": value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors["name.en"]).toBe("nameInvalid");
      }
    },
  );

  it.each(
    invisibleAndBidi.filter(({ label }) => label.includes("代理")),
  )("单独代理字符名称（$label）：FormData 先清洗成 U+FFFD，不再含代理", ({ value }) => {
    // 挡在 FormData 的 well-formed 化，不在本模块的校验：断言清洗结果
    // （不另设测不到的正则），清洗后的 U+FFFD 是可见的普通字符。
    const form = formWith({ "name.en": value });
    expect(form.get("name.en")).not.toMatch(/[\ud800-\udfff]/);
    const result = parseNewCategoryForm(form);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.names.en).not.toMatch(/[\ud800-\udfff]/);
    }
  });
});

describe("parseNewCategoryForm：名称规则", () => {
  // controlChars 里 TAB / LF / CR / VT / FF 单独出现 trim 后为空 → 该语言
  // 视为没填（不会带控制字符入库）；其余（NUL、DEL、夹在中间的控制字符）
  // 该语言报 nameInvalid、绝不进 names。
  it.each(controlChars)("控制字符名称（$label）：含控制字符的语言不进 names", ({ value }) => {
    const result = parseNewCategoryForm(formWith({ "name.en": value }));
    if (value.trim() === "") {
      // 纯空白当没填：另一语言还填着，合法，names 只含另一语言。
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.names).toEqual({ "zh-CN": "园艺" });
      }
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors["name.en"]).toBe("nameInvalid");
        expect(result.values["name.en"]).toBe(value);
      }
    }
  });

  it.each(emptyAndLong)("空串 / 空白 / 超长名称（$label）：空当没填，超长 nameTooLong", ({ value }) => {
    const result = parseNewCategoryForm(formWith({ "name.en": value }));
    if (value.trim() === "") {
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.names).toEqual({ "zh-CN": "园艺" });
      }
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors["name.en"]).toBe("nameTooLong");
      }
    }
  });

  it("81 字符：nameTooLong（trim 后按长度算）；80 字符合法", () => {
    const over = parseNewCategoryForm(formWith({ "name.en": "a".repeat(81) }));
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.errors["name.en"]).toBe("nameTooLong");
    }
    const ok = parseNewCategoryForm(formWith({ "name.en": "a".repeat(80) }));
    expect(ok.ok).toBe(true);
  });

  it("两种语言都为空或只有空白：nameRequired 落在 name.en", () => {
    const result = parseNewCategoryForm(
      formWith({ "name.en": "", "name.zh-CN": " \t " }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["name.en"]).toBe("nameRequired");
      expect(result.errors["name.zh-CN"]).toBeUndefined();
    }
  });

  it("两种名称字段都没提交：nameRequired", () => {
    const form = validForm();
    form.delete("name.en");
    form.delete("name.zh-CN");
    const result = parseNewCategoryForm(form);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["name.en"]).toBe("nameRequired");
    }
  });

  it("只填一种语言：合法，names 只含填了的语言", () => {
    const result = parseNewCategoryForm(formWith({ "name.en": "" }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.names).toEqual({ "zh-CN": "园艺" });
    }
  });

  it("名称 trim 后入库：首尾空白不进 names", () => {
    const result = parseNewCategoryForm(
      formWith({ "name.en": "  Garden care  ", "name.zh-CN": "　园艺　" }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.names).toEqual({ en: "Garden care", "zh-CN": "园艺" });
    }
  });

  it("中文等非 ASCII 名称合法（不是近形混淆，是自由文本）", () => {
    const result = parseNewCategoryForm(
      formWith({ "name.en": "HVAC / 暖通／空调" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      expect(result.errors["name.en"]).toBeUndefined();
    }
  });
});

describe("parseNewCategoryForm × 名称非字符串值", () => {
  it.each(["name.en", "name.zh-CN"] as const)(
    "%s：File 值按 nameInvalid 挡下，values 回填空串",
    (field) => {
      const form = validForm();
      form.set(field, new File(["evil"], "evil.txt", { type: "text/plain" }));

      const result = parseNewCategoryForm(form);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("nameInvalid");
        expect(result.values[field]).toBe("");
      }
    },
  );

  it.each(["name.en", "name.zh-CN"] as const)(
    "%s：同名字段提交两次按 nameInvalid 挡下",
    (field) => {
      const form = validForm();
      form.append(field, "Garden care");
      form.append(field, "Gardening");

      const result = parseNewCategoryForm(form);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBe("nameInvalid");
      }
    },
  );
});

describe("parseNewCategoryForm：参数与 id / 名称的错误合并", () => {
  it("参数非法、id 和名称合法：ok:false，错误合并到参数字段（不会走到 createCategory）", () => {
    const result = parseNewCategoryForm(formWith({ callOutFee: "-5" }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.callOutFee).toBe("invalid");
      expect(result.errors.id).toBeUndefined();
      expect(result.errors["name.en"]).toBeUndefined();
      expect(result.errors["name.zh-CN"]).toBeUndefined();
    }
  });

  it("id 非法、参数合法：ok:false，values 回填全部字段（参数原样）", () => {
    const result = parseNewCategoryForm(formWith({ id: "Plumbing" }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.id).toBe("invalid");
      expect(result.values.callOutFee).toBe("90");
      expect(result.values["name.zh-CN"]).toBe("园艺");
    }
  });

  it("名称非法、参数合法：ok:false，values 回填名称原样", () => {
    const result = parseNewCategoryForm(formWith({ "name.en": "a".repeat(81) }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["name.en"]).toBe("nameTooLong");
      expect(result.values["name.en"]).toBe("a".repeat(81));
      expect(result.values.id).toBe("test-hvac");
      expect(result.values.callOutFee).toBe("90");
    }
  });
});

describe("parseNewCategoryForm：合法提交", () => {
  it("id / 两种名称 / params 精确等值", () => {
    const result = parseNewCategoryForm(validForm());
    expect(result).toEqual({
      ok: true,
      id: "test-hvac",
      names: { en: "Garden care", "zh-CN": "园艺" },
      params: {
        callOutFee: 9000,
        minPhotos: 3,
        priceGuide: { min: 5000, max: 10000 },
        warrantyDays: 30,
        serviceFeeRate: { bps: 525, fixed: 50 },
        evidenceType: "before-after",
      },
      // 合法时同样带回填值：duplicate-id 的 400 回填要用（#364 路由）。
      values: {
        id: "test-hvac",
        "name.en": "Garden care",
        "name.zh-CN": "园艺",
        callOutFee: "90",
        minPhotos: "3",
        priceGuideMin: "50",
        priceGuideMax: "100",
        warrantyDays: "30",
        // 新建页不提交 feeMode（#2935 财务单选是编辑页的键）：回填键在、值为空。
        feeMode: "",
        feePercent: "5.25",
        feeFixed: "0.50",
        evidenceType: "before-after",
        // 新建页不提交宽限分钟数（#2545 decided A）：回填键在、值为空，params 不带。
        noShowGraceMinutes: "",
      },
    });
  });
});
// fee 选项（#2937，照编辑页 #2935）：finance 按 feeMode 单选解析，ignore
// （普通运营新建）整体忽略费率字段、一律跟随全局——服务端忽略必须在
// 解析层做，不能只靠前端不渲染输入框。
describe("parseNewCategoryForm × fee 选项（#2937）", () => {
  // 用一个与表单值不同的费率，证明读的是 existingFee 而不是表单残留。
  const existingFee = { bps: 480, fixed: 20 };

  it("finance + feeMode=custom：params 用表单费率、values 原样回显，不带 feeFollowsGlobal", () => {
    const result = parseNewCategoryForm(formWith({ feeMode: "custom" }), {
      handling: "finance",
      existingFee,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.params.serviceFeeRate).toEqual({ bps: 525, fixed: 50 });
      expect("feeFollowsGlobal" in result).toBe(false);
      expect(result.values.feeMode).toBe("custom");
      expect(result.values.feePercent).toBe("5.25");
      expect(result.values.feeFixed).toBe("0.50");
    }
  });

  it("finance + feeMode=global：跟随全局（existingFee 占位），残留费率输入不校验也不回显", () => {
    const result = parseNewCategoryForm(formWith({ feeMode: "global" }), {
      handling: "finance",
      existingFee,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.feeFollowsGlobal).toBe(true);
      expect(result.params.serviceFeeRate).toEqual(existingFee);
      // global 不读输入框：残留值既不校验也不回显（400 回填不泄露未校验原文）。
      expect(result.values.feePercent).toBe("");
      expect(result.values.feeFixed).toBe("");
      expect(result.values.feeMode).toBe("global");
    }
  });

  it("ignore（普通运营）：feeMode 与费率字段全部忽略，一律跟随全局、费率按 existingFee 占位，回填清空", () => {
    const result = parseNewCategoryForm(
      formWith({ feeMode: "custom", feePercent: "9", feeFixed: "9" }),
      { handling: "ignore", existingFee, existingFollowsGlobal: true },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.feeFollowsGlobal).toBe(true);
      expect(result.params.serviceFeeRate).toEqual(existingFee);
      expect(result.values.feeMode).toBe("");
      expect(result.values.feePercent).toBe("");
      expect(result.values.feeFixed).toBe("");
    }
  });

  it("ignore 且不带 existingFollowsGlobal：结果不带 feeFollowsGlobal（照调用方传入回填）", () => {
    const result = parseNewCategoryForm(formWith({ feeMode: "custom" }), {
      handling: "ignore",
      existingFee,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect("feeFollowsGlobal" in result).toBe(false);
      expect(result.params.serviceFeeRate).toEqual(existingFee);
    }
  });

  it("finance + feeMode 脏值（大小写不同）：ok:false，错误落在 feeMode，不回显费率原文", () => {
    const result = parseNewCategoryForm(
      formWith({ feeMode: "GLOBAL", feePercent: "<b>x</b>" }),
      { handling: "finance", existingFee },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.feeMode).toBe("invalid");
      // 脏 feeMode 下两个输入框不读：不回显未校验原文。
      expect(result.values.feePercent).toBe("");
    }
  });
});
