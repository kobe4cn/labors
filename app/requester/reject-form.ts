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
import { collectPhotos, loadCheckedPhotos } from "../worker/evidence-form";

/** 打回 400 的字段错误码：photo 与完工证据同一套（collectPhotos）。 */
export interface RejectFieldErrors {
  reason?: "required" | "invalidCharacters" | "tooLong";
  photo?: "required" | "invalid" | "notImage" | "tooMany" | "tooLarge";
}

/**
 * intent=reject 的表单 → Core 的打回输入（#1402：photos 是对象形式的
 * 照片，字节 + 魔数识别出的 contentType，ACC-015）。reason 是 File
 * （篡改）或缺失时按空理由处理 → required，与完工证据的 note 同一约定。
 */
export async function parseRejectForm(
  fd: FormData,
): Promise<
  | {
      ok: true;
      reason: string;
      photos: { data: Uint8Array; contentType: string }[];
    }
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
  if ("error" in reasonParsed) {
    fieldErrors.reason = reasonParsed.error;
  }
  if ("error" in photos) {
    fieldErrors.photo = photos.error;
  }
  if ("error" in reasonParsed || "error" in photos) {
    return { ok: false, fieldErrors };
  }
  // 字节过魔数校验（ACC-015）：认不出图片类型（含伪装 Content-Type 的
  // 文本）整单 400，不进 Core 命令。错误码从 loadCheckedPhotos 原样透传
  //（notImage，#3254）——与字符串条目的 invalid（collectPhotos 拦下）区分，
  // 前者提示换图片文件，后者文案不变。
  const loaded = await loadCheckedPhotos(photos.files);
  if ("error" in loaded) {
    fieldErrors.photo = loaded.error;
    return { ok: false, fieldErrors };
  }
  return { ok: true, reason: reasonParsed.text, photos: loaded.photos };
}
