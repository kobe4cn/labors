// parseLookupId（#1833）：AddressFinder 候选 id 的形状校验。恶意输入
// 逐类断言（用例集来自 app/test/malicious-inputs.ts）：形状不对一律
// undefined——按「没选中候选」处理，不报错、不碰上游。
import { describe, expect, it } from "vitest";

import { parseLookupId } from "./lookup-id";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

describe("parseLookupId × 恶意输入用例集", () => {
  it.each(controlChars)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(slashBackslash)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(protocolAndAt)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：返回 undefined，不抛错", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });
});

describe("parseLookupId：合法形状", () => {
  it("AddressFinder 的 pxid 形状（2-.F.1W.p.0Bnrq）原样返回", () => {
    expect(parseLookupId("2-.F.1W.p.0Bnrq")).toBe("2-.F.1W.p.0Bnrq");
  });

  it("64 位上界放行，65 位拒", () => {
    expect(parseLookupId("a".repeat(64))).toBe("a".repeat(64));
    expect(parseLookupId("a".repeat(65))).toBeUndefined();
  });

  it("空串与空白按「没选中」处理", () => {
    expect(parseLookupId("")).toBeUndefined();
    expect(parseLookupId(" pxid-1")).toBeUndefined();
    expect(parseLookupId("pxid-1 ")).toBeUndefined();
  });
});
