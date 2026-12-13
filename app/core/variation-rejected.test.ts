// VariationRejectedError / isVariationRejectedError（#642）：Variation 提出
// 被拒的固定错误码与类型守卫。后续页面票由路由按守卫把超限映射成用户
// 可读的提示——守卫必须认出真实例与 resetModules 后同 name 的实例，
// 且绝不误判无关错误与非 Error 值；错误文案不带任何金额。
import { describe, expect, it } from "vitest";

import {
  VariationRejectedError,
  isVariationRejectedError,
} from "./variation-rejected";

describe("VariationRejectedError", () => {
  it("cumulativeCapExceeded：守卫认出，code 原样保留，文案不带数字", () => {
    const error = new VariationRejectedError("cumulativeCapExceeded");
    expect(isVariationRejectedError(error)).toBe(true);
    expect(error.code).toBe("cumulativeCapExceeded");
    expect(error.name).toBe("VariationRejectedError");
    expect(error.message).toMatch(/\S/);
    expect(error.message).not.toMatch(/\d/);
  });

  it("englishVersionUnavailable（#931）：守卫认出，文案固定、不带说明内容", () => {
    const error = new VariationRejectedError("englishVersionUnavailable");
    expect(isVariationRejectedError(error)).toBe(true);
    expect(error.code).toBe("englishVersionUnavailable");
    // 说明是用户内容：错误文案必须固定，不拼任何提交值
    expect(error.message).toMatch(/\S/);
    expect(error.message).not.toMatch(/[一-鿿]/);
  });
});

describe("isVariationRejectedError：instanceof 失效时按 name 兜底", () => {
  it("同 name 的普通 Error（vi.resetModules 后跨模块实例的场景）", () => {
    const error = new Error(
      "cumulative variation amount exceeds the job price",
    );
    error.name = "VariationRejectedError";
    expect(isVariationRejectedError(error)).toBe(true);
  });

  it.each([
    ["无关错误", new Error("boom")],
    ["同名前缀的其他错误类", named("VariationRejectedErrorTypo")],
    ["非 Error 字符串", "VariationRejectedError"],
    ["数字", 42],
    ["null", null],
    ["undefined", undefined],
    ["空对象", {}],
  ])("%s：不是 Variation 提出被拒", (_label, error) => {
    expect(isVariationRejectedError(error)).toBe(false);
  });
});

/** 造一个带指定 name 的普通 Error（错误文案无关紧要）。 */
function named(name: string): Error {
  const error = new Error("unrelated");
  error.name = name;
  return error;
}
