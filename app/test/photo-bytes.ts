// 共用的照片字节样本（#1401）：魔数识别（app/core/photo-content-type.ts）
// 的单元测试和 /photos/:ref 的路由测试用同一批字节，不在两个测试文件里
// 各抄一份。PNG / JPEG 是真能解码的 1×1 图（与 e2e/support/flow.ts 的
// 占位图同一张）；WebP / HEIC / HEIF 只有文件头——识别只看开头的字节，
// 样本不需要能解码。文件名不带 .test：vitest 的 include 和门槛的
// testFile 正则都按 *.test.* / *.spec.* 识别测试文件，这个文件只是被
// 测试文件 import（同 malicious-inputs.ts）。返回类型都标成
// Uint8Array<ArrayBuffer>：夹具要能直接进 new File([...])（BlobPart 只收
// ArrayBuffer 视图），TextEncoder.encode 这类 API 的默认泛型是
// ArrayBufferLike，不标会在每个测试文件里各报一遍。
function ascii(text: string): Uint8Array<ArrayBuffer> {
  // 只给文件头里的 ASCII 标记用；非 ASCII 的文本走 utf8()。
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
  // TextEncoder.encode 的默认泛型是 ArrayBufferLike：复制一份拿到自己的
  // ArrayBuffer（夹具都是小字节串，复制无所谓）。
  return Uint8Array.from(new TextEncoder().encode(text));
}

function base64(encoded: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/** 1×1 灰色 PNG（完整文件）。 */
export const PNG_BYTES = base64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==",
);

/** PNG 的 8 字节签名。 */
export const PNG_SIGNATURE = PNG_BYTES.subarray(0, 8);

/** 1×1 灰色 JPEG（完整文件）。 */
export const JPEG_BYTES = base64(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AH//Z",
);

/** WebP 文件头：RIFF + 文件大小 + WEBP + VP8 块头（共 20 字节）。 */
export const WEBP_BYTES = concat(
  ascii("RIFF"),
  Uint8Array.of(0x1a, 0x00, 0x00, 0x00),
  ascii("WEBP"),
  ascii("VP8 "),
  Uint8Array.of(0x0d, 0x00, 0x00, 0x00),
);

/**
 * ISO BMFF（HEIC / HEIF 的容器）的文件头：ftyp box（大小 24）+ major
 * brand + minor version + compatible brands。
 */
export function isobmffBytes(majorBrand: string): Uint8Array<ArrayBuffer> {
  // brand 是定长 4 字节：多写的字符会溢出到 minor version，样本就不对了。
  if (!/^[0-9a-z ]{4}$/i.test(majorBrand)) {
    throw new Error(`isobmffBytes：major brand 必须是 4 个 ASCII 字符：${majorBrand}`);
  }
  return concat(
    Uint8Array.of(0x00, 0x00, 0x00, 0x18),
    ascii("ftyp"),
    ascii(majorBrand),
    Uint8Array.of(0x00, 0x00, 0x00, 0x00),
    ascii("mif1heic"),
  );
}

/** HEIC 的 major brand（iPhone / 多数编码器）。 */
export const HEIC_BRANDS = [
  "heic",
  "heix",
  "heim",
  "heis",
  "hevc",
  "hevx",
] as const;

/** HEIF 的 major brand。 */
export const HEIF_BRANDS = ["mif1", "msf1", "heif"] as const;

/** 1×1 透明 GIF（完整文件）：不在白名单里。 */
export const GIF_BYTES = base64(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
);

/** HTML 页面字节：当成页面渲染就是同源存储型 XSS。 */
export const HTML_BYTES = utf8(
  '<!DOCTYPE html>\n<html><body><script>alert(document.domain)</script></body></html>',
);

/** SVG 字节：可携带脚本。 */
export const SVG_BYTES = utf8(
  '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script>alert(document.domain)</script></svg>',
);

/** UTF-8 的 BOM：浏览器会跳过它再认后面的标记。 */
export const UTF8_BOM = Uint8Array.of(0xef, 0xbb, 0xbf);

export { ascii, base64, concat, utf8 };
