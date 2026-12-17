// validateCredentialTypeInput（#492）对共用恶意输入用例集的接线验证：
// id 与名称各一个 describe、每个类别一个 it.each（照
// app/test/malicious-inputs.test.ts 的结构），断言「校验失败、不抛未处理
// 异常、不原样放行」。名称是展示型字段：非 ASCII 合法（中文名），
// 但不可见 / 双向控制字符必须拒（invisibleAndBidi），不可见格式字符
// 与 tag 字符也拒（invisibleFormatting，#1767）；id 是 slug，
// 只认 [a-z0-9-]，全部字符串类恶意输入都要拒。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  PRESET_CREDENTIAL_TYPES,
  validateCredentialTypeInput,
} from "./credential-type";

/** 合法输入的底座：单测里替换掉要攻击的字段。 */
const VALID_INPUT = {
  id: "test-electrician",
  names: { en: "Licensed Electrician", "zh-CN": "持牌电工" },
  active: true,
  sortOrder: 1,
};

/** id 类恶意输入：其余字段保持合法，断言 id 字段拿到错误。 */
function withId(value: unknown) {
  return validateCredentialTypeInput({ ...VALID_INPUT, id: value });
}

/** 名称类恶意输入：两个字段放同一个恶意值，断言两个字段都拿到错误。 */
function withNames(value: unknown) {
  return validateCredentialTypeInput({
    ...VALID_INPUT,
    names: { en: value, "zh-CN": value },
  });
}

describe("validateCredentialTypeInput 的 id × 恶意输入用例集", () => {
  // id 用与 CATEGORY_ID 同一条 slug 白名单：任何不合格形状都拒绝。
  it.each([
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
  ])("$label：一律 ok: false 且 errors.id 为 invalid", ({ value }) => {
    const result = withId(value);
    expect(result).toEqual({
      ok: false,
      errors: expect.objectContaining({ id: "invalid" }),
    });
  });

  it.each(nonStrings)(
    "$label：一律 ok: false 且 errors.id 为 invalid，不抛错",
    ({ value }) => {
      expect(withId(value)).toEqual({
        ok: false,
        errors: expect.objectContaining({ id: "invalid" }),
      });
    },
  );

  it("保留字 new 被拒（reserved）：静态段 new 留给新建路由", () => {
    expect(withId("new")).toEqual({
      ok: false,
      errors: { id: "reserved" },
    });
  });

  it("整个 input 不是对象：拒绝，不抛错", () => {
    for (const input of [null, undefined, 42, "electrician", [VALID_INPUT]]) {
      const result = validateCredentialTypeInput(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.errors).length).toBeGreaterThan(0);
      }
    }
  });
});

describe("validateCredentialTypeInput 的名称 × 恶意输入用例集", () => {
  // 名称是展示型字段：控制字符必须拒（PG 的 jsonb 不收 NUL，入库前挡）。
  it.each(controlChars)("$label：一律 ok: false", ({ value }) => {
    const result = withNames(value);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["name.en"]).toBeDefined();
      expect(result.errors["name.zh-CN"]).toBeDefined();
    }
  });

  // #249：名称必须拒 C0 / DEL 之外肉眼审查会漏的字符；U+FEFF 会被
  // trim 当空白去掉，所以校验必须查 trim 之前的原串。
  it.each(invisibleAndBidi)("$label：一律 ok: false", ({ value }) => {
    const result = withNames(value);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["name.en"]).toBeDefined();
      expect(result.errors["name.zh-CN"]).toBeDefined();
    }
  });

  // #1767：名称一类展示字段还要挡不可见格式字符与 tag 字符（#1513、
  // invisibleFormatting 注释）——软连字符、谚文填充、行 / 段分隔符
  // 等在名称里没有正当用途；U+2061 / U+2064、ZWJ / ZWNJ 的用例
  // NAME_INVISIBLE 本来就挡，留在用例集里防回归。
  it.each(invisibleFormatting)("$label：一律 ok: false", ({ value }) => {
    const result = withNames(value);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors["name.en"]).toBeDefined();
      expect(result.errors["name.zh-CN"]).toBeDefined();
    }
  });

  it.each(emptyAndLong)(
    "$label：一律 ok: false（空 / 空白是 nameRequired，超长是 nameTooLong）",
    ({ value }) => {
      const result = withNames(value);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors["name.en"]).toBeDefined();
        expect(result.errors["name.zh-CN"]).toBeDefined();
      }
    },
  );

  it.each(nonStrings)(
    "$label：一律 ok: false 且 nameInvalid，不抛 TypeError",
    ({ value }) => {
      const result = withNames(value);
      expect(result).toEqual({
        ok: false,
        errors: expect.objectContaining({
          "name.en": "nameInvalid",
          "name.zh-CN": "nameInvalid",
        }),
      });
    },
  );

  it("names 本身不是对象：两个字段都报 nameInvalid", () => {
    for (const value of ["持牌电工", 42, null]) {
      expect(
        validateCredentialTypeInput({ ...VALID_INPUT, names: value }),
      ).toEqual({
        ok: false,
        errors: { "name.en": "nameInvalid", "name.zh-CN": "nameInvalid" },
      });
    }
  });

  it("两种语言都必填：一种空 / 纯空白时只有那个字段报 nameRequired", () => {
    const missingEn = validateCredentialTypeInput({
      ...VALID_INPUT,
      names: { en: "  ", "zh-CN": "持牌电工" },
    });
    expect(missingEn).toEqual({
      ok: false,
      errors: { "name.en": "nameRequired" },
    });

    const missingZh = validateCredentialTypeInput({
      ...VALID_INPUT,
      names: { en: "Licensed Electrician", "zh-CN": "" },
    });
    expect(missingZh).toEqual({
      ok: false,
      errors: { "name.zh-CN": "nameRequired" },
    });
  });
});

describe("validateCredentialTypeInput 的正常输入", () => {
  it("合法输入通过：名称按 trim 后的值返回，两侧空白不进库", () => {
    expect(
      validateCredentialTypeInput({
        id: "test-electrician",
        names: { en: "  Licensed Electrician  ", "zh-CN": "持牌电工" },
        active: false,
        sortOrder: 7,
      }),
    ).toEqual({
      ok: true,
      value: {
        id: "test-electrician",
        names: { en: "Licensed Electrician", "zh-CN": "持牌电工" },
        active: false,
        sortOrder: 7,
      },
    });
  });

  it("sortOrder 与 active 缺省：sortOrder 落 0、active 落 true；给了非法类型时拒绝", () => {
    expect(validateCredentialTypeInput(VALID_INPUT)).toEqual({
      ok: true,
      value: {
        id: "test-electrician",
        names: { en: "Licensed Electrician", "zh-CN": "持牌电工" },
        active: true,
        sortOrder: 1,
      },
    });

    expect(
      validateCredentialTypeInput({ ...VALID_INPUT, sortOrder: "7" }),
    ).toEqual({ ok: false, errors: { sortOrder: "sortOrderInvalid" } });
    // 超出 PG integer（int32）范围也拒，免得写库时报错。
    for (const sortOrder of [2147483648, -2147483649, 3e9]) {
      expect(
        validateCredentialTypeInput({ ...VALID_INPUT, sortOrder }),
      ).toEqual({ ok: false, errors: { sortOrder: "sortOrderInvalid" } });
    }
    for (const sortOrder of [2147483647, -2147483648]) {
      expect(
        validateCredentialTypeInput({ ...VALID_INPUT, sortOrder }),
      ).toMatchObject({ ok: true });
    }
    expect(
      validateCredentialTypeInput({ ...VALID_INPUT, active: "yes" }),
    ).toEqual({ ok: false, errors: { active: "activeInvalid" } });
  });

  it("预置五个类型全部通过校验（迁移与 fake 的参数同源）", () => {
    for (const preset of PRESET_CREDENTIAL_TYPES) {
      const result = validateCredentialTypeInput(preset);
      expect(result, `预置 ${preset.id} 应通过校验`).toEqual({
        ok: true,
        value: preset,
      });
    }
  });
});
