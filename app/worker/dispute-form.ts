// Worker 发起 Dispute 表单的解析（#1213，#430 拆 1/2）：multipart
// FormData → Commands.raiseDispute 的输入。Core 的
// validateDisputeRaiseInput 与 raiseDispute 都抛普通 Error（按类型区分
// 不出 400 / 409），路由的冲突处理会把非冲突错误原样重抛（用户看到
// 500），所以 Core 的每条校验都要在这里先挡：说明空 / 超长 / 控制
// 字符 / 孤立代理项、照片超 5 张 / 单张超 10 MB / 字符串条目。Dispute
// 允许 0 张照片（MAX_DISPUTE_PHOTOS 是上限不是下限），collectPhotos 的
// required 在这里转成空数组。失败结果只带固定错误码，不回显提交值
//（说明与照片都可能含隐私内容，调用方同样不得把表单内容写进日志）。
import { MAX_DISPUTE_PHOTOS } from "../core/dispute";
import { MAX_CLAIM_DESCRIPTION_LENGTH } from "../core/warranty-claim";
import type { LocalizedText } from "../core/ports";
import { parseStrictText } from "../form-text";
import type { Lang } from "../i18n";
import { collectPhotos, photoBytes, type UploadedPhoto } from "./evidence-form";

/** Dispute 400 的字段错误码：photo 与完工证据同一套（collectPhotos）；
 *  0 张照片合法，所以 photo 没有 required。 */
export interface DisputeFieldErrors {
  disputeStatement?: "required" | "invalidCharacters" | "tooLong";
  disputePhoto?: "invalid" | "tooMany" | "tooLarge";
}

/**
 * intent=raiseDispute 的表单 → Commands.raiseDispute 的输入。说明是
 * File（篡改）或缺失时按空说明处理 → required，与打回理由、完工说明
 * 同一约定。说明是单行文本：Core（validateClaimDescription）拒绝全部
 * C0 控制字符（含 TAB/LF/CR），用 parseStrictText 而不是 parseFreeText。
 */
export async function parseDisputeForm(
  fd: FormData,
  lang: Lang,
): Promise<
  | {
      ok: true;
      value: { statement: LocalizedText; photos: UploadedPhoto[] };
    }
  | { ok: false; fieldErrors: DisputeFieldErrors }
> {
  const fieldErrors: DisputeFieldErrors = {};
  const photos = collectPhotos(fd, "photos", MAX_DISPUTE_PHOTOS);
  const statementRaw = fd.get("statement");
  const statementParsed = parseStrictText(
    typeof statementRaw === "string" ? statementRaw : "",
    MAX_CLAIM_DESCRIPTION_LENGTH,
  );
  if ("error" in statementParsed) {
    fieldErrors.disputeStatement = statementParsed.error;
  }
  if ("error" in photos && photos.error !== "required") {
    // required = 一张都没选：Dispute 的照片是辅证，0 张合法（#657）。
    fieldErrors.disputePhoto = photos.error;
  }
  if ("error" in statementParsed || Object.keys(fieldErrors).length > 0) {
    return { ok: false, fieldErrors };
  }
  const files = "error" in photos ? [] : photos.files;
  return {
    ok: true,
    value: {
      statement: { text: statementParsed.text, lang },
      photos: await Promise.all(
        files.map(async (file) => ({ ...(await photoBytes(file)) })),
      ),
    },
  };
}
