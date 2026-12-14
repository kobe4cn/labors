import type { PhotoUpload } from "./marketplace/context";

/**
 * 照片的张数上限：#49 decided 第 3 条定 10 张，#138 分诊评论沿用同一
 * 取值——Requester 打回、Worker 提交 Completion Evidence 与表单层
 * （app/worker/evidence-form.ts 再导出）共用这一个常量，不各写一份。
 * Check-in（beforePhotos）在 Core 层尚无上限，不在 #138 范围内。
 */
export const MAX_PHOTOS = 10;

/**
 * 校验完工证据的 photos 输入（外部输入，#138）：必须是数组，元素是
 * PhotoUpload——Uint8Array、string（旧形式），或 data 为 Uint8Array 的
 * 对象（worker 路由的实际形状，contentType / capturedAt 由 put 白名单
 * 与拍摄时间窗口另行核对）——且张数不超过 MAX_PHOTOS。失败抛普通
 * Error（与 #102 的打回元素校验一致）：表单层已按 MAX_PHOTOS 报
 * tooMany，只有伪造请求才会走到这层。调用方在抛错前不得产生任何
 * 副作用（不上传照片、不推进状态）。
 */
export function validateCompletionPhotos(photos: unknown): void {
  if (!Array.isArray(photos)) {
    throw new Error("completion photos must be an array");
  }
  if (photos.length > MAX_PHOTOS) {
    throw new Error(
      `completion photos must not exceed ${MAX_PHOTOS} photos`,
    );
  }
  if (photos.some((photo) => !isPhotoUpload(photo))) {
    throw new Error("completion photos must contain only photo payloads");
  }
}

/** 照片载荷的形状（#657 起导出共用）：完工证据、Dispute 说明与打回的
 * 照片校验是同一种检查，只判形状各写一份会漂移（「同一种校验全仓只有
 * 一份」）。 */
export function isPhotoUpload(photo: unknown): photo is PhotoUpload {
  if (photo instanceof Uint8Array || typeof photo === "string") {
    return true;
  }
  if (typeof photo !== "object" || photo === null) {
    return false;
  }
  return (photo as { data?: unknown }).data instanceof Uint8Array;
}
