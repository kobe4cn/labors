// Worker 身份核验提交表单的解析（#2542，身份核验 2b/14）：multipart
// FormData → IdentityVerificationStore.submit 的输入（ref 由路由存完照片
// 后补上）。所有字段的校验都在存照片之前完成，任一出错就整单拒绝，
// 路由不写记录、不存照片。证件照与自拍是隐私数据：失败结果只带固定
// 错误码（key 是 identity.form.error.<code>，#2541 预埋），绝不回显提交
// 值；调用方同样不得把表单内容打进日志。单张照片的校验写法同
// app/worker/credential-form.ts（缺失 / 超限 / 非图片三种，先拒再读字节）。
import type { IdentityDocumentType } from "../core/identity-verification";
import { safePhotoContentType } from "../core/photo-content-type";
import { parseExpiryDate } from "../operator/credential-review-form";
import { MAX_PHOTO_BYTES } from "./evidence-form";

/** 逐字段错误码；form 级（已有 pending）由路由在查记录后补上。 */
export interface IdentityFormErrors {
  documentType?: "documentTypeInvalid";
  expiresOn?: "expiresOnInvalid";
  idPhoto?: "idPhotoMissing" | "photoTooLarge" | "notImage";
  selfie?: "selfieMissing" | "photoTooLarge" | "notImage";
  form?: "alreadyPending";
}

/** 通过大小与 content-type 白名单后的一张照片。 */
export interface IdentityFormPhoto {
  data: Uint8Array;
  contentType: string;
}

export interface IdentityFormValue {
  documentType: IdentityDocumentType;
  /** YYYY-MM-DD，原样存（与 IdentityVerification.expiresOn 同口径）。 */
  expiresOn: string;
  idPhoto: IdentityFormPhoto;
  selfie: IdentityFormPhoto;
}

const DOCUMENT_TYPES: readonly IdentityDocumentType[] = ["nz_driver_licence", "passport"];

/** 证件类型：只认两个取值的整串原样匹配（不 trim、不折叠大小写）。 */
export function parseIdentityDocumentType(input: unknown): IdentityDocumentType | null {
  if (typeof input !== "string") return null;
  return DOCUMENT_TYPES.find((type) => type === input) ?? null;
}

/**
 * 证件有效期：YYYY-MM-DD 整串、真实存在且晚于今天（NZ 当地日）才合法，
 * 合法时返回原字符串。判定沿用 Operator 审核表单的 parseExpiryDate，
 * 两处口径一致。
 */
export function parseIdentityExpiresOn(input: unknown, now: Date): string | null {
  if (typeof input !== "string" || parseExpiryDate(input, now) === null) return null;
  return input;
}

type PhotoCheck =
  | { ok: true; photo: IdentityFormPhoto }
  | { ok: false; error: "missing" | "photoTooLarge" | "notImage" };

async function parsePhoto(entry: FormDataEntryValue | null): Promise<PhotoCheck> {
  // 缺字段、字符串条目、空文件都算没有照片；content-type 过
  // safePhotoContentType 白名单（#319），通过后才读字节。
  if (!(entry instanceof File) || entry.size === 0) {
    return { ok: false, error: "missing" };
  }
  if (entry.size > MAX_PHOTO_BYTES) {
    return { ok: false, error: "photoTooLarge" };
  }
  const contentType = safePhotoContentType(entry.type);
  if (contentType === undefined) {
    return { ok: false, error: "notImage" };
  }
  return { ok: true, photo: { data: new Uint8Array(await entry.arrayBuffer()), contentType } };
}

/** 解析提交表单：四个字段的错误一起收集，一次提交指出全部问题。 */
export async function parseIdentityForm(
  form: FormData,
  now: Date,
): Promise<{ ok: true; value: IdentityFormValue } | { ok: false; errors: IdentityFormErrors }> {
  const errors: IdentityFormErrors = {};
  const documentType = parseIdentityDocumentType(form.get("documentType"));
  if (documentType === null) errors.documentType = "documentTypeInvalid";
  const expiresOn = parseIdentityExpiresOn(form.get("expiresOn"), now);
  if (expiresOn === null) errors.expiresOn = "expiresOnInvalid";
  const idPhoto = await parsePhoto(form.get("idPhoto"));
  if (!idPhoto.ok) {
    errors.idPhoto = idPhoto.error === "missing" ? "idPhotoMissing" : idPhoto.error;
  }
  const selfie = await parsePhoto(form.get("selfie"));
  if (!selfie.ok) {
    errors.selfie = selfie.error === "missing" ? "selfieMissing" : selfie.error;
  }
  if (documentType === null || expiresOn === null || !idPhoto.ok || !selfie.ok) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: { documentType, expiresOn, idPhoto: idPhoto.photo, selfie: selfie.photo },
  };
}
