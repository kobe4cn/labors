// parseAutoGrabConfigForm（#1896，自动抢单 1c）的契约：自动抢单配置
// 四个字段的表单解析。写法照 app/operator/open-phase-form.test.ts：每个
// 字段灌共用恶意输入用例集（app/test/malicious-inputs.ts，文件头约定
// 不在别的模块再抄一套），断言 ok:false 且错误落在被灌的字段、原样回填；
// 再加各字段范围边界（含每天上限 0）与全部合法时的 config 精确等值。
import { describe, expect, it } from "vitest";

import { DEFAULT_AUTO_GRAB_CONFIG } from "../core/ports/open-phase";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  type MaliciousCase,
} from "../test/malicious-inputs";
import {
  parseAutoGrabConfigForm,
  type AutoGrabField,
} from "./auto-grab-form";

/** 一份全部合法的表单：默认配置反推（2 / 3 / 60 / 60）。 */
function validForm(): FormData {
  const form = new FormData();
  form.set("manualGrabMinutes", String(DEFAULT_AUTO_GRAB_CONFIG.manualGrabMinutes));
  form.set("dailyCap", String(DEFAULT_AUTO_GRAB_CONFIG.dailyCap));
  form.set(
    "minIntervalMinutes",
    String(DEFAULT_AUTO_GRAB_CONFIG.minIntervalMinutes),
  );
  form.set("minReliability", String(DEFAULT_AUTO_GRAB_CONFIG.minReliability));
  return form;
}

/** 覆写若干字段，其余保持合法：被测字段是唯一的不确定来源。 */
function formWith(
  overrides: Partial<Record<AutoGrabField, string>>,
): FormData {
  const form = validForm();
  for (const [name, value] of Object.entries(overrides)) {
    form.set(name, value);
  }
  return form;
}

/** 四个数字字段（表单里除 intent 外只有这四个键）。 */
const FIELDS: readonly AutoGrabField[] = [
  "manualGrabMinutes",
  "dailyCap",
  "minIntervalMinutes",
  "minReliability",
];

/** 字段 × 用例矩阵：label 带字段名，it.each 输出可读。 */
function fieldCases(
  category: readonly MaliciousCase<string>[],
): Array<{ label: string; field: AutoGrabField; value: string }> {
  return FIELDS.flatMap((field) =>
    category.map(({ label, value }) => ({
      label: `${field} = ${label}`,
      field,
      value,
    })),
  );
}

describe("parseAutoGrabConfigForm × 恶意输入用例集", () => {
  it.each(fieldCases(controlChars))(
    "控制字符 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseAutoGrabConfigForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
        // 回填原样字符串，供 400 页面放回输入框。
        expect(result.values[field]).toBe(value);
      }
    },
  );

  it.each(fieldCases(nonAsciiLookalikes))(
    "非 ASCII 近形字符 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseAutoGrabConfigForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
      }
    },
  );

  it.each(fieldCases(emptyAndLong))(
    "空白 / 超长 $label：ok:false 且错误落在该字段",
    ({ field, value }) => {
      const result = parseAutoGrabConfigForm(formWith({ [field]: value }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[field]).toBeDefined();
        expect(result.values[field]).toBe(value);
      }
    },
  );
});

describe("parseAutoGrabConfigForm × 非字符串值", () => {
  // FormData 里能出现的非字符串只有 File（append 对数字等会强转成字符串，
  // Symbol 直接抛 TypeError）：用 File 代表这一类（先例
  // app/worker/credential-form.test.ts 的 nonStrings 用法）。
  it.each(FIELDS)("%s：File 值按 invalid 挡下，回填空串", (field) => {
    const form = validForm();
    form.set(field, new File(["evil"], "evil.txt", { type: "text/plain" }));

    const result = parseAutoGrabConfigForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe("invalid");
      // 非字符串回填空串（不把 File 字符串化）。
      expect(result.values[field]).toBe("");
    }
  });

  it.each(FIELDS)("%s：同名字段提交两次按 invalid 挡下", (field) => {
    const form = validForm();
    form.append(field, "2");
    form.append(field, "3");

    const result = parseAutoGrabConfigForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[field]).toBe("invalid");
      expect(result.values[field]).toBe("");
    }
  });

  it("缺字段（一个字段都没有）按 invalid 挡下", () => {
    const form = new FormData();
    form.set("manualGrabMinutes", "2");

    const result = parseAutoGrabConfigForm(form);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.manualGrabMinutes).toBeUndefined();
      expect(result.errors.dailyCap).toBe("invalid");
      expect(result.errors.minIntervalMinutes).toBe("invalid");
      expect(result.errors.minReliability).toBe("invalid");
    }
  });
});

describe("parseAutoGrabConfigForm：格式边界", () => {
  it.each(["-1", "1.5", "1e3", "+4", " 10", "10 ", "３", "五"])(
    "非法数字形式 %s：落 invalid（负数 / 小数 / 全角数字都不放行）",
    (value) => {
      const result = parseAutoGrabConfigForm(
        formWith({ manualGrabMinutes: value }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.manualGrabMinutes).toBe("invalid");
        // 格式非法的输入原样回填。
        expect(result.values.manualGrabMinutes).toBe(value);
      }
    },
  );
});

describe("parseAutoGrabConfigForm：范围边界", () => {
  it.each([
    // 手动时长：0–1440（一天），1441 越范围，14400 五位落 invalid。
    { field: "manualGrabMinutes", value: "0", expected: "ok" },
    { field: "manualGrabMinutes", value: "1440", expected: "ok" },
    { field: "manualGrabMinutes", value: "1441", expected: "outOfRange" },
    { field: "manualGrabMinutes", value: "14400", expected: "invalid" },
    // 每天上限 1–99：0 格式合法但低于下界，100 三位落 invalid。
    { field: "dailyCap", value: "1", expected: "ok" },
    { field: "dailyCap", value: "99", expected: "ok" },
    { field: "dailyCap", value: "0", expected: "outOfRange" },
    { field: "dailyCap", value: "100", expected: "invalid" },
    // 两单最低间隔：0–1440，同手动时长。
    { field: "minIntervalMinutes", value: "0", expected: "ok" },
    { field: "minIntervalMinutes", value: "1440", expected: "ok" },
    { field: "minIntervalMinutes", value: "1441", expected: "outOfRange" },
    // Reliability 门槛 0–100：101 越范围，1000 四位落 invalid。
    { field: "minReliability", value: "0", expected: "ok" },
    { field: "minReliability", value: "100", expected: "ok" },
    { field: "minReliability", value: "101", expected: "outOfRange" },
    { field: "minReliability", value: "1000", expected: "invalid" },
  ] as const)(
    "$field = $value：$expected",
    ({ field, value, expected }) => {
      const result = parseAutoGrabConfigForm(formWith({ [field]: value }));
      if (expected === "ok") {
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.config[field]).toBe(Number(value));
        }
      } else {
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.errors[field]).toBe(expected);
          expect(result.values[field]).toBe(value);
        }
      }
    },
  );

  it("两个字段各自非法：错误各落各的字段，互不牵动", () => {
    const result = parseAutoGrabConfigForm(
      formWith({ dailyCap: "0", minReliability: "101" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.dailyCap).toBe("outOfRange");
      expect(result.errors.minReliability).toBe("outOfRange");
      expect(result.errors.manualGrabMinutes).toBeUndefined();
      expect(result.errors.minIntervalMinutes).toBeUndefined();
      expect(result.values.dailyCap).toBe("0");
    }
  });
});

describe("parseAutoGrabConfigForm：全部合法", () => {
  it("默认配置反推的表单解析出等值的 config", () => {
    const result = parseAutoGrabConfigForm(validForm());

    expect(result).toEqual({
      ok: true,
      config: { ...DEFAULT_AUTO_GRAB_CONFIG },
    });
  });
});
