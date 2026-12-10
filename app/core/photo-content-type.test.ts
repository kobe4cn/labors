// safePhotoContentType（#319）× 共用恶意输入用例集（#119）：客户端
// File.type 是未校验的外部输入，白名单只认完全相同的小写字符串，
// 其余一律返回 undefined（写入时不存、读回时回退 octet-stream）。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { safePhotoContentType } from "./photo-content-type";

const REJECTED_CONTENT_TYPES = [
  { label: "text/html（可执行页面）", value: "text/html" },
  { label: "image/svg+xml（可带脚本的图片）", value: "image/svg+xml" },
  { label: "大小写变体 IMAGE/JPEG", value: "IMAGE/JPEG" },
  { label: "带参数 image/jpeg; charset=x", value: "image/jpeg; charset=x" },
] as const;

describe("safePhotoContentType × 恶意输入用例集", () => {
  it.each(controlChars)("$label：返回 undefined", ({ value }) => {
    expect(safePhotoContentType(value)).toBeUndefined();
  });

  it.each(slashBackslash)("$label：返回 undefined", ({ value }) => {
    expect(safePhotoContentType(value)).toBeUndefined();
  });

  it.each(protocolAndAt)("$label：返回 undefined", ({ value }) => {
    expect(safePhotoContentType(value)).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：返回 undefined", ({ value }) => {
    expect(safePhotoContentType(value)).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：返回 undefined", ({ value }) => {
    expect(safePhotoContentType(value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：返回 undefined，不抛错", ({ value }) => {
    expect(safePhotoContentType(value)).toBeUndefined();
  });
});

describe("safePhotoContentType 白名单", () => {
  it.each([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
  ])("白名单内的 %s 原样返回", (value) => {
    expect(safePhotoContentType(value)).toBe(value);
  });

  it.each(REJECTED_CONTENT_TYPES)("$label：返回 undefined", ({ value }) => {
    expect(safePhotoContentType(value)).toBeUndefined();
  });
});
