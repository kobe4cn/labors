// Worker 身份核验提交表单的解析（#2542，身份核验 2b/14；工作权利字段
// #2753）：multipart FormData → IdentityVerificationStore.submit 的输入
// （ref 由路由存完照片后补上）。所有字段的校验都在存照片之前完成，任一
// 出错就整单拒绝，路由不写记录、不存照片。证件照、自拍与工作权利证明
// 是隐私数据：失败结果只带固定错误码（key 是 identity.form.error.<code>，
// #2541 预埋），绝不回显提交值；调用方同样不得把表单内容打进日志。单张
// 照片的校验写法同 app/worker/credential-form.ts（缺失 / 超限 / 非图片
// 三种，先按大小拒再读字节；类型按字节魔数判定，#3321）。
import type {
  IdentityDocumentType,
  PassportCountry,
  WorkRightsType,
} from "../core/identity-verification";
import { WORK_RIGHTS_TYPES } from "../core/identity-verification";
import { sniffPhotoContentType } from "../core/photo-content-type";
import { parseExpiryDate } from "../operator/credential-review-form";
import { MAX_PHOTO_BYTES } from "./evidence-form";

/** 逐字段错误码；form 级（已有 pending）由路由在查记录后补上。 */
export interface IdentityFormErrors {
  documentType?: "documentTypeInvalid";
  expiresOn?: "expiresOnInvalid";
  /** 护照签发国：只在校验证件类型为护照时出现（其他证件忽略该字段）。 */
  passportCountry?: "passportCountryInvalid";
  /** 工作权利类型：other_visa 是「暂不支持」的业务拒绝，不是恶意输入。 */
  workRightsType?: "workRightsTypeInvalid" | "workRightsTypeUnsupported";
  idPhoto?: "idPhotoMissing" | "photoTooLarge" | "notImage";
  selfie?: "selfieMissing" | "photoTooLarge" | "notImage";
  workRightsProof?: "workRightsProofMissing" | "photoTooLarge" | "notImage";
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
  /** 声明的工作权利类型（#2753，提交必选）。 */
  workRightsType: WorkRightsType;
  /** 护照签发国；只有护照件带（其他证件的提交页不问，传了也忽略）。 */
  passportCountry?: PassportCountry;
  /** 工作权利证明；免交时（新西兰 / 澳大利亚护照加公民）不带。 */
  workRightsProof?: IdentityFormPhoto;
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
 * 表单专用的第四个选项：其他签证（学生签证、指定雇主工签等）。首发
 * 不放行（ADR 0023），提交被拒（workRightsTypeUnsupported），只靠它
 * 显示「暂不支持」的说明。
 */
export type WorkRightsTypeOption = WorkRightsType | "other_visa";
const OTHER_VISA = "other_visa";

/** 工作权利类型：core 的三个白名单值加表单专用的 other_visa（整串原样匹配）。 */
export function parseWorkRightsType(input: unknown): WorkRightsTypeOption | null {
  if (typeof input !== "string") return null;
  if (input === OTHER_VISA) return OTHER_VISA;
  return WORK_RIGHTS_TYPES.find((type) => type === input) ?? null;
}

/** 护照签发国白名单（#2750 decided 第 1 条；core 没有常量，放这里）。 */
const PASSPORT_COUNTRIES: readonly PassportCountry[] = ["nz", "au", "other"];

/** 护照签发国：只认三个取值的整串原样匹配（不 trim、不折叠大小写）。 */
export function parsePassportCountry(input: unknown): PassportCountry | null {
  if (typeof input !== "string") return null;
  return PASSPORT_COUNTRIES.find((country) => country === input) ?? null;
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
  // 缺字段、字符串条目、空文件都算没有照片；先按大小拒，再读字节。
  // 类型只看字节魔数（#3321，同 loadCheckedPhotos）：客户端声明的 MIME
  // 可以伪造，不作判定依据；存储用嗅探出的类型。
  if (!(entry instanceof File) || entry.size === 0) {
    return { ok: false, error: "missing" };
  }
  if (entry.size > MAX_PHOTO_BYTES) {
    return { ok: false, error: "photoTooLarge" };
  }
  const data = new Uint8Array(await entry.arrayBuffer());
  const contentType = sniffPhotoContentType(data);
  if (contentType === undefined) {
    return { ok: false, error: "notImage" };
  }
  return { ok: true, photo: { data, contentType } };
}

/** 解析提交表单：各字段的错误一起收集，一次提交指出全部问题。 */
export async function parseIdentityForm(
  form: FormData,
  now: Date,
): Promise<{ ok: true; value: IdentityFormValue } | { ok: false; errors: IdentityFormErrors }> {
  const errors: IdentityFormErrors = {};
  const documentType = parseIdentityDocumentType(form.get("documentType"));
  if (documentType === null) errors.documentType = "documentTypeInvalid";
  const expiresOn = parseIdentityExpiresOn(form.get("expiresOn"), now);
  if (expiresOn === null) errors.expiresOn = "expiresOnInvalid";
  // 工作权利类型提交必选（#2753）：空 / 白名单外 → invalid，other_visa
  // → unsupported（业务上暂不放行，ADR 0023）。
  const workRightsType = parseWorkRightsType(form.get("workRightsType"));
  if (workRightsType === null) {
    errors.workRightsType = "workRightsTypeInvalid";
  } else if (workRightsType === "other_visa") {
    errors.workRightsType = "workRightsTypeUnsupported";
  }
  // 签发国只在护照件上必填；证件不是护照时整个字段忽略（不校验、不存）。
  let passportCountry: PassportCountry | undefined;
  if (documentType === "passport") {
    const country = parsePassportCountry(form.get("passportCountry"));
    if (country === null) {
      errors.passportCountry = "passportCountryInvalid";
    } else {
      passportCountry = country;
    }
  }
  const idPhoto = await parsePhoto(form.get("idPhoto"));
  if (!idPhoto.ok) {
    errors.idPhoto = idPhoto.error === "missing" ? "idPhotoMissing" : idPhoto.error;
  }
  const selfie = await parsePhoto(form.get("selfie"));
  if (!selfie.ok) {
    errors.selfie = selfie.error === "missing" ? "selfieMissing" : selfie.error;
  }
  const workRightsProof = await parsePhoto(form.get("workRightsProof"));
  // 免交证明只此一种（#2750 decided 第 2 条）：新西兰 / 澳大利亚护照 +
  // 公民。其余情况（含驾照加公民、其他国家护照）都必须交一份公民证明
  // 或 eVisa；免交时没传不算错，传了仍按大小 / 类型校验。
  const proofExempt =
    documentType === "passport" &&
    (passportCountry === "nz" || passportCountry === "au") &&
    workRightsType === "citizen";
  if (!workRightsProof.ok && !(proofExempt && workRightsProof.error === "missing")) {
    errors.workRightsProof =
      workRightsProof.error === "missing" ? "workRightsProofMissing" : workRightsProof.error;
  }
  if (
    documentType === null ||
    expiresOn === null ||
    workRightsType === null ||
    workRightsType === "other_visa" ||
    (documentType === "passport" && passportCountry === undefined) ||
    !idPhoto.ok ||
    !selfie.ok ||
    (!proofExempt && !workRightsProof.ok)
  ) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      documentType,
      expiresOn,
      workRightsType,
      ...(passportCountry === undefined ? {} : { passportCountry }),
      ...(workRightsProof.ok ? { workRightsProof: workRightsProof.photo } : {}),
      idPhoto: idPhoto.photo,
      selfie: selfie.photo,
    },
  };
}
