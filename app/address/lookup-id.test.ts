// parseLookupId（#1833）：AddressFinder 候选 id 的形状校验。恶意输入
// 逐类断言（用例集来自 app/test/malicious-inputs.ts）：形状不对一律
// undefined——按「没选中候选」处理，不报错、不碰上游。
// #1899 放宽到可打印 ASCII（0x21–0x7E）、不含空白、1–64 位：真实地址
// 的 pxid 可能带 $（如 2-.1.6.m.V$H），旧白名单 [A-Za-z0-9._-] 会把
// 这类候选拦成「没选中」。放行的串只经 URLSearchParams 进上游查询串
// （app/address/addressfinder.server.ts 的 callUpstream），不进 URL
// 路径 / HTML 字符串 / 日志 / 数据库，`/ \ : @ ? # %` 等标点不构成威胁。
import { describe, expect, it } from "vitest";

import { parseLookupId } from "./lookup-id";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

describe("parseLookupId × 恶意输入用例集", () => {
  it.each(controlChars)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  // 非 ASCII 的数字近形与不可见字符（BOM、Bidi、零宽、tag 字符）：
  // 都在 0x21–0x7E 之外，仍拒。
  it.each(fullWidthDigits)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(invisibleAndBidi)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(invisibleFormatting)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：返回 undefined", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：返回 undefined，不抛错", ({ value }) => {
    expect(parseLookupId(value)).toBeUndefined();
  });
});

// 斜杠 / 反斜杠 / 协议 / @ 这些类别在放宽后全是 64 位内的可打印 ASCII：
// 不再当恶意输入拒绝，原样放行（#1899）。控制字符、空白、非 ASCII、
// 超长的拒绝断言在上面，删掉它们这几条才会变红。
describe("parseLookupId × 可打印 ASCII 标点（#1899 放宽后放行）", () => {
  it.each(slashBackslash)("$label：原样返回", ({ value }) => {
    expect(parseLookupId(value)).toBe(value);
  });

  it.each(protocolAndAt)("$label：原样返回", ({ value }) => {
    expect(parseLookupId(value)).toBe(value);
  });
});

describe("parseLookupId：合法形状", () => {
  it("AddressFinder 的 pxid 形状（2-.F.1W.p.0Bnrq）原样返回", () => {
    expect(parseLookupId("2-.F.1W.p.0Bnrq")).toBe("2-.F.1W.p.0Bnrq");
  });

  it("带 $ 的 pxid（2-.1.6.m.V$H）与其他可打印标点原样返回；空白、全角、emoji、65 位拒", () => {
    expect(parseLookupId("2-.1.6.m.V$H")).toBe("2-.1.6.m.V$H");
    for (const ch of ["$", "/", "?", "#", "%", "<", ">", '"', "'", "&", "=", "+", "\\\\"]) {
      expect(parseLookupId(ch)).toBe(ch);
    }
    // 空白（含夹在中间）与 details 里的 id.trim() 冲突，一律在入口拒。
    expect(parseLookupId("2-.1.6.m.V H")).toBeUndefined();
    expect(parseLookupId("2-.1.6.m.V\tH")).toBeUndefined();
    expect(parseLookupId("2-.1.6.m.V\nH")).toBeUndefined();
    // 非 ASCII（全角、emoji）拒。
    expect(parseLookupId("／")).toBeUndefined();
    expect(parseLookupId("2-\u{1F642}.m.V$H")).toBeUndefined();
    // 65 位拒。
    expect(parseLookupId("a".repeat(65))).toBeUndefined();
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
