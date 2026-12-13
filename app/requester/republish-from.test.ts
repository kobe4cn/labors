// parseRepublishFrom（#637）× 共用恶意输入用例集：发布页 `?from=` 是
// 不可信输入，只有「恰好一个、形状合法的 id」才预填，其余一律 undefined
//（页面照常 200，静默不预填，不泄露 Job 是否存在），不抛未处理异常。
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { isPlausibleId } from "../core/ids";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { parseRepublishFrom } from "./republish-from";

describe("parseRepublishFrom", () => {
  it("合法 UUID：返回该值", () => {
    const id = randomUUID();
    expect(parseRepublishFrom([id])).toBe(id);
  });

  it("重复的 from 参数（两个合法值）：不预填", () => {
    expect(parseRepublishFrom([randomUUID(), randomUUID()])).toBeUndefined();
  });

  it("没有 from 参数：不预填", () => {
    expect(parseRepublishFrom([])).toBeUndefined();
  });

  it.each(controlChars)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  it.each(slashBackslash)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  it.each(protocolAndAt)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  // 非字符串的单值包成 [v]（模拟 getAll 对非字符串查询参数不可能出现的
  // 形状之外，只验证校验本身不做隐式转换）：Symbol 这类隐式转字符串会
  // 抛 TypeError 的值也不能漏网。
  it.each(nonStrings.filter((c) => !Array.isArray(c.value)))(
    "$label：包成 [v] 后返回 undefined，不抛错",
    ({ value }) => {
      expect(parseRepublishFrom([value])).toBeUndefined();
    },
  );

  // 数组用例照 getAll 结果的形状原样传入（getAll 只返回字符串数组）：
  // 元素不是合法 id 就不预填；「只有一个合法值的数组」等效于单值合法，
  // 放行该值（形状校验与单值同一份 isPlausibleId）。
  it.each(nonStrings.filter((c) => Array.isArray(c.value)))(
    "$label：按 getAll 结果传入，按单值校验放行或拒绝",
    ({ value }) => {
      const values = value as readonly unknown[];
      const result = parseRepublishFrom(values);
      if (values.length === 1 && isPlausibleId(values[0])) {
        expect(result).toBe(values[0]);
      } else {
        expect(result).toBeUndefined();
      }
    },
  );
});
