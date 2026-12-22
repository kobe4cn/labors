// Operator 的身份核验审核命令（#2517，身份核验 5b/14）：本票只做驳回，
// 「通过」（有效期、法定姓名、证件号码、加密）由下一张子票在同一文件里
// 加。写法照 credential.ts 的 reviewWorkerCredential：先写库，成功后发
// 站内通知；publish 失败只记日志、不回滚审核（同 #1782 的决定），日志
// 只用固定文案 + 错误名，理由与照片 ref 不进日志。驳回理由是 Operator
// 写的单行文本（ADR 0021：驳回须写理由，Worker 能看到），校验复用
// text-fields 的 parseStrictText——「同一种校验全仓只有一份」，上限与
// 打回理由同一份 MAX_REJECTION_REASON_LENGTH。
import { MAX_REJECTION_REASON_LENGTH } from "./acceptance";
import type { IdentityVerification, IdentityVerificationStore } from "./identity-verification";
import type { Notifier } from "./ports/messaging";
import { parseStrictText, type TextErrorCode } from "./text-fields";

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

export type RejectIdentityVerificationResult =
  | { ok: true; record: IdentityVerification }
  | { ok: false; error: "reason-invalid" | "not-pending" | "not-found" };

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
    return { ok: false, error: "reason-invalid" };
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
  if (deps.notifier) {
    try {
      await deps.notifier.publish(result.record.workerId, {
        kind: "identityVerificationReviewed",
        verificationId: result.record.id,
        verified: false,
      });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      (deps.logger ?? console).error(
        `notification identityVerificationReviewed ${result.record.id}: ${errorName}`,
      );
    }
  }
  return result;
}
