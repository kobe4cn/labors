// Worker Credential 申请表单的解析（#621，Credential 4b/11）：multipart
// FormData → Core applyForCredential 的输入。定位：照片相关的拒绝必须
// 在调 Core 之前完成——「不是图片类型」Core 不拒（safePhotoContentType
// 返回 undefined 时照片照存），放在表单层挡，否则照片已经存了；执照号
// 先过 parseLicenceNumber，让执照号错误与照片错误能同时显示；typeId 只
// 原样带出，合法性由 Core 判（解析层不查库），所以它的错误要等执照号
// 和照片都通过之后的那次提交才会显示（#730：下拉框里选不到非法类型，
// 不改实现）。执照号与照片是隐私数据：失败结果只带固定错误码，绝不带
// 原始值；调用方同样不得把表单内容打进日志。单张照片的写法参照
// app/worker/evidence-form.ts 的 collectPhotos / loadCheckedPhotos（那边
// 是多张 + capturedAt，不共用）。
import { parseLicenceNumber } from "../core/credential";
import { safePhotoContentType } from "../core/photo-content-type";
import { MAX_PHOTO_BYTES } from "./evidence-form";

/**
 * 逐字段错误码（值只放错误码，不拼提交值——隐私；文案在字典里）。
 * typeId 的错误来自 Core 的 CredentialApplyRejectedError（路由 action
 * 按 code 映射进来），解析层不放行任何 typeId。
 */
export interface CredentialFormErrors {
  typeId?: "typeUnknown" | "typeInactive";
  licenceNumber?: "licenceInvalid";
  photo?: "photoMissing" | "photoTooLarge" | "photoNotImage";
  form?: "duplicatePending";
}

/** 解析成功的申请输入：typeId 原样（unknown）交给 Core 判类型。 */
export interface CredentialFormValue {
  typeId: unknown;
  licenceNumber: string;
  photo: { data: Uint8Array; contentType: string };
}

/**
 * 解析申请表单：执照号与照片的错误在表单层一起收集，任一出错就直接
 * 返回、不调 Core；typeId 只原样带出，合法性由 Core 的
 * applyForCredential 判断，所以资质类型的错误要等执照号和照片都通过
 * 之后的那次提交才会显示（不是一次提交指出全部问题；下拉框里本来就
 * 选不到非法类型，不改实现，#730）。照片在通过大小与 content-type
 * 白名单后才读字节。
 */
export async function parseCredentialForm(
  form: FormData,
): Promise<
  { ok: true; value: CredentialFormValue } | { ok: false; errors: CredentialFormErrors }
> {
  const errors: CredentialFormErrors = {};
  const licenceNumber = parseLicenceNumber(form.get("licenceNumber"));
  if (licenceNumber === null) {
    errors.licenceNumber = "licenceInvalid";
  }
  // 没有照片（缺字段、字符串条目、空文件）与超限都先拒，不读字节；
  // content-type 过 safePhotoContentType 白名单（#319），直通返回值。
  const entry = form.get("photo");
  let photo: CredentialFormValue["photo"] | undefined;
  if (!(entry instanceof File) || entry.size === 0) {
    errors.photo = "photoMissing";
  } else if (entry.size > MAX_PHOTO_BYTES) {
    errors.photo = "photoTooLarge";
  } else {
    const contentType = safePhotoContentType(entry.type);
    if (contentType === undefined) {
      errors.photo = "photoNotImage";
    } else {
      photo = {
        data: new Uint8Array(await entry.arrayBuffer()),
        contentType,
      };
    }
  }
  if (licenceNumber === null || photo === undefined) {
    return { ok: false, errors };
  }
  return { ok: true, value: { typeId: form.get("typeId"), licenceNumber, photo } };
}
