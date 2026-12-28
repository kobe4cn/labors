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
import { parseFreeText, type TextErrorCode } from "../form-text";
import type { Lang } from "../i18n";
import { collectPhotos, loadCheckedPhotos, type UploadedPhoto } from "./evidence-form";

/** Dispute 400 的字段错误码：photo 与完工证据同一套（collectPhotos）；
 *  0 张照片合法，所以 photo 没有 required。 */
export interface DisputeFieldErrors {
  disputeStatement?: "required" | "invalidCharacters" | "tooLong";
  disputePhoto?: "invalid" | "notImage" | "tooMany" | "tooLarge";
}

/**
 * Dispute 说明的文本判定，与 Core 的 validateDisputeStatement 同一套
 * 规则（#1328 / #1374：说明可以分行写）：
 * 1. CRLF 和单独的 CR 先归一成 LF。浏览器提交 textarea 时换行一律是
 *    CRLF，而长度按 UTF-16 码元计：不归一的话正好 500 个码元的说明会
 *    多出换行的个数，被判超长。入库值就是这个归一后的文本。
 * 2. parseFreeText：换行保留（LF 不再算控制字符），首尾空白 trim 掉。
 * 3. parseFreeText 连 TAB 一起放行，但 Dispute 说明只放开换行：TAB
 *    照旧拒（#1328 decided）。不在这里挡，它会穿过表单层、在 Core 抛
 *    普通 Error（用户看到 500）。
 */
export function parseDisputeStatementText(
  raw: FormDataEntryValue | null,
): { text: string } | { error: TextErrorCode } {
  const statement =
    typeof raw === "string" ? raw.replace(/\r\n?/g, "\n") : "";
  const parsed = parseFreeText(statement, MAX_CLAIM_DESCRIPTION_LENGTH);
  if ("error" in parsed) {
    return parsed;
  }
  // 按 trim 前的文本判：首尾的 TAB 会被 parseFreeText trim 掉，不能就此
  // 放过去。parseFreeText 已通过，说明不是空白，含 TAB 就是唯一的错。
  return statement.includes("\t") ? { error: "invalidCharacters" } : parsed;
}

/** No-show 申诉 400 的字段错误码（#2622）：只收说明，没有照片字段。 */
export interface NoShowAppealFieldErrors {
  noShowAppealStatement?: "required" | "invalidCharacters" | "tooLong";
}

/**
 * intent=raiseNoShowAppeal 的表单 → Commands.raiseNoShowAppeal 的输入
 * （#2622）：只收说明、不收照片（#2619 的申诉不带辅证照片）。说明的
 * 文本规则与 Dispute 发起同一套（parseDisputeStatementText：可以分行
 * 写、TAB 照旧拒），字段名不同（noShowAppealStatement）。失败结果只带
 * 固定错误码，不回显提交值（说明含隐私内容，调用方同样不得把表单内容
 * 写进日志）。
 */
export function parseNoShowAppealForm(
  fd: FormData,
  lang: Lang,
):
  | { ok: true; value: { statement: LocalizedText } }
  | { ok: false; fieldErrors: NoShowAppealFieldErrors } {
  const statementParsed = parseDisputeStatementText(
    fd.get("noShowAppealStatement"),
  );
  if ("error" in statementParsed) {
    return {
      ok: false,
      fieldErrors: { noShowAppealStatement: statementParsed.error },
    };
  }
  return {
    ok: true,
    value: { statement: { text: statementParsed.text, lang } },
  };
}

/**
 * intent=raiseDispute 的表单 → Commands.raiseDispute 的输入。说明是
 * File（篡改）或缺失时按空说明处理 → required，与打回理由、完工说明
 * 同一约定。说明的文本规则见 parseDisputeStatementText（可以分行写，
 * TAB 照旧拒）。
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
  const statementParsed = parseDisputeStatementText(fd.get("statement"));
  if ("error" in statementParsed) {
    fieldErrors.disputeStatement = statementParsed.error;
  }
  if ("error" in photos && photos.error !== "required") {
    // required = 一张都没选：Dispute 的照片是辅证，0 张合法（#657）。
    fieldErrors.disputePhoto = photos.error;
  }
  if ("error" in statementParsed || fieldErrors.disputePhoto !== undefined) {
    return { ok: false, fieldErrors };
  }
  const files = "error" in photos ? [] : photos.files;
  // 字节过魔数校验（ACC-015）：认不出图片类型（含伪装 Content-Type 的
  // 文本）整单 400，不进 Core 命令。
  const loaded = await loadCheckedPhotos(files);
  if ("error" in loaded) {
    // 错误码从 loadCheckedPhotos 原样透传（notImage，#3255），不在这里
    // 改写成 invalid：伪装 Content-Type 的文本不是字符串条目篡改。
    fieldErrors.disputePhoto = loaded.error;
    return { ok: false, fieldErrors };
  }
  return {
    ok: true,
    value: {
      statement: { text: statementParsed.text, lang },
      photos: loaded.photos,
    },
  };
}
