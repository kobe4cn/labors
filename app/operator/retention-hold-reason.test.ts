// parseRetentionHoldReason 的判定契约（#2650，15c/15）：与
// parseRejectionReason（identity-review）同一口径的单行文本——照
// malicious-inputs.test.ts 的「parseStrictText × 恶意输入用例集」一个
// describe、每个类别一个 it.each：控制字符、斜杠反斜杠、协议与 @、
// 非 ASCII 近形、空串 / 只有空白 / 超长串、非字符串。可见文本（斜杠、
// 协议、@、近形字符）是理由的正当内容：放行且 trim 后原样保留。
import { describe, expect, it } from "vitest";

import {
  MAX_RETENTION_HOLD_REASON_LENGTH,
  parseRetentionHoldReason,
} from "./retention-hold-reason";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

describe("parseRetentionHoldReason × 恶意输入用例集", () => {
  // 单行文本（打回理由同口径）：所有控制字符（含 TAB / LF / CR / NUL /
  // DEL）都拒；只由空白组成的输入 trim 后判 required。
  it.each(controlChars)("$label：校验失败，不抛错", ({ value }) => {
    const parsed = parseRetentionHoldReason(value);
    expect(parsed).toEqual(
      value.trim() === ""
        ? { error: "required" }
        : { error: "invalidCharacters" },
    );
  });

  // 反斜杠 / 斜杠 / 协议 / @ / 非 ASCII 近形字符都是可见文本：原因是
  // 自由文本，不当地址或标识符用，一律放行且 trim 后原样保留。
  it.each(slashBackslash)("$label：放行且原样保留", ({ value }) => {
    expect(parseRetentionHoldReason(value)).toEqual({ text: value.trim() });
  });

  it.each(protocolAndAt)("$label：放行且原样保留", ({ value }) => {
    expect(parseRetentionHoldReason(value)).toEqual({ text: value.trim() });
  });

  it.each(nonAsciiLookalikes)("$label：放行且原样保留", ({ value }) => {
    expect(parseRetentionHoldReason(value)).toEqual({ text: value.trim() });
  });

  it.each(emptyAndLong)("$label：校验失败", ({ value }) => {
    expect(parseRetentionHoldReason(value)).toEqual(
      value.trim() === "" ? { error: "required" } : { error: "tooLong" },
    );
  });

  it.each(nonStrings)("$label：error: required，不抛错", ({ value }) => {
    expect(parseRetentionHoldReason(value)).toEqual({ error: "required" });
  });

  // 上限边界：恰好 500 字符放行，多 1 个报 tooLong。
  it(`${MAX_RETENTION_HOLD_REASON_LENGTH} 字符放行、多 1 个报 tooLong`, () => {
    const max = "a".repeat(MAX_RETENTION_HOLD_REASON_LENGTH);
    expect(parseRetentionHoldReason(` ${max} `)).toEqual({ text: max });
    expect(parseRetentionHoldReason(`${max}a`)).toEqual({
      error: "tooLong",
    });
  });
});
