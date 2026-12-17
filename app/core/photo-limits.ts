import type { PhotoUpload } from "./marketplace/context";

/**
 * 照片的张数上限：#49 decided 第 3 条定 10 张，#138 分诊评论沿用同一
 * 取值——Requester 打回、Worker 提交 Completion Evidence、Check-in 的
 * Before Photo（#1404 起）与表单层（app/worker/evidence-form.ts 再导出）
 * 共用这一个常量，不各写一份。
 */
export const MAX_PHOTOS = 10;

/**
 * 照片的张数默认下限（#405）：Job 没有 Category 快照的旧数据按这个值
 * 检查完工张数，预置 Category 的 minPhotos 也用它——GLOSSARY
 * 「Category」词条写的就是默认 2 张。上限走上面的 MAX_PHOTOS，不共用。
 * 迁移 0007 把预置写进 categories 表时按 SQL 写死，不引用本常量。
 */
export const DEFAULT_MIN_PHOTOS = 2;

/**
 * 张数与形状的共用检查（#138 完工、#1404 签到同一规则）：必须是数组，
 * 元素是 PhotoUpload——Uint8Array、string（旧形式），或 data 为
 * Uint8Array 的对象（worker 路由的实际形状，contentType / capturedAt 由
 * put 白名单与拍摄时间窗口另行核对）——且张数不超过 MAX_PHOTOS。失败
 * 抛普通 Error（与 #102 的打回元素校验一致），message 用传入的 label
 * 作前缀（完工的文案与既有行为保持一字不改）；表单层已按 MAX_PHOTOS
 * 报 tooMany，只有伪造请求才会走到这层。调用方在抛错前不得产生任何
 * 副作用（不上传照片、不推进状态）。
 */
function validatePhotoCount(photos: unknown, label: "before" | "completion"): void {
  if (!Array.isArray(photos)) {
    throw new Error(`${label} photos must be an array`);
  }
  if (photos.length > MAX_PHOTOS) {
    throw new Error(`${label} photos must not exceed ${MAX_PHOTOS} photos`);
  }
  if (photos.some((photo) => !isPhotoUpload(photo))) {
    throw new Error(`${label} photos must contain only photo payloads`);
  }
}

/** 校验完工证据的 photos 输入（外部输入，#138）。 */
export function validateCompletionPhotos(photos: unknown): void {
  validatePhotoCount(photos, "completion");
}

/**
 * 校验 Check-in 的 Before Photo 输入（外部输入，#1404）：上限与完工
 * 同一个 MAX_PHOTOS，message 前缀区分来源。
 */
export function validateBeforePhotos(photos: unknown): void {
  validatePhotoCount(photos, "before");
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
