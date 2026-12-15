/**
 * 照片 ref 的形状：randomUUID() 的小写 36 位 UUID。
 * ref 直接当对象存储的 Key 用，读取路由（app/routes/photos.tsx）也复用它
 * 校验用户传来的 ref：先过这道校验再发请求，把路径穿越挡在存储之外。
 */
const PHOTO_REF_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isValidPhotoRef(ref: unknown): boolean {
  // 先判类型再跑正则：RegExp.test 会把 [uuid] 这样的数组强转成字符串
  // 放行，对 Symbol 直接抛 TypeError。
  return typeof ref === "string" && PHOTO_REF_PATTERN.test(ref);
}
