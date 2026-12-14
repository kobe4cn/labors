// Recovery 处理记录的类型、账本条目拼装与原因校验（#1024，ADR 0012）：
// 财务 Operator 按 Worker 的 `RECOVERY:<workerId>` 欠款余额做核销
// （Write-off）、收回（Collection）或标催收中（Collecting）。核销 / 收回
// 的账本条目与处理记录同一事务落库；催收中只是标记，不记账。金额与
// 余额的判断在 marketplace/recovery-actions.ts 的 Payout 锁内做，这里只
// 放两个适配器共用的类型与账户名规则。

import { MAX_REJECTION_REASON_LENGTH } from "./acceptance";
import type { NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";

/** 处理类型（ADR 0012）：核销 / 收回记账，催收中只写记录。 */
export type RecoveryActionKind = "write_off" | "collection" | "collecting";

/** 已落库的 Recovery 处理记录（recovery_actions 一行，只追加）。 */
export interface RecoveryAction {
  id: string;
  workerId: string;
  kind: RecoveryActionKind;
  /** 催收中为 null；核销 / 收回为正的处理金额（分）。 */
  amount: Cents | null;
  /** Operator 写明的处理原因（自由文本，不进日志）。 */
  reason: string;
  operatorId: string;
  at: Date;
}

/** 待持久化的处理记录，id 由 Repository 分配。 */
export type NewRecoveryAction = Omit<RecoveryAction, "id">;

/** 平台坏账专户（ADR 0012）：核销从它出，负余额即平台累计承担的坏账。 */
export const WRITEOFF_ACCOUNT = "WRITEOFF";

/** 平台外收款专户（ADR 0012）：收回从它出，表示未经支付网关的款项。 */
export const EXTERNAL_RECEIPT_ACCOUNT = "EXTERNAL_RECEIPT";

/**
 * 处理对应的账本条目：`WRITEOFF / EXTERNAL_RECEIPT → RECOVERY:<workerId>`，
 * 不带 jobId（ADR 0012 按 Worker 余额处理，不挂单张 Claim 或返修单）。
 * 只给核销 / 收回用（催收中没有账本条目，调用方不传 entry）。
 */
export function recoveryActionLedgerEntry(
  action: NewRecoveryAction & {
    kind: Exclude<RecoveryActionKind, "collecting">;
    amount: Cents;
  },
): NewLedgerEntry {
  return {
    at: action.at,
    from:
      action.kind === "write_off" ? WRITEOFF_ACCOUNT : EXTERNAL_RECEIPT_ACCOUNT,
    to: `RECOVERY:${action.workerId}`,
    amount: action.amount,
    memo:
      action.kind === "write_off"
        ? "Recovery write-off"
        : "Recovery collection",
  };
}

/** 处理被拒的原因码：路由层按它映射可区分的 4xx，不落成未知 500。 */
export type RecoveryActionErrorCode =
  | "invalid_amount"
  | "exceeds_outstanding"
  | "no_outstanding"
  | "invalid_reason"
  | "invalid_kind"
  | "invalid_worker";

export class RecoveryActionError extends Error {
  readonly code: RecoveryActionErrorCode;

  constructor(code: RecoveryActionErrorCode, message: string) {
    super(`recovery action rejected (${code}): ${message}`);
    this.name = "RecoveryActionError";
    this.code = code;
  }
}

/**
 * instanceof 之外再认 name：路由层与 core 在测试里可能落在两个模块
 * 实例上（vi.resetModules），跨实例 instanceof 会失败（isNothingToPayError
 * 同款写法，marketplace/payouts.ts）。
 */
export function isRecoveryActionError(
  error: unknown,
): error is RecoveryActionError {
  if (error instanceof RecoveryActionError) {
    return true;
  }
  return error instanceof Error && error.name === "RecoveryActionError";
}

/**
 * 校验处理原因（外部输入）：非空、不超过 MAX_REJECTION_REASON_LENGTH、
 * 无控制字符的单行文本，失败抛 invalid_reason。写法对齐
 * validateRejection（acceptance.ts）——保留自己的判定，不复用
 * app/core/text-fields.ts 的 parseStrictText（报错形式不同：那边按字段
 * 返回 required → invalidCharacters → tooLong，这里只抛 invalid_reason；
 * 合并不在 #1131 的范围），长度上限与打回理由共用同一常量。
 */
export function parseRecoveryReason(input: unknown): string {
  if (typeof input !== "string") {
    throw new RecoveryActionError("invalid_reason", "reason must be a string");
  }
  if (input.length === 0 || input.trim().length === 0) {
    throw new RecoveryActionError(
      "invalid_reason",
      "reason must not be empty or blank",
    );
  }
  if (input.length > MAX_REJECTION_REASON_LENGTH) {
    throw new RecoveryActionError(
      "invalid_reason",
      `reason must not exceed ${MAX_REJECTION_REASON_LENGTH} characters`,
    );
  }
  // C0 控制字符（含 TAB、LF、CR、NUL）与 DEL 全部挡下：原因是单行文本，
  // 不做 CRLF 规范化，照原文保存。NUL 进 PostgreSQL 的 text 会直接抛错。
  if (/[\u0000-\u001f\u007f]/.test(input)) {
    throw new RecoveryActionError(
      "invalid_reason",
      "reason must not contain control characters",
    );
  }
  return input;
}
