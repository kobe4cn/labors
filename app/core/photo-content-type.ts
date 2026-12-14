// 照片 contentType 白名单（#319）：contentType 来自客户端的 File.type，
// 是未校验的外部输入，不能原样回放（text/html 会变成同源存储型 XSS，
// SVG 可携带脚本）。写入（put）与读回（/photos/:ref 响应头）都过这一份
// 白名单：只认完全相同的小写字符串，大小写变体、带参数、非字符串一律
// 返回 undefined，由调用方回退 application/octet-stream。
const PHOTO_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
]);

/**
 * 放行白名单内的图片类型（#319）：返回原字符串；其余一切输入（含
 * text/html、image/svg+xml、IMAGE/JPEG、image/jpeg; charset=x）返回
 * undefined。Core 与路由共用，同一种校验全仓只此一份。
 */
export function safePhotoContentType(value: unknown): string | undefined {
  return typeof value === "string" && PHOTO_CONTENT_TYPES.has(value)
    ? value
    : undefined;
}

// 魔数（#1369 拆 1/2）：响应头的类型只看字节，不信存储里的 contentType，
// 也不看文件名 / ref 的扩展名。两头都靠它：历史打回照片（#1402 之前）
// 和旧形式的照片写入时不带 contentType，按魔数才认得出类型；反过来，
// 伪造成 image/png 的 HTML / SVG 字节没有图片的魔数，只能当附件下载。
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const RIFF_SIGNATURE = ascii("RIFF");
const WEBP_SIGNATURE = ascii("WEBP");
const FTYP_SIGNATURE = ascii("ftyp");
// ISO BMFF（HEIC / HEIF 的容器）：第 4-7 字节是 ftyp，第 8-11 字节是
// major brand。只有这两组 brand 在白名单里；avif、mp42 一律不认。
const HEIC_BRANDS = ["heic", "heix", "heim", "heis", "hevc", "hevx"].map(ascii);
const HEIF_BRANDS = ["mif1", "msf1", "heif"].map(ascii);

/** 文件头里的 ASCII 标记转成字节（只给上面几个常量用，都是 ASCII）。 */
function ascii(text: string): number[] {
  return Array.from(text, (char) => char.charCodeAt(0));
}

/** data 从 offset 起的字节与 signature 逐个相同；data 不够长即不同。 */
function matchesAt(
  data: Uint8Array,
  offset: number,
  signature: readonly number[],
): boolean {
  if (data.length < offset + signature.length) {
    return false;
  }
  return signature.every((byte, index) => data[offset + index] === byte);
}

/**
 * 按字节魔数识别图片类型（#1369 拆 1/2）：PNG、JPEG、WebP、HEIC / HEIF
 * 返回白名单里的类型；其余一切输入——白名单外的图片（GIF）、HTML /
 * SVG、空字节、魔数不完整或不在开头、非 Uint8Array——返回 undefined，
 * 由调用方回退 application/octet-stream。纯函数、无状态，只看字节：
 * 不读文件名、ref 或别的来源。
 */
export function sniffPhotoContentType(data: unknown): string | undefined {
  if (!(data instanceof Uint8Array)) {
    return undefined;
  }
  if (matchesAt(data, 0, PNG_SIGNATURE)) {
    return "image/png";
  }
  if (matchesAt(data, 0, JPEG_SIGNATURE)) {
    return "image/jpeg";
  }
  if (matchesAt(data, 0, RIFF_SIGNATURE) && matchesAt(data, 8, WEBP_SIGNATURE)) {
    return "image/webp";
  }
  if (matchesAt(data, 4, FTYP_SIGNATURE)) {
    if (HEIC_BRANDS.some((brand) => matchesAt(data, 8, brand))) {
      return "image/heic";
    }
    if (HEIF_BRANDS.some((brand) => matchesAt(data, 8, brand))) {
      return "image/heif";
    }
  }
  return undefined;
}

// HEIC 与 HEIF 是同一种容器的两种叫法：存储值与魔数在这一族里互换，
// 浏览器照样按图片解码，所以保留存储值。
const HEIF_FAMILY: ReadonlySet<string> = new Set(["image/heic", "image/heif"]);

/**
 * /photos/:ref 响应头的 Content-Type（#1369 拆 1/2），以魔数为准：
 * - 识别不出类型 → application/octet-stream。不看存储值：没有图片魔数
 *   的字节不能当图片返回，存储值可能是伪造成的；
 * - 存储值在白名单内且与魔数相同，或同属 heic / heif 一族 → 原样返回
 *   存储值；
 * - 其余（存储值缺失、不在白名单、与魔数不一致）→ 返回魔数识别的类型。
 */
export function photoResponseContentType(
  data: Uint8Array,
  stored: unknown,
): string {
  const sniffed = sniffPhotoContentType(data);
  if (sniffed === undefined) {
    return "application/octet-stream";
  }
  const storedType = safePhotoContentType(stored);
  if (storedType === undefined) {
    return sniffed;
  }
  if (
    storedType === sniffed ||
    (HEIF_FAMILY.has(storedType) && HEIF_FAMILY.has(sniffed))
  ) {
    return storedType;
  }
  return sniffed;
}
