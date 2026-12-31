import { describe, expect, it } from "vitest";

import { MAX_NAME_LENGTH, parseDisplayName } from "./display-name";

describe("parseDisplayName", () => {
  it("合法姓名：返回 trim 后的值", () => {
    expect(parseDisplayName("  张三  ")).toEqual({ value: "张三" });
    expect(parseDisplayName("Te Aroha White")).toEqual({
      value: "Te Aroha White",
    });
  });

  it("80 字符（上限）合法；81 字符报 tooLong（按 trim 后的 UTF-16 码元数算）", () => {
    expect(parseDisplayName("a".repeat(MAX_NAME_LENGTH))).toEqual({
      value: "a".repeat(MAX_NAME_LENGTH),
    });
    // 长度按 trim 之后算：首尾空白不算进 80。
    expect(parseDisplayName(` ${"a".repeat(MAX_NAME_LENGTH)} `)).toEqual({
      value: "a".repeat(MAX_NAME_LENGTH),
    });
    expect(parseDisplayName("a".repeat(MAX_NAME_LENGTH + 1))).toEqual({
      error: "tooLong",
    });
  });

  it("空串：返回 { value: null }（清空，ADR 0013）", () => {
    expect(parseDisplayName("")).toEqual({ value: null });
  });

  it("不含控制字符的纯空白：报 blank，不再当成清空（#3696，AUTH-043）", () => {
    expect(parseDisplayName("   ")).toEqual({ error: "blank" });
    // 全角空格 U+3000、NBSP：trim 都去得掉、又不在 NAME_INVISIBLE 里，
    // 同样报 blank（U+FEFF、TAB 这类已在前面各步报 invalidCharacters）。
    expect(parseDisplayName("\u3000")).toEqual({ error: "blank" });
    expect(parseDisplayName("\u00a0")).toEqual({ error: "blank" });
  });

  it("不可见 / 控制字符在 trim 之前查：首尾的 TAB、BOM 也报 invalidCharacters", () => {
    expect(parseDisplayName("\t张三")).toEqual({ error: "invalidCharacters" });
    expect(parseDisplayName("﻿张三")).toEqual({
      error: "invalidCharacters",
    });
    expect(parseDisplayName("张\u0000三")).toEqual({
      error: "invalidCharacters",
    });
  });

  it("成对代理字符（emoji）合法；单独代理字符报 invalidCharacters", () => {
    expect(parseDisplayName("👍")).toEqual({ value: "👍" });
    expect(parseDisplayName("a\uD800b")).toEqual({
      error: "invalidCharacters",
    });
  });

  it("非字符串报 invalid，不抛错（含 Symbol 与只有一个合法值的数组）", () => {
    expect(parseDisplayName(null)).toEqual({ error: "invalid" });
    expect(parseDisplayName(undefined)).toEqual({ error: "invalid" });
    expect(parseDisplayName(42)).toEqual({ error: "invalid" });
    expect(parseDisplayName({})).toEqual({ error: "invalid" });
    expect(parseDisplayName(["张三"])).toEqual({ error: "invalid" });
    expect(parseDisplayName(Symbol("evil"))).toEqual({ error: "invalid" });
  });

  it("错误结果里不带原始输入", () => {
    const long = "a".repeat(10_000);
    expect(parseDisplayName(long)).toEqual({ error: "tooLong" });
    expect(JSON.stringify(parseDisplayName(long))).not.toContain("aaaa");
    expect(JSON.stringify(parseDisplayName("张\u0000三"))).not.toContain("张");
  });
});
