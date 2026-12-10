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
