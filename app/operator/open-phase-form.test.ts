// parseOpenPhaseConfigForm（#737）的契约：两个分钟数字段的表单解析。
// 写法照 app/operator/tier-form.test.ts：每个字段灌共用恶意输入用例集
// (app/test/malicious-inputs.ts，文件头约定不在别的模块再抄一套)，断言
// ok:false 且错误落在被灌的字段、原样回填；再加范围边界与全部合法时的
// config 精确等值。
import { describe, expect, it } from "vitest";

import { DEFAULT_OPEN_PHASE_CONFIG } from "../core/ports/open-phase";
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
import { parseOpenPhaseConfigForm, type OpenPhaseField } from "./open-phase-form";

/** 一份全部合法的表单：默认配置反推。 */
function validForm(): FormData {
  const form = new FormData();
  form.set("favoriteMinutes", String(DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes));
  form.set("priorityMinutes", String(DEFAULT_OPEN_PHASE_CONFIG.priorityMinutes));
  return form;
}

/**
 * 覆写若干字段，其余保持合法：被测字段是唯一的不确定来源。
 */
function formWith(
  overrides: Partial<Record<OpenPhaseField, string>>,
): FormData {
  const form = validForm();
  for (const [name, value] of Object.entries(overrides)) {
    form.set(name, value);
  }
  return form;
}

/** 两个数字字段（表单里只有这两个键）。 */
const FIELDS: readonly OpenPhaseField[] = [
  "favoriteMinutes",
  "priorityMinutes",
];

/** 字段 × 用例矩阵：label 带字段名，it.each 输出可读。 */
function fieldCases(
  category: readonly MaliciousCase<string>[],
): Array<{ label: string; field: OpenPhaseField; value: string }> {
  return FIELDS.flatMap((field) =>
    category.map(({ label, value }) => ({
      label: `${field} = ${label}`,
      field,
      value,
    })),
  );
}

describe("parseOpenPhaseConfigForm × 恶意输入用例集", () => {
  it.each(
    fieldCases(controlChars),
  )("控制字符 $label：ok:false 且错误落在该字段", ({ field, value }) => {
    const result = parseOpenPhaseConfigForm(formWith({ [field]: value }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBeDefined();
      // 回填原样字符串，供 400 页面放回输入框。
      expect(result.values[field]).toBe(value);
    }
  });

  it.each(fieldCases(slashBackslash))(
    "反斜杠与斜杠组合 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseOpenPhaseConfigForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(protocolAndAt))(
    "协议与 @ 形式 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseOpenPhaseConfigForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(nonAsciiLookalikes))(
    "非 ASCII 近形字符 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseOpenPhaseConfigForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(fullWidthDigits))(
    "全角数字 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseOpenPhaseConfigForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(invisibleAndBidi))(
    "不可见与双向控制字符 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseOpenPhaseConfigForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(emptyAndLong))(
    "空白 / 超长 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseOpenPhaseConfigForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );
});

describe("parseOpenPhaseConfigForm × 非字符串值", () => {
  it.each(FIELDS)("%s：File 值按 invalid 挡下", (field) => {
    const form = validForm();
    form.set(field, new File(["evil"], "evil.txt", { type: "text/plain" }));

    const result = parseOpenPhaseConfigForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe("invalid");
      // 非字符串回填空串（不把 File 字符串化）。
      expect(result.values[field]).toBe("");
    }
  });

  it.each(FIELDS)("%s：同名字段提交两次按 invalid 挡下", (field) => {
    const form = validForm();
    form.append(field, "30");
    form.append(field, "45");

    const result = parseOpenPhaseConfigForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe("invalid");
      expect(result.values[field]).toBe("");
    }
  });
});

describe("parseOpenPhaseConfigForm：格式边界", () => {
  it.each(["-1", "1.5", "1e3", "+4", " 10", "10 ", "０", "五", "14400"])(
    "非法数字形式 %s：落 invalid",
    (value) => {
      const result = parseOpenPhaseConfigForm(
        formWith({ favoriteMinutes: value }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.favoriteMinutes).toBe("invalid");
      }
    },
  );

  it.each(["0", "1440"])("边界值 %s：0 与 1440 都合法", (value) => {
    const result = parseOpenPhaseConfigForm(
      formWith({
        favoriteMinutes: value,
        priorityMinutes: value,
      }),
    );
    expect(result.ok).toBe(true);
    expect(result).toEqual({
      ok: true,
      config: {
        favoriteMinutes: Number(value),
        priorityMinutes: Number(value),
      },
    });
  });

  it("1441：格式合法但越范围，落 outOfRange 而不是 invalid", () => {
    const result = parseOpenPhaseConfigForm(
      formWith({ favoriteMinutes: "1441" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.favoriteMinutes).toBe("outOfRange");
      // 另一个字段不受牵动。
      expect(result.errors.priorityMinutes).toBeUndefined();
    }
  });

  it("两个字段各自非法：错误各落各的字段", () => {
    const result = parseOpenPhaseConfigForm(
      formWith({ favoriteMinutes: "-1", priorityMinutes: "1441" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.favoriteMinutes).toBe("invalid");
      expect(result.errors.priorityMinutes).toBe("outOfRange");
      expect(result.values).toEqual({
        favoriteMinutes: "-1",
        priorityMinutes: "1441",
      });
    }
  });
});

describe("parseOpenPhaseConfigForm：全部合法", () => {
  it("默认配置反推的表单解析出等值的 config", () => {
    const result = parseOpenPhaseConfigForm(validForm());

    expect(result).toEqual({
      ok: true,
      config: { ...DEFAULT_OPEN_PHASE_CONFIG },
    });
  });

  it("缺字段（一个字段都没有）按 invalid 挡下", () => {
    const form = new FormData();
    form.set("favoriteMinutes", "30");

    const result = parseOpenPhaseConfigForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.favoriteMinutes).toBeUndefined();
      expect(result.errors.priorityMinutes).toBe("invalid");
      expect(result.values.priorityMinutes).toBe("");
    }
  });
});