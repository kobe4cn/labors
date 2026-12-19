// 发布请求的照片字段解析（#2301，#2265 拆 2/2）：从 multipart 表单取出
// photos 的文件交给 publishJob，类型校验与存储在 Core（#2300 的
// validateJobPhotos 按字节魔数整批校验）。这里只判形状、张数与大小；
// contentType 是客户端 File.type 直通的未校验输入，Core 嗅探后覆盖，
// 这里不过滤。
import {
  MAX_JOB_PHOTO_BYTES,
  type JobPhotoRejectedCode,
} from "../core/job-photos";
import { JOB_PHOTO_LIMIT } from "../core/ports/job";

/** 一张发布照片：字节与客户端报的类型（Core 按魔数重新判定，不信任它）。 */
export interface JobPhotoFormPhoto {
  data: Uint8Array;
  contentType: string;
}

export type CollectedJobPhotos =
  | { photos: JobPhotoFormPhoto[] }
  | { error: JobPhotoRejectedCode };

/**
 * 发布请求里的 photos 字段：没选文件时浏览器会提交一个 name === ""、
 * size 0 的空 File，跳过（照常发布）；name 非空的 0 字节文件是用户真选
 * 了空文件，拒 photoEmpty；任何非 File 值（包括空串 ""——FormData 把
 * 非 Blob 值转成字符串）都是篡改的请求体，拒 photosInvalid，不能当成
 * 「没选」。张数超过 JOB_PHOTO_LIMIT 拒 tooManyPhotos、单张超过
 * MAX_JOB_PHOTO_BYTES 拒 photoTooLarge，两项都在读字节之前判断（口径
 * 同 Core：先张数后大小），超大请求不先读进内存。类型不在这里判断：
 * HEIC / GIF / 谎报 contentType 的文件放行给 Core，由魔数整单拒绝。
 */
export async function collectJobPhotos(
  form: FormData,
): Promise<CollectedJobPhotos> {
  const files: File[] = [];
  for (const entry of form.getAll("photos")) {
    if (!(entry instanceof File)) {
      return { error: "photosInvalid" };
    }
    if (entry.name === "" && entry.size === 0) {
      continue;
    }
    if (entry.size === 0) {
      return { error: "photoEmpty" };
    }
    files.push(entry);
  }
  if (files.length > JOB_PHOTO_LIMIT) {
    return { error: "tooManyPhotos" };
  }
  if (files.some((file) => file.size > MAX_JOB_PHOTO_BYTES)) {
    return { error: "photoTooLarge" };
  }
  const photos: JobPhotoFormPhoto[] = [];
  for (const file of files) {
    photos.push({
      data: new Uint8Array(await file.arrayBuffer()),
      contentType: file.type,
    });
  }
  return { photos };
}
