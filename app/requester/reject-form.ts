// Requester 打回表单的解析（#768 拆 1，原 #990）：multipart FormData →
// Core reject 命令的输入。Core 的 validateRejection 抛普通 Error，路由
// 的冲突处理会把非冲突错误原样重抛（用户看到 500），所以它的每条校验
// 都要在这里先挡住：理由空 / 超长 / 控制字符、照片 0 张 / 超上限 /
// 超大小 / 字符串条目。失败结果只带固定错误码，不回显提交值（理由与
// 照片都可能含隐私内容，调用方同样不得把表单内容写进日志）。照片字节
// 不缓存、不落本地盘，交给 Core（它自己调 PhotoStore，多实例约定）。
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { MAX_PHOTOS } from "../core/photo-limits";
import { parseStrictText } from "../form-text";
import { collectPhotos, photoBytes } from "../worker/evidence-form";

/** 打回 400 的字段错误码：photo 与完工证据同一套（collectPhotos）。 */
export interface RejectFieldErrors {
  reason?: "required" | "invalidCharacters" | "tooLong";
  photo?: "required" | "invalid" | "tooMany" | "tooLarge";
}

/**
 * intent=reject 的表单 → Core 的打回输入（photos 只给字节：Core 不收
 * contentType，见 #138 的既有行为）。reason 是 File（篡改）或缺失时按
 * 空理由处理 → required，与完工证据的 note 同一约定。
 */
export async function parseRejectForm(
  fd: FormData,
): Promise<
  | { ok: true; reason: string; photos: Uint8Array[] }
  | { ok: false; fieldErrors: RejectFieldErrors }
> {
  const fieldErrors: RejectFieldErrors = {};
  const photos = collectPhotos(fd, "photos", MAX_PHOTOS);
  // 理由是单行文本：Core 拒绝 TAB/LF/CR（validateRejection），用
  // parseStrictText 而不是 parseFreeText。
  const reasonRaw = fd.get("reason");
  const reasonParsed = parseStrictText(
    typeof reasonRaw === "string" ? reasonRaw : "",
    MAX_REJECTION_REASON_LENGTH,
  );
  let reason: string | undefined;
  if ("error" in reasonParsed) {
    fieldErrors.reason = reasonParsed.error;
  } else {
    reason = reasonParsed.text;
  }
  let photoFiles: File[] | undefined;
  if ("error" in photos) {
    fieldErrors.photo = photos.error;
  } else {
    photoFiles = photos.files;
  }
  if (Object.keys(fieldErrors).length > 0) {
    return { ok: false, fieldErrors };
  }
  const loaded = await Promise.all(
    photoFiles!.map(async (file) => (await photoBytes(file)).data),
  );
  return { ok: true, reason: reason!, photos: loaded };
}
