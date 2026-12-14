// safePhotoContentType（#319）× 共用恶意输入用例集（#119）：客户端
// File.type 是未校验的外部输入，白名单只认完全相同的小写字符串，
// 其余一律返回 undefined（写入时不存、读回时回退 octet-stream）。
// sniffPhotoContentType / photoResponseContentType（#1369 拆 1/2，#1401）：
// 读回照片时按字节魔数识别类型，不信存储里的 contentType——历史上以
// 旧形式（裸字节 / 字符串）存下的打回照片没有 contentType，也要能当图片
// 看；伪造的 contentType、HTML / SVG 字节都不能变成可执行的页面。
import { describe, expect, it } from "vitest";

import {
  GIF_BYTES,
  HEIC_BRANDS,
  HEIF_BRANDS,
  HTML_BYTES,
  JPEG_BYTES,
  PNG_BYTES,
  PNG_SIGNATURE,
  SVG_BYTES,
  UTF8_BOM,
  WEBP_BYTES,
  ascii,
  concat,
  isobmffBytes,
  utf8,
} from "../test/photo-bytes";
import type { MaliciousCase } from "../test/malicious-inputs";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  photoResponseContentType,
  safePhotoContentType,
  sniffPhotoContentType,
} from "./photo-content-type";

const REJECTED_CONTENT_TYPES = [
  { label: "text/html（可执行页面）", value: "text/html" },
  { label: "image/svg+xml（可带脚本的图片）", value: "image/svg+xml" },
  { label: "大小写变体 IMAGE/JPEG", value: "IMAGE/JPEG" },
  { label: "带参数 image/jpeg; charset=x", value: "image/jpeg; charset=x" },
] as const;

const OCTET_STREAM = "application/octet-stream";

/** 32 个互不相同的伪随机字节：不是任何图片的魔数。 */
const RANDOM_BYTES = Uint8Array.from(
  { length: 32 },
  (_, index) => (index * 79 + 13) % 256,
);

/**
 * 非 Uint8Array 的输入（nonStrings 的「非字符串」换成「非 Uint8Array」）。
 * 数组、Uint8ClampedArray 两条放的都是完整或部分的 PNG 签名：不做类型
 * 检查、直接按下标取值的实现会把它们当成字节放过（Uint8ClampedArray
 * 的取值与 Uint8Array 逐个相同，只有 instanceof 分得开）。
 */
const NON_BYTES: readonly MaliciousCase<unknown>[] = [
  { label: "null", value: null },
  { label: "undefined", value: undefined },
  { label: "数字 42", value: 42 },
  { label: "对象 {}", value: {} },
  { label: "数组（完整 PNG 签名的 8 个字节）", value: Array.from(PNG_SIGNATURE) },
  { label: "只有一个合法字节的数组 [137]", value: [137] },
  {
    label: "字符串（PNG 签名的 8 个字节当字符）",
    value: String.fromCharCode(...PNG_SIGNATURE),
  },
  { label: "Symbol（隐式转换会抛 TypeError）", value: Symbol("evil") },
  { label: "ArrayBuffer（不是视图）", value: PNG_BYTES.buffer },
  { label: "DataView（不是 Uint8Array）", value: new DataView(PNG_BYTES.buffer) },
  { label: "Uint16Array（8 字节 PNG 签名）", value: new Uint16Array(PNG_BYTES.buffer.slice(0, 8)) },
  {
    label: "Uint8ClampedArray（PNG 字节，取值与 Uint8Array 相同）",
    value: new Uint8ClampedArray(PNG_BYTES.buffer),
  },
  { label: "Promise<Uint8Array>（没 await）", value: Promise.resolve(PNG_BYTES) },
];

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

describe("sniffPhotoContentType × 恶意输入用例集", () => {
  // 字符串类别按 UTF-8 编码成字节：控制字符、斜杠反斜杠、协议与 @、
  // 非 ASCII 近形字符、空白与超长串都不是任何图片的魔数。
  it.each(controlChars)("$label：按 UTF-8 编码后返回 undefined", ({ value }) => {
    expect(sniffPhotoContentType(utf8(value))).toBeUndefined();
  });

  it.each(slashBackslash)("$label：按 UTF-8 编码后返回 undefined", ({ value }) => {
    expect(sniffPhotoContentType(utf8(value))).toBeUndefined();
  });

  it.each(protocolAndAt)("$label：按 UTF-8 编码后返回 undefined", ({ value }) => {
    expect(sniffPhotoContentType(utf8(value))).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：按 UTF-8 编码后返回 undefined", ({ value }) => {
    expect(sniffPhotoContentType(utf8(value))).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：按 UTF-8 编码后返回 undefined", ({ value }) => {
    expect(sniffPhotoContentType(utf8(value))).toBeUndefined();
  });

  it.each(NON_BYTES)("$label：返回 undefined，不抛错", ({ value }) => {
    expect(sniffPhotoContentType(value)).toBeUndefined();
  });
});

describe("sniffPhotoContentType 魔数", () => {
  it.each([
    { label: "PNG（完整文件）", bytes: PNG_BYTES, expected: "image/png" },
    { label: "JPEG（完整文件）", bytes: JPEG_BYTES, expected: "image/jpeg" },
    { label: "WebP", bytes: WEBP_BYTES, expected: "image/webp" },
    // 刚好够判断的最少字节也要认。
    { label: "PNG（只有 8 字节签名）", bytes: PNG_BYTES.subarray(0, 8), expected: "image/png" },
    { label: "JPEG（只有 FF D8 FF）", bytes: Uint8Array.of(0xff, 0xd8, 0xff), expected: "image/jpeg" },
    { label: "WebP（只有 12 字节 RIFF/WEBP 头）", bytes: WEBP_BYTES.subarray(0, 12), expected: "image/webp" },
    // 文件大小字段（第 4-7 字节）不参与判断。
    {
      label: "WebP（RIFF 大小字段是全 FF）",
      bytes: concat(ascii("RIFF"), Uint8Array.of(0xff, 0xff, 0xff, 0xff), ascii("WEBPVP8L")),
      expected: "image/webp",
    },
  ])("$label：识别为 $expected", ({ bytes, expected }) => {
    expect(sniffPhotoContentType(bytes)).toBe(expected);
  });

  // 每个品牌各一条：品牌判断错了，已有 HEIC 照片会退回 octet-stream。
  it.each(HEIC_BRANDS)("ISO BMFF 的 major brand %s：识别为 image/heic", (brand) => {
    expect(sniffPhotoContentType(isobmffBytes(brand))).toBe("image/heic");
  });

  it.each(HEIF_BRANDS)("ISO BMFF 的 major brand %s：识别为 image/heif", (brand) => {
    expect(sniffPhotoContentType(isobmffBytes(brand))).toBe("image/heif");
  });

  it.each([
    { label: "空字节", bytes: new Uint8Array(0) },
    { label: "底层 buffer 非空、长度为 0 的视图", bytes: PNG_BYTES.subarray(PNG_BYTES.length) },
    { label: "PNG 签名缺最后 1 字节", bytes: PNG_BYTES.subarray(0, 7) },
    { label: "PNG 签名中间有 1 字节不对", bytes: concat(PNG_SIGNATURE.subarray(0, 4), Uint8Array.of(0x0a), PNG_SIGNATURE.subarray(5)) },
    { label: "JPEG 只有 FF D8 两个字节", bytes: Uint8Array.of(0xff, 0xd8) },
    { label: "JPEG 第 3 字节不是 FF", bytes: Uint8Array.of(0xff, 0xd8, 0x00) },
    { label: "RIFF 后面没有 WEBP（只有 8 字节）", bytes: WEBP_BYTES.subarray(0, 8) },
    { label: "RIFF 的 WEBP 缺最后 1 字节（共 11 字节）", bytes: WEBP_BYTES.subarray(0, 11) },
    { label: "RIFF 但不是 WEBP（WAVE 音频）", bytes: ascii("RIFF$\x00\x00\x00WAVEfmt ") },
    { label: "WEBP 不在第 8-11 字节", bytes: concat(WEBP_BYTES.subarray(0, 8), ascii("\x00WEBP")) },
    { label: "ftyp 缺 major brand（只有 8 字节）", bytes: isobmffBytes("heic").subarray(0, 8) },
    { label: "ftyp 的 major brand 缺最后 1 字节", bytes: isobmffBytes("heic").subarray(0, 11) },
    { label: "major brand 是 mp42（MP4 视频）", bytes: isobmffBytes("mp42") },
    { label: "major brand 是 isom", bytes: isobmffBytes("isom") },
    { label: "major brand 是 avif（不在白名单）", bytes: isobmffBytes("avif") },
    { label: "major brand 大小写变体 HEIC", bytes: isobmffBytes("HEIC") },
    { label: "ftyp 不在第 4-7 字节（前面是 free box）", bytes: concat(Uint8Array.of(0, 0, 0, 8), ascii("free"), isobmffBytes("heic")) },
    { label: "PNG 签名前多 1 个换行", bytes: concat(utf8("\n"), PNG_BYTES) },
    { label: "PNG 签名在 10k 个字节之后", bytes: concat(utf8("a".repeat(10_000)), PNG_BYTES) },
    { label: "随机字节", bytes: RANDOM_BYTES },
    { label: "全 0 字节", bytes: new Uint8Array(64) },
  ])("$label：返回 undefined", ({ bytes }) => {
    expect(sniffPhotoContentType(bytes)).toBeUndefined();
  });

  // 白名单外的图片与可执行页面：识别得出也不返回类型，由调用方回
  // octet-stream（GIF 不在白名单，见父票 #1369 的 decided 评论）。
  it.each([
    { label: "GIF89a", bytes: GIF_BYTES },
    { label: "GIF87a", bytes: ascii("GIF87a\x01\x00\x01\x00\x00\x00\x00;") },
    { label: "SVG", bytes: SVG_BYTES },
    { label: "带 UTF-8 BOM 的 SVG", bytes: concat(UTF8_BOM, SVG_BYTES) },
    { label: "前面有空白的 SVG", bytes: concat(utf8(" \r\n\t"), SVG_BYTES) },
    { label: "HTML", bytes: HTML_BYTES },
    { label: "带 UTF-8 BOM 的 HTML", bytes: concat(UTF8_BOM, HTML_BYTES) },
    { label: "前面有空白的 HTML", bytes: concat(utf8("\r\n  "), HTML_BYTES) },
    { label: "XHTML（当成 image/svg+xml 就是页面）", bytes: utf8('<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>') },
    { label: "BMP（BM）", bytes: ascii("BM\x00\x00\x00\x00") },
    { label: "PDF（%PDF）", bytes: ascii("%PDF-1.7\n") },
    { label: "纯文本", bytes: utf8("hello") },
  ])("$label：返回 undefined", ({ bytes }) => {
    expect(sniffPhotoContentType(bytes)).toBeUndefined();
  });

  it("类型只由开头的魔数决定：PNG 签名后面跟 HTML 也按 PNG 返回（响应另带 nosniff）", () => {
    expect(sniffPhotoContentType(concat(PNG_SIGNATURE, HTML_BYTES))).toBe("image/png");
  });

  it("Uint8Array 视图的 byteOffset 不为 0：按视图自己的字节判断，不看底层 buffer 的开头", () => {
    const padding = 5;
    const backing = new Uint8Array(padding + PNG_BYTES.length + 3).fill(0x41);
    backing.set(PNG_BYTES, padding);
    const view = backing.subarray(padding, padding + PNG_BYTES.length);

    expect(sniffPhotoContentType(view)).toBe("image/png");
    expect(sniffPhotoContentType(backing)).toBeUndefined();
  });

  it("返回值都属于白名单（与 safePhotoContentType 同一个集合）", () => {
    const sniffed = [
      PNG_BYTES,
      JPEG_BYTES,
      WEBP_BYTES,
      ...HEIC_BRANDS.map(isobmffBytes),
      ...HEIF_BRANDS.map(isobmffBytes),
    ].map((bytes) => sniffPhotoContentType(bytes));

    for (const contentType of sniffed) {
      expect(safePhotoContentType(contentType)).toBe(contentType);
    }
  });
});

describe("photoResponseContentType：存储的 contentType 与魔数", () => {
  it.each([
    { label: "没有存储值", bytes: PNG_BYTES, stored: undefined, expected: "image/png" },
    { label: "存储值与魔数相同", bytes: PNG_BYTES, stored: "image/png", expected: "image/png" },
    { label: "存储值是 image/jpeg、字节是 PNG（不一致，回魔数）", bytes: PNG_BYTES, stored: "image/jpeg", expected: "image/png" },
    { label: "存储值是 image/png、字节是 JPEG（不一致，回魔数）", bytes: JPEG_BYTES, stored: "image/png", expected: "image/jpeg" },
    { label: "存储值是 text/html", bytes: PNG_BYTES, stored: "text/html", expected: "image/png" },
    { label: "存储值是 image/svg+xml", bytes: PNG_BYTES, stored: "image/svg+xml", expected: "image/png" },
    { label: "存储值是大小写变体 IMAGE/PNG", bytes: PNG_BYTES, stored: "IMAGE/PNG", expected: "image/png" },
    { label: "存储值带参数 image/png; charset=x", bytes: PNG_BYTES, stored: "image/png; charset=x", expected: "image/png" },
    { label: "存储值不是字符串（[\"image/png\"]）", bytes: PNG_BYTES, stored: ["image/png"], expected: "image/png" },
    { label: "HEIC 字节存成 image/heif（heic / heif 同族，回存储值）", bytes: isobmffBytes("heic"), stored: "image/heif", expected: "image/heif" },
    { label: "HEIC 字节存成 image/heic", bytes: isobmffBytes("hevc"), stored: "image/heic", expected: "image/heic" },
    { label: "HEIF 字节（mif1）存成 image/heic（同族，回存储值）", bytes: isobmffBytes("mif1"), stored: "image/heic", expected: "image/heic" },
    { label: "HEIF 字节（msf1）存成 image/heif", bytes: isobmffBytes("msf1"), stored: "image/heif", expected: "image/heif" },
    { label: "HEIF 字节存成 image/png（不同族，回魔数）", bytes: isobmffBytes("heif"), stored: "image/png", expected: "image/heif" },
    { label: "HEIC 字节存成 image/webp（不同族，回魔数）", bytes: isobmffBytes("heix"), stored: "image/webp", expected: "image/heic" },
  ])("$label：回 $expected", ({ bytes, stored, expected }) => {
    expect(photoResponseContentType(bytes, stored)).toBe(expected);
  });

  // 识别不出类型时不看存储值，一律当附件下载。
  it.each([
    { label: "HTML 字节存成 image/png", bytes: HTML_BYTES, stored: "image/png" },
    { label: "HTML 字节存成 image/jpeg", bytes: HTML_BYTES, stored: "image/jpeg" },
    { label: "HTML 字节存成 image/heic", bytes: HTML_BYTES, stored: "image/heic" },
    { label: "SVG 字节存成 image/png", bytes: SVG_BYTES, stored: "image/png" },
    { label: "SVG 字节存成 image/jpeg", bytes: SVG_BYTES, stored: "image/jpeg" },
    { label: "GIF 字节存成 image/png", bytes: GIF_BYTES, stored: "image/png" },
    { label: "GIF 字节存成 image/gif", bytes: GIF_BYTES, stored: "image/gif" },
    { label: "AVIF 字节存成 image/heic", bytes: isobmffBytes("avif"), stored: "image/heic" },
    { label: "随机字节存成 image/jpeg", bytes: RANDOM_BYTES, stored: "image/jpeg" },
    { label: "空字节存成 image/png", bytes: new Uint8Array(0), stored: "image/png" },
    { label: "空字节、没有存储值", bytes: new Uint8Array(0), stored: undefined },
    { label: "随机字节、存储值是 text/html", bytes: RANDOM_BYTES, stored: "text/html" },
  ])("$label：回 application/octet-stream", ({ bytes, stored }) => {
    expect(photoResponseContentType(bytes, stored)).toBe(OCTET_STREAM);
  });
});
