// Job 发布照片的校验（#2300，#2265 拆 1/2）：publishJob 的 photos 是未
// 校验的外部输入（HTTP 表单直通），在任何写入之前按字节魔数整批校验，
// 不合法时整单拒绝。类型只信文件头、不听客户端报的 contentType（同
// photo-content-type.ts 的口径）。发布页的文件控件、表单解析与错误回显
// 由下一张子票接上（见 #2265 的 ## Split into）。
import { sniffPhotoContentType } from "./photo-content-type";
import { isPhotoUpload } from "./photo-limits";
import { JOB_PHOTO_LIMIT } from "./ports/job";
import { PublishJobRejectedError } from "./publish-job-rejected";

/**
 * 单张 Job 照片的字节上限：与 app/worker/evidence-form.ts 的
 * MAX_PHOTO_BYTES 同值（签到 / 完工照片的表单层上限）。Core 不能反向
 * 引用 worker（worker 依赖 core），两边各留一份常量，改的时候要同步。
 */
export const MAX_JOB_PHOTO_BYTES = 10 * 1024 * 1024;

/**
 * Job 照片收的类型（#1492 评论 Q4）：只有 JPEG / PNG / WebP。不收
 * photo-content-type.ts 的 HEIC / HEIF——那份白名单还服务 Worker 的
 * 证据照片（iPhone 直传），Job 照片不沿用；实际放行由魔数判定，这里
 * 只用于把 sniffPhotoContentType 认出的 heic / heif 挡回 photoTypeInvalid。
 */
export const JOB_PHOTO_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

/**
 * publishJob 因照片不合规拒绝发布的错误码（#2300）：抛
 * PublishJobRejectedError（field 是 photos），定义在本模块（校验与码
 * 同处）、并进 publish-job-rejected.ts 的 PublishJobRejectedCode——
 * PUBLISH_REJECT_MESSAGES 要为每个码给文案。
 */
export type JobPhotoRejectedCode =
  | "photosInvalid"
  | "tooManyPhotos"
  | "photoTypeInvalid"
  | "photoEmpty"
  | "photoTooLarge";

/** 校验通过的单张照片：字节与嗅探出的类型（publishJob 的 put 用）。 */
export interface ValidatedJobPhoto {
  data: Uint8Array;
  contentType: string;
}

/**
 * 校验 publishJob 的 photos 输入（外部输入，#2300）：undefined 与空
 * 数组返回空数组（照常发布，不写 PhotoStore）；其余必须是数组、元素
 * 只收字节数据（Uint8Array 或 data 为 Uint8Array 的对象——isPhotoUpload
 * 会放行旧形式的字符串，这里先按字节数据的形状判，字符串拒），每张
 * 0 字节、超过 MAX_JOB_PHOTO_BYTES、魔数不是 JPEG / PNG / WebP 都整单
 * 拒绝。纯函数、无副作用：publishJob 在任何写入（落库、put、建
 * PaymentIntent）之前调用它，被拒的输入不产生任何痕迹。
 */
export function validateJobPhotos(photos: unknown): ValidatedJobPhoto[] {
  if (photos === undefined) {
    return [];
  }
  if (!Array.isArray(photos)) {
    throw new PublishJobRejectedError("photos", "photosInvalid");
  }
  // length 只读一次、按下标逐个取、结果放进新建的数组（#2312 代理验收）：
  // map 会跳过稀疏数组的空洞（[ , ] 原样通过、长度 > 0），还会按调用方
  // 数组的 Symbol.species 造返回值；下标读取让空洞读成 undefined 被挡成
  // photosInvalid，返回值也只含校验过的元素。
  const count = photos.length;
  if (count > JOB_PHOTO_LIMIT) {
    throw new PublishJobRejectedError("photos", "tooManyPhotos");
  }
  const validated: ValidatedJobPhoto[] = [];
  for (let index = 0; index < count; index += 1) {
    validated.push(validatedJobPhoto(photos[index]));
  }
  return validated;
}

/** 单张的形状、字节数与魔数检查（口径见 validateJobPhotos）。 */
function validatedJobPhoto(photo: unknown): ValidatedJobPhoto {
  if (!isPhotoUpload(photo) || typeof photo === "string") {
    throw new PublishJobRejectedError("photos", "photosInvalid");
  }
  const data = photo instanceof Uint8Array ? photo : photo.data;
  if (data.length === 0) {
    throw new PublishJobRejectedError("photos", "photoEmpty");
  }
  if (data.length > MAX_JOB_PHOTO_BYTES) {
    throw new PublishJobRejectedError("photos", "photoTooLarge");
  }
  const contentType = sniffPhotoContentType(data);
  if (contentType === undefined || !JOB_PHOTO_CONTENT_TYPES.has(contentType)) {
    throw new PublishJobRejectedError("photos", "photoTypeInvalid");
  }
  return { data, contentType };
}
