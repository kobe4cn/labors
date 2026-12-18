// Requester 发起质保期 Dispute 的表单解析（#1978，#1335 拆 1/2）：说明与
// 照片包一层 Worker 的 parseDisputeForm（同一套规则：说明可以分行、TAB
// 照旧拒、照片 0–5 张），另校验 claimId。Core 的 validateDisputeRaiseInput
// 与 raiseWarrantyDispute 都抛普通 Error，路由不先挡会冒成 500，所以
// Core 的每条校验都要在这里先挡。失败结果只带固定错误码，不回显提交值
//（说明与照片都可能含隐私内容，调用方同样不得把表单内容写进日志）。
import { isPlausibleId } from "../core/ids";
import type { LocalizedText } from "../core/ports";
import {
  parseDisputeForm,
  type DisputeFieldErrors,
} from "../worker/dispute-form";
import type { UploadedPhoto } from "../worker/evidence-form";
import type { Lang } from "../i18n";

export type WarrantyDisputeFormValue = {
  claimId: string;
  statement: LocalizedText;
  photos: UploadedPhoto[];
};

export type WarrantyDisputeFormResult =
  | { ok: true; value: WarrantyDisputeFormValue }
  /** claimId 不合法：缺失、File、重复字段、控制字符 / 斜杠 / 近形字符 /
   *  超长串（isPlausibleId）。是「别单的 Claim」之外的第四类拒绝：不是
   *  字段错误，路由按 404 处理、不回显提交值。 */
  | { ok: false; kind: "claimId" }
  | { ok: false; kind: "fields"; fieldErrors: DisputeFieldErrors };

/**
 * intent=raiseWarrantyDispute 的表单 → Commands.raiseWarrantyDispute 的
 * 输入。claimId 用 getAll 取：恰好一个字符串才算，重复字段与 File 都按
 * 不合法拒（只取第一个会让「同一个合法值两遍」落库）；再过 isPlausibleId
 *（挡控制字符、斜杠、非 ASCII 近形字符、超长串）。
 */
export async function parseWarrantyDisputeForm(
  fd: FormData,
  lang: Lang,
): Promise<WarrantyDisputeFormResult> {
  const claimIds = fd.getAll("claimId");
  const claimId = claimIds.length === 1 ? claimIds[0] : undefined;
  if (typeof claimId !== "string" || !isPlausibleId(claimId)) {
    return { ok: false, kind: "claimId" };
  }
  const parsed = await parseDisputeForm(fd, lang);
  if (!parsed.ok) {
    return { ok: false, kind: "fields", fieldErrors: parsed.fieldErrors };
  }
  return {
    ok: true,
    value: { claimId, statement: parsed.value.statement, photos: parsed.value.photos },
  };
}
