// Additional Bonus 的条目类型、账本条目拼装与发放校验（#1017 数据层，
// #1018 补业务校验）。按 #161 的决定 1A / 2A：平台专户 `BONUS` 出资，
// 独立审计表 additional_bonuses 与账本条目同一事务落库；单笔金额上限
// 与原因长度上限是 prep 代拍板的（见 #161 的 sandcastle:decided 评论）。

import type { NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";
import { GuaranteeAmountError, parseGuaranteeAmount } from "./warranty-claim";

/** 已落库的 Additional Bonus 记录（additional_bonuses 一行）。 */
export interface AdditionalBonus {
  id: string;
  workerId: string;
  amount: Cents;
  /** Operator 写明的发放原因（自由文本，不进日志）。 */
  reason: string;
  operatorId: string;
  at: Date;
  /**
   * 幂等键（#1222，必填但可为 null，#1281）：带同一非空键的重复发放抛
   * AdditionalBonusDuplicateError；null 互不冲突。旧行和不带键写入的
   * 记录读出来是 null——两个 Repository 总带这个属性。
   */
  idempotencyKey: string | null;
}

/** 待持久化的 Additional Bonus，id 由 Repository 分配。 */
export type NewAdditionalBonus = Omit<AdditionalBonus, "id">;

/**
 * Additional Bonus 对应的账本条目：`BONUS → PAYABLE:<workerId>`，
 * 不带 jobId（Additional Bonus 不和单个 Job 挂钩，ADR 0004），memo 带
 * 记录 id 供审计表与账本互查。两个适配器都调它，账户名规则只写这一处。
 */
export function additionalBonusLedgerEntry(
  bonus: AdditionalBonus,
): NewLedgerEntry {
  return {
    at: bonus.at,
    from: "BONUS",
    to: `PAYABLE:${bonus.workerId}`,
    amount: bonus.amount,
    memo: `additional-bonus:${bonus.id}`,
  };
}

/** 单笔发放上限：NZ$1,000（#161 的 prep 代拍板）。 */
export const MAX_ADDITIONAL_BONUS_CENTS: Cents = 100_000;

/**
 * 发放目标不是 Worker 账号（#1018）：账号不存在（含形状不对的 id）或
 * 角色 Requester / Operator。三种情况同一个错误（写法同
 * RequesterMarkWorkerNotFoundError——那边未导出，照着写不导入），命令层
 * 映射成 404，不写库。错误信息不带 Worker 姓名（ADR 0013 口径）。
 */
export class AdditionalBonusWorkerNotFoundError extends Error {
  constructor(workerId: unknown, reason: string) {
    super(
      `cannot grant additional bonus to worker ${String(workerId)}: ${reason}`,
    );
    this.name = "AdditionalBonusWorkerNotFoundError";
  }
}

/** 发放原因长度上限（UTF-16 码元数，与表单层自由文本同一口径）。 */
export const MAX_ADDITIONAL_BONUS_REASON_LENGTH = 500;

/**
 * 金额或原因不合法（#1018）：调用方在抛错前不得产生任何副作用（不写
 * 记录不记账）。code 供命令层映射 400 错误码；错误信息不带原因原文
 *（ADR 0013 口径，文案进不了日志）。
 */
export class AdditionalBonusInputError extends Error {
  constructor(
    readonly code: "amount" | "reason" | "idempotencyKey",
    reason: string,
  ) {
    super(`invalid additional bonus ${code}: ${reason}`);
    this.name = "AdditionalBonusInputError";
  }
}

/**
 * 判断是否 AdditionalBonusInputError：优先 instanceof；路由测试的
 * vi.resetModules() 会让 core 与路由模块各持一份实例（class 不是同一
 * 个），instanceof 失效时按 name 兜底（写法同 isNothingToPayError）。
 */
export function isAdditionalBonusInputError(
  error: unknown,
): error is AdditionalBonusInputError {
  if (error instanceof AdditionalBonusInputError) {
    return true;
  }
  return error instanceof Error && error.name === "AdditionalBonusInputError";
}

/**
 * 同一幂等键的重复发放（#1222）：数据库唯一索引
 * additional_bonuses_idempotency_key_unique 兜底的并发冲突转成的业务
 * 错误（fake 先查后存也抛它），不冒 500。错误信息最多带幂等键，不拼
 * reason 等其他数据（ADR 0013 口径，文案进不了日志）。
 */
export class AdditionalBonusDuplicateError extends Error {
  constructor(idempotencyKey: string) {
    super(`duplicate additional bonus idempotency key ${idempotencyKey}`);
    this.name = "AdditionalBonusDuplicateError";
  }
}

/**
 * 判断是否 AdditionalBonusDuplicateError：优先 instanceof；路由测试的
 * vi.resetModules() 会让 core 与路由模块各持一份实例（class 不是同一
 * 个），instanceof 失效时按 name 兜底（写法同 isAdditionalBonusInputError）。
 */
export function isAdditionalBonusDuplicateError(
  error: unknown,
): error is AdditionalBonusDuplicateError {
  if (error instanceof AdditionalBonusDuplicateError) {
    return true;
  }
  return (
    error instanceof Error && error.name === "AdditionalBonusDuplicateError"
  );
}

/**
 * 解析 Operator 填写的发放金额（外部输入，#1018）：输入是「元」的
 * 十进制字符串（如 "25.50"，与发布表单一致），0 < 结果 ≤ 单笔上限才
 * 放行。校验复用 parseGuaranteeAmount（同一份「正数 + 上限 + 纯十进制」
 * 判定，全仓只有一份），错误换发 AdditionalBonusInputError（code
 * "amount"，供命令层映射 400）。
 */
export function parseAdditionalBonusAmount(input: unknown): Cents {
  try {
    return parseGuaranteeAmount(input, MAX_ADDITIONAL_BONUS_CENTS);
  } catch (error) {
    if (error instanceof GuaranteeAmountError) {
      throw new AdditionalBonusInputError(
        "amount",
        "must be a decimal string in NZD within the cap",
      );
    }
    throw error;
  }
}

/** 幂等键长度上限（#1282）：表单 nonce 用 crypto.randomUUID（36 字符），
 *  上限放宽到 100 留余量；prep 定的局部取舍，以后放宽容易。 */
export const MAX_ADDITIONAL_BONUS_IDEMPOTENCY_KEY_LENGTH = 100;

/**
 * 解析发放表单的幂等键（#1282）：隐藏字段带来的不可信输入，只放行
 * ^[A-Za-z0-9-]{1,100}$（crypto.randomUUID 的字符集），其余——控制
 * 字符、斜杠 / 反斜杠、非 ASCII 近形、空串、超长、非字符串——一律抛
 * AdditionalBonusInputError（code "idempotencyKey"，供命令层映射 400）。
 * 键非法不回落安全值：宁可拒绝发放，也不能让两笔 Bonus 共用一个键。
 */
export function parseAdditionalBonusIdempotencyKey(input: unknown): string {
  if (
    typeof input !== "string" ||
    !/^[A-Za-z0-9-]{1,100}$/.test(input)
  ) {
    throw new AdditionalBonusInputError(
      "idempotencyKey",
      "must be 1-100 chars of [A-Za-z0-9-]",
    );
  }
  return input;
}

/**
 * 自由文本保留的控制字符（TAB / LF / CR 是缩进与换行）：与表单层
 * parseFreeText 的 CONTROL_CHARS_KEEP_TAB_NEWLINE 同一套字符类（core
 * 不能比表单严），其余 C0 与 DEL 拒绝——NUL 进 PostgreSQL 会
 * invalid byte sequence 500。
 */
const REASON_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * 校验 Operator 填写的发放原因（外部输入，#1018）：trim 后非空、
 * 不超过 500 字、不含 TAB/LF/CR 以外的控制字符，返回 trim 后的入库值。
 * 不判不可见字符与孤立代理项——表单层 parseFreeText 更严，core 只守
 * 底线（直接调用 core 的测试与内部脚本过表单校验之外的最后一道）。
 */
export function validateAdditionalBonusReason(input: unknown): string {
  if (typeof input !== "string") {
    throw new AdditionalBonusInputError("reason", "must be a string");
  }
  const text = input.trim();
  if (text === "") {
    throw new AdditionalBonusInputError("reason", "must not be empty");
  }
  if (REASON_CONTROL_CHARS.test(text)) {
    throw new AdditionalBonusInputError(
      "reason",
      "must not contain control characters",
    );
  }
  if (text.length > MAX_ADDITIONAL_BONUS_REASON_LENGTH) {
    throw new AdditionalBonusInputError(
      "reason",
      `must be at most ${MAX_ADDITIONAL_BONUS_REASON_LENGTH} characters`,
    );
  }
  return text;
}
