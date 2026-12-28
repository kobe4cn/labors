// Worker 提交返修的表单解析（#2925，#2803 拆 2b）：multipart FormData →
// Commands.submitWarrantyRepair 的 input（#2802 的可选 input 从本票起由
// 路由每次带上；必填化归 #2926）。Core 的 validateRepairPhotos 与
// submitRepair 都抛普通 Error（按类型区分不出 400 / 409），路由的冲突
// 处理会把非冲突错误原样重抛（用户看到 500），所以 Core 的每条校验都要
// 在这里先挡：照片 1–5 张 / 单张超 10 MB / 字符串条目、说明超长 / 控制
// 字符 / 孤立代理项。与 Dispute 不一样的两条：照片 0 张不合法（必填，
// 没有 Requester 无从确认返修），说明选填（空白视同不填）。失败结果只
// 带固定错误码，不回显提交值（照片与说明都可能含隐私内容，调用方同样
// 不得把表单内容写进日志）。
import { isPlausibleId } from "../core/ids";
import type { PhotoUpload } from "../core/marketplace/context";
import type { LocalizedText } from "../core/ports";
import { MAX_REPAIR_PHOTOS } from "../core/warranty-claim";
import type { Lang } from "../i18n";
import { detectContentLang } from "../i18n/content-lang";
import { parseDisputeStatementText } from "./dispute-form";
import { collectPhotos, loadCheckedPhotos } from "./evidence-form";

/** 返修 400 的字段错误码：photo 与完工证据同一套（collectPhotos），
 *  note 与打回理由同一套（parseDisputeStatementText）；0 张照片在
 *  collectPhotos 里是 required，与 Dispute 的「0 张合法」不同。 */
export interface RepairFieldErrors {
  repairPhoto?:
    | "required"
    | "invalid"
    | "notImage"
    | "tooMany"
    | "tooLarge";
  repairNote?: "invalidCharacters" | "tooLong";
}

export type RepairFormResult =
  | {
      ok: true;
      claimId: string;
      note?: LocalizedText;
      photos: PhotoUpload[];
    }
  | { ok: false; fieldErrors: RepairFieldErrors };

/**
 * intent=submitWarrantyRepair 的表单 → Commands.submitWarrantyRepair 的
 * 输入。claimId 用 getAll 取恰好一个字符串再过 isPlausibleId（写法同
 * requester 的 warranty-dispute-form）：路由在归属检查前已做同样的校验，
 * 这里的重复判定只兜直接调用——不合法时返回不带任何错误码的失败（
 * claimId 不是页面字段，没有要显示的错误）。
 */
export async function parseRepairForm(
  fd: FormData,
  lang: Lang,
): Promise<RepairFormResult> {
  const fieldErrors: RepairFieldErrors = {};
  const claimIds = fd.getAll("claimId");
  const claimId = claimIds.length === 1 ? claimIds[0] : undefined;
  const claimIdOk = typeof claimId === "string" && isPlausibleId(claimId);
  const photos = collectPhotos(fd, "repairPhotos", MAX_REPAIR_PHOTOS);
  let photoFiles: File[] | undefined;
  if ("error" in photos) {
    // required = 一张都没选：返修照片必填（#2802 的下限 1）。
    fieldErrors.repairPhoto = photos.error;
  } else {
    photoFiles = photos.files;
  }
  // 说明的文本规则与 Dispute 发起同一套（parseDisputeStatementText：
  // 可以分行写、TAB 照旧拒）；required = 没填（缺失、File 篡改、只有
  // 空白）——返修说明选填，视同不填，不算错。
  const noteParsed = parseDisputeStatementText(fd.get("repairNote"));
  let note: LocalizedText | undefined;
  if ("error" in noteParsed) {
    if (noteParsed.error !== "required") {
      fieldErrors.repairNote = noteParsed.error;
    }
  } else {
    // 原文语言按内容识别（UAT4 X1，#2806），界面语言只兜底；不照
    // Dispute 直接用界面语言（#2803 的补充要求）。
    note = {
      text: noteParsed.text,
      lang: detectContentLang(noteParsed.text, lang),
    };
  }
  if (!claimIdOk || photoFiles === undefined || fieldErrors.repairNote !== undefined) {
    return { ok: false, fieldErrors };
  }
  // 字节过魔数校验（ACC-015）：认不出图片类型（含伪装 Content-Type 的
  // 文本）整单 400，不进 Core 命令。
  const loaded = await loadCheckedPhotos(photoFiles);
  if ("error" in loaded) {
    // 错误码从 loadCheckedPhotos 原样透传（notImage，#3255），不在这里
    // 改写成 invalid：伪装 Content-Type 的文本不是字符串条目篡改。
    fieldErrors.repairPhoto = loaded.error;
    return { ok: false, fieldErrors };
  }
  return {
    ok: true,
    claimId,
    ...(note === undefined ? {} : { note }),
    photos: loaded.photos,
  };
}
