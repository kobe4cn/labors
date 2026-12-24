// Operator 的身份核验审核命令（#2517）：驳回（5b/14）与通过（#2593，
// 5c/14）。写法照 credential.ts 的 reviewWorkerCredential：先写库，成功后发
// 站内通知；publish 失败只记日志、不回滚审核（同 #1782 的决定），日志
// 只用固定文案 + 错误名，理由与照片 ref 不进日志。驳回理由是 Operator
// 写的单行文本（ADR 0021：驳回须写理由，Worker 能看到），校验复用
// text-fields 的 parseStrictText——「同一种校验全仓只有一份」，上限与
// 打回理由同一份 MAX_REJECTION_REASON_LENGTH。
//
// 通过（ADR 0021「法定姓名与证件号码加密保存」）：Operator 可改正有效期，
// 必须录入证件上的法定姓名与证件号码。两项在本命令里加密后才交给
// store.review，库里只有密文；AAD 用 workerId 加字段域（#2608），所以
// 先从待审队列查出该记录的 workerId 再加密。加密函数由路由注入
//（encryptSensitiveText 在带 .server 的模块里，core 不直接依赖它）。
// 明文只在本函数的局部变量里，不进返回值、错误、日志与通知。
//
// 工作权利（#2754，ADR 0023）：通过时 Operator 确认类型（默认 Worker 所
// 选、可改），允许自雇的开放工签必须录入签证到期日与签证号码，公民 /
// 居民不填。签证号码走同一套加密（字段域 "visaNumber"，AAD 带 workerId），
// 与姓名、证件号一样任何页面都不解密回显。
import { MAX_REJECTION_REASON_LENGTH } from "./acceptance";
import {
  WORK_RIGHTS_TYPES,
  type IdentityVerification,
  type IdentityVerificationStore,
  type WorkRightsType,
} from "./identity-verification";
import type { Notifier } from "./ports/messaging";
import { parseStrictText, type TextErrorCode } from "./text-fields";
import { parseIdentityExpiresOn } from "../worker/identity-form";
import { localDayKey } from "../i18n/datetime";
import { nzLocalToUtc } from "../i18n/nz-time";
import type { SensitiveTextField } from "../worker/bank-account-crypto.server";

/**
 * 法定姓名、证件号码的长度上限（UTF-16 码元）：与 encryptSensitiveText 的
 * 明文上限一致，过了校验的值加密时不会再被拒。
 */
export const MAX_IDENTITY_TEXT_LENGTH = 200;

/** 驳回理由的判定结果：text 是 trim 后的入库值（理由照 trim 后保存）。 */
export type ParsedRejectionReason =
  | { text: string }
  | { error: TextErrorCode };

/**
 * 驳回理由：trim 后必须非空、不超过 MAX_REJECTION_REASON_LENGTH，且
 * 不含控制字符与不可见字符（parseStrictText 的判定）。非字符串一律按
 * required 拒绝，不隐式转字符串。
 */
export function parseRejectionReason(raw: unknown): ParsedRejectionReason {
  if (typeof raw !== "string") {
    return { error: "required" };
  }
  return parseStrictText(raw, MAX_REJECTION_REASON_LENGTH);
}

export interface IdentityReviewDeps {
  store: IdentityVerificationStore;
  /** 审核出结果后的站内通知渠道：可选，路由层注入；失败只记日志。 */
  notifier?: Notifier;
  /** 默认 console.error；测试注入存根断言文案与次数。 */
  logger?: Pick<Console, "error">;
}

/** 通过表单（未校验）：路由从 FormData 取单值后传进来。 */
export interface ApprovalFormInput {
  expiresOn: unknown;
  legalName: unknown;
  idNumber: unknown;
  workRightsType: unknown;
  visaExpiresOn: unknown;
  visaNumber: unknown;
}

/** 通过表单校验后的值：有效期原样、姓名与证件号 trim 后（明文）。 */
export interface ApprovalForm {
  expiresOn: string;
  legalName: string;
  idNumber: string;
  workRightsType: WorkRightsType;
  /** 签证项（到期日与去空白后的号码明文）：只有 open_work_visa 带。 */
  visa?: { expiresOn: string; number: string };
}

/** 逐字段错误；同一次提交的错误一起收集。 */
export interface ApprovalFormErrors {
  expiresOn?: "invalid";
  legalName?: TextErrorCode;
  idNumber?: TextErrorCode;
  workRightsType?: "invalid";
  visaExpiresOn?: "invalid";
  visaNumber?: "missing" | "invalid";
}

export type ParsedApprovalForm =
  | { ok: true; value: ApprovalForm }
  | { ok: false; errors: ApprovalFormErrors };

function parseIdentityText(raw: unknown): { text: string } | { error: TextErrorCode } {
  if (typeof raw !== "string") {
    return { error: "required" };
  }
  return parseStrictText(raw, MAX_IDENTITY_TEXT_LENGTH);
}

/**
 * 签证到期日：YYYY-MM-DD 整串、真实存在且不早于今天（NZ 当地日）。
 * 与证件有效期（parseIdentityExpiresOn）的差异只在「当天」：签证到期
 * 当天仍有效（#2750 decided 第 4 条），所以不能复用「晚于今天」的那套
 * 判定。不存在的日期（2026-02-30、2026-13-01）经 nzLocalToUtc 换算不成
 * 墙钟，返回 null。
 */
export function parseVisaExpiresOn(input: unknown, now: Date): string | null {
  if (typeof input !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    return null;
  }
  if (nzLocalToUtc(input, "00:00") === null) {
    return null;
  }
  // YYYY-MM-DD 的字典序就是时间序。
  return input >= localDayKey(now) ? input : null;
}

/** 签证号码长度上限（去首尾空白后的 ASCII 字母数字）。 */
export const MAX_VISA_NUMBER_LENGTH = 32;

const VISA_NUMBER_FORMAT = new RegExp(`^[A-Za-z0-9]{1,${MAX_VISA_NUMBER_LENGTH}}$`);

/**
 * 签证号码：去首尾空白后必须是 1–MAX_VISA_NUMBER_LENGTH 位 ASCII 字母
 * 数字（#2750 decided：整串，不把内部空白当分隔符）。非字符串与纯空白
 * 按 missing 拒绝，其余不合格式按 invalid；不隐式转字符串。
 */
export function parseVisaNumber(raw: unknown): { text: string } | { error: "missing" | "invalid" } {
  if (typeof raw !== "string") {
    return { error: "missing" };
  }
  const text = raw.trim();
  if (text === "") {
    return { error: "missing" };
  }
  if (!VISA_NUMBER_FORMAT.test(text)) {
    return { error: "invalid" };
  }
  return { text };
}

/**
 * 通过表单：有效期与 Worker 提交表单同一口径（parseIdentityExpiresOn：
 * YYYY-MM-DD 整串、真实存在、晚于 NZ 今天；挡住 `infinity`、
 * `2026-02-30`、`2026-2-3` 这类 PG 会原样或静默转换落库的值）。姓名与
 * 证件号是单行文本（parseStrictText：trim 后非空、无控制 / 不可见字符、
 * 不超过 MAX_IDENTITY_TEXT_LENGTH）；非字符串按 required。
 *
 * 工作权利类型必选（#2754：Worker 没选的存量记录不预填，Operator 必须
 * 确认一项），按 WORK_RIGHTS_TYPES 整串匹配、不 trim。签证到期日与
 * 签证号码只在类型是 open_work_visa 时校验和携带（公民 / 居民没有签证
 * 项）；类型没选或非法时不校验签证项，错误留给类型合法的下一次提交。
 */
export function parseApprovalForm(input: ApprovalFormInput, now: Date): ParsedApprovalForm {
  const errors: ApprovalFormErrors = {};
  const expiresOn = parseIdentityExpiresOn(input.expiresOn, now);
  if (expiresOn === null) errors.expiresOn = "invalid";
  const legalName = parseIdentityText(input.legalName);
  if ("error" in legalName) errors.legalName = legalName.error;
  const idNumber = parseIdentityText(input.idNumber);
  if ("error" in idNumber) errors.idNumber = idNumber.error;
  const workRightsType =
    typeof input.workRightsType === "string"
      ? WORK_RIGHTS_TYPES.find((type) => type === input.workRightsType)
      : undefined;
  if (workRightsType === undefined) errors.workRightsType = "invalid";
  let visa: ApprovalForm["visa"];
  if (workRightsType === "open_work_visa") {
    const parsedVisaExpiresOn = parseVisaExpiresOn(input.visaExpiresOn, now);
    if (parsedVisaExpiresOn === null) {
      errors.visaExpiresOn = "invalid";
    }
    const parsedVisaNumber = parseVisaNumber(input.visaNumber);
    if ("error" in parsedVisaNumber) {
      errors.visaNumber = parsedVisaNumber.error;
    }
    if (parsedVisaExpiresOn !== null && !("error" in parsedVisaNumber)) {
      visa = { expiresOn: parsedVisaExpiresOn, number: parsedVisaNumber.text };
    }
  }
  if (
    expiresOn === null ||
    "error" in legalName ||
    "error" in idNumber ||
    workRightsType === undefined ||
    (workRightsType === "open_work_visa" && visa === undefined)
  ) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      expiresOn,
      legalName: legalName.text,
      idNumber: idNumber.text,
      workRightsType,
      ...(visa === undefined ? {} : { visa }),
    },
  };
}

export type RejectIdentityVerificationResult =
  | { ok: true; record: IdentityVerification }
  | { ok: false; error: "reason-invalid"; reason: TextErrorCode }
  | { ok: false; error: "not-pending" | "not-found" };

/**
 * Operator 驳回一条待审核的身份核验：记录变 rejected（终态后不改写）
 * 并离开队列，Worker 收到 identityVerificationReviewed（verified: false）
 * 站内通知（payload 只带 verificationId 与 verified，不带理由——理由在
 * Worker 的核验页上看）。理由非法时记录保持 pending（先校验完所有输入
 * 再写库，失败路径无副作用）；记录不存在返回 not-found、已终态返回
 * not-pending，都不发通知。
 */
export async function rejectIdentityVerification(
  deps: IdentityReviewDeps,
  operatorId: string,
  id: string,
  rawReason: unknown,
  now: Date,
): Promise<RejectIdentityVerificationResult> {
  const parsed = parseRejectionReason(rawReason);
  if ("error" in parsed) {
    return { ok: false, error: "reason-invalid", reason: parsed.error };
  }
  const result = await deps.store.review(id, {
    verified: false,
    reason: parsed.text,
    reviewerId: operatorId,
    at: now,
  });
  if (!result.ok) {
    // 驳回撞不到 missing-ciphertext（只判通过）与 already-pending（只在
    // submit）——真撞上说明实现坏了，按调用方 bug 抛错，不冒充业务拒绝。
    if (result.error === "not-pending" || result.error === "not-found") {
      return { ok: false, error: result.error };
    }
    throw new Error(
      `rejectIdentityVerification: unexpected store error: ${result.error}`,
    );
  }
  await notifyReviewed(deps, result.record, false);
  return result;
}

/** 审核结果的站内通知：publish 抛错只记固定文案 + 错误名，不回滚审核。 */
async function notifyReviewed(
  deps: IdentityReviewDeps,
  record: IdentityVerification,
  verified: boolean,
): Promise<void> {
  if (!deps.notifier) return;
  try {
    await deps.notifier.publish(record.workerId, {
      kind: "identityVerificationReviewed",
      verificationId: record.id,
      verified,
    });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    (deps.logger ?? console).error(
      `notification identityVerificationReviewed ${record.id}: ${errorName}`,
    );
  }
}

export interface IdentityApprovalDeps extends IdentityReviewDeps {
  /**
   * 敏感文本加密（路由注入 encryptSensitiveText）：AAD 是字段域 + workerId，
   * 失败抛固定文案、不带明文。
   */
  encrypt: (field: SensitiveTextField, workerId: string, plaintext: string) => string;
}

export type ApproveIdentityVerificationResult =
  | { ok: true; record: IdentityVerification }
  | { ok: false; error: "form-invalid"; errors: ApprovalFormErrors }
  | { ok: false; error: "not-pending" };

/**
 * Operator 通过一条待审核的身份核验：先校验整张表单（错误一起返回，记录
 * 保持 pending，不加密、不写库、不发通知），再按 id 单查记录取
 * workerId（找不到或已审过返回 not-pending），用 workerId
 * 加密姓名、证件号与签证号（仅开放工签）后调 store.review（verified:
 * true，写入 Operator 填的有效期、确认的工作权利类型与签证项）。成功后
 * Worker 收到 identityVerificationReviewed（verified: true）站内通知，
 * payload 只带 verificationId 与 verified。
 */
export async function approveIdentityVerification(
  deps: IdentityApprovalDeps,
  operatorId: string,
  id: string,
  input: ApprovalFormInput,
  now: Date,
): Promise<ApproveIdentityVerificationResult> {
  const parsed = parseApprovalForm(input, now);
  if (!parsed.ok) {
    return { ok: false, error: "form-invalid", errors: parsed.errors };
  }
  // 按 id 单查（#2648）：不取整个待审核队列，查库量不随队列长度增长。
  const pending = await deps.store.findById(id);
  if (pending === undefined || pending.status !== "pending") {
    return { ok: false, error: "not-pending" };
  }
  const { workerId } = pending;
  const result = await deps.store.review(id, {
    verified: true,
    reviewerId: operatorId,
    at: now,
    legalNameEnc: deps.encrypt("legalName", workerId, parsed.value.legalName),
    idNumberEnc: deps.encrypt("idNumber", workerId, parsed.value.idNumber),
    expiresOn: parsed.value.expiresOn,
    // 类型始终显式传（不依赖 Store 回落提交值）：提交为 open_work_visa 的
    // 记录若审核不给类型会撞 missing-ciphertext 被当 500。
    workRightsType: parsed.value.workRightsType,
    // 签证项只有开放工签带（公民 / 居民传了也会被 Store 丢弃）。
    ...(parsed.value.visa === undefined
      ? {}
      : {
          visaExpiresOn: parsed.value.visa.expiresOn,
          visaNumberEnc: deps.encrypt(
            "visaNumber",
            workerId,
            parsed.value.visa.number,
          ),
        }),
  });
  if (!result.ok) {
    // 查队列与写库之间被别人审掉（或记录消失）：同样按 not-pending。
    // missing-ciphertext / already-pending 撞上说明实现坏了，按 bug 抛错。
    if (result.error === "not-pending" || result.error === "not-found") {
      return { ok: false, error: "not-pending" };
    }
    throw new Error(
      `approveIdentityVerification: unexpected store error: ${result.error}`,
    );
  }
  await notifyReviewed(deps, result.record, true);
  return result;
}
