// Worker Credential 的申请、审核命令与有效性判定（#494，GLOSSARY
// 「Credential」）。有效性读取时判定：不跑后台任务、不改写已存记录
// （#14 的 decided 决定），到期提醒只在站内显示。执照号与照片 ref 是
// 隐私数据：错误消息只用 code，不带输入原文。纯 TS，不 import 数据库
// （ADR 0005）。

import type {
  Clock,
  Notifier,
  PhotoStore,
  Repository,
  WorkerCredential,
  WorkerCredentialReview,
} from "./ports";
import { DuplicatePendingCredentialError } from "./ports";
import { putPhoto, type PhotoUpload } from "./marketplace/context";
import { parseRejectionReason } from "./identity-review";
import type { TextErrorCode } from "./text-fields";

/** 到期提醒窗口：到期前 30 天（含）起进入提醒期（#14 的 decided 决定）。 */
export const CREDENTIAL_REMINDER_DAYS = 30;

const CREDENTIAL_REMINDER_MS =
  CREDENTIAL_REMINDER_DAYS * 24 * 3600_000;

/** 执照号长度上限：真实执照号远短于此，64 足够且挡住超长输入。 */
const LICENCE_NUMBER_MAX_LENGTH = 64;

/** 执照号形状：ASCII 字母、数字、普通空格和连字符（中间的空白只能是空格）。 */
const LICENCE_NUMBER_PATTERN = /^[A-Za-z0-9 -]+$/;

/**
 * 校验执照号（不可信输入）：非字符串、trim 后为空、超过 64 字符、或含
 * 白名单外字符（斜杠、反斜杠、TAB 等控制字符、非 ASCII 近形字符）都
 * 返回 null；合法时返回 trim 后的值。
 */
export function parseLicenceNumber(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (trimmed.length < 1 || trimmed.length > LICENCE_NUMBER_MAX_LENGTH) {
    return null;
  }
  return LICENCE_NUMBER_PATTERN.test(trimmed) ? trimmed : null;
}

/** 有效：verified 且当前时间早于 expiresAt（读取时判定，不改写记录）。 */
export function isCredentialValid(
  credential: WorkerCredential,
  now: Date,
): boolean {
  return (
    credential.status === "verified" &&
    credential.expiresAt !== undefined &&
    now.getTime() < credential.expiresAt.getTime()
  );
}

/** 提醒期：仍有效，并且距到期不足 30 天（含第 30 天当天）。 */
export function isExpiryReminderDue(
  credential: WorkerCredential,
  now: Date,
): boolean {
  if (!isCredentialValid(credential, now)) return false;
  return (
    credential.expiresAt!.getTime() - now.getTime() <= CREDENTIAL_REMINDER_MS
  );
}

/** Worker Credential 在页面上的状态：审核状态 + 有效性的组合。 */
export type WorkerCredentialState =
  | "pending"
  | "rejected"
  | "valid"
  | "expiringSoon"
  | "expired";

/** 单条 Credential 的展示状态（#494）：pending / rejected 原样，verified 按时间分。 */
export function credentialState(
  credential: WorkerCredential,
  now: Date,
): WorkerCredentialState {
  if (credential.status === "pending") return "pending";
  if (credential.status === "rejected") return "rejected";
  // verified：过期（含缺 expiresAt 的脏行，按失效兜底）之外再分提醒期。
  if (!isCredentialValid(credential, now)) return "expired";
  return isExpiryReminderDue(credential, now) ? "expiringSoon" : "valid";
}

export type CredentialApplyRejectedCode =
  | "invalid-licence-number"
  | "unknown-type"
  | "inactive-type"
  | "duplicate-pending";

const APPLY_REJECT_MESSAGES: Record<CredentialApplyRejectedCode, string> = {
  "invalid-licence-number":
    "licence number must be 1-64 ASCII letters, digits, spaces or hyphens",
  "unknown-type": "credential type does not exist",
  "inactive-type": "credential type is inactive",
  "duplicate-pending":
    "worker already has a pending credential of this type",
};

/**
 * applyForCredential 因输入不合规拒绝申请：只带 code 不带输入原文
 * （执照号是隐私数据），调用方用 isCredentialApplyRejectedError 判断，
 * 不要匹配错误文案。
 */
export class CredentialApplyRejectedError extends Error {
  readonly code: CredentialApplyRejectedCode;

  constructor(code: CredentialApplyRejectedCode) {
    super(APPLY_REJECT_MESSAGES[code]);
    this.name = "CredentialApplyRejectedError";
    this.code = code;
  }
}

/**
 * 判断是否 applyForCredential 的拒绝错误：优先 instanceof；vi.resetModules()
 * 会让测试的 mock 与本模块各持一份 class 实例（写法同
 * isPublishJobRejectedError），instanceof 失效时按 name 兜底。
 */
export function isCredentialApplyRejectedError(
  error: unknown,
): error is CredentialApplyRejectedError {
  if (error instanceof CredentialApplyRejectedError) return true;
  return error instanceof Error && error.name === "CredentialApplyRejectedError";
}

/** 判断是否仓库的重复 pending 冲突（isCredentialApplyRejectedError 同理按 name 兜底）。 */
function isDuplicatePendingCredentialError(
  error: unknown,
): error is DuplicatePendingCredentialError {
  if (error instanceof DuplicatePendingCredentialError) return true;
  return (
    error instanceof Error && error.name === "DuplicatePendingCredentialError"
  );
}

export interface CredentialApplyDeps {
  repo: Repository;
  photos: PhotoStore;
  clock: Clock;
  /** 测试注入固定 id；缺省 crypto.randomUUID()。 */
  newId?: () => string;
}

/** Worker 提交的申请输入：typeId / licenceNumber 是未校验的外部输入。 */
export interface CredentialApplyInput {
  typeId: unknown;
  licenceNumber: unknown;
  photo: PhotoUpload;
}

/**
 * Worker 申请 Credential（#494）：校验全部通过后才存照片、写记录——
 * 拒绝时不留任何副作用（不存照片、不写记录）。pending 预检挡住常见的
 * 重复提交；并发窗口由仓库的唯一性保证（PG 部分唯一索引 / fake 同步
 * 检查）兜住，冲突转成 duplicate-pending。
 */
export async function applyForCredential(
  deps: CredentialApplyDeps,
  workerId: string,
  input: CredentialApplyInput,
): Promise<WorkerCredential> {
  // 顺序即票面：执照号 → 类型 → 重复预检 → 照片 → 写记录。
  const licenceNumber = parseLicenceNumber(input.licenceNumber);
  if (licenceNumber === null) {
    throw new CredentialApplyRejectedError("invalid-licence-number");
  }
  if (typeof input.typeId !== "string") {
    throw new CredentialApplyRejectedError("unknown-type");
  }
  const type = await deps.repo.getCredentialType(input.typeId);
  if (type === undefined) {
    throw new CredentialApplyRejectedError("unknown-type");
  }
  if (!type.active) {
    throw new CredentialApplyRejectedError("inactive-type");
  }
  const existing = await deps.repo.listWorkerCredentials(workerId);
  if (
    existing.some(
      (c) => c.typeId === input.typeId && c.status === "pending",
    )
  ) {
    throw new CredentialApplyRejectedError("duplicate-pending");
  }
  const photoRef = await putPhoto(deps.photos, input.photo);
  try {
    return await deps.repo.createWorkerCredential({
      id: deps.newId?.() ?? crypto.randomUUID(),
      workerId,
      typeId: type.id,
      licenceNumber,
      photoRef,
      status: "pending",
      submittedAt: deps.clock.now(),
    });
  } catch (error) {
    // 并发撞上重复 pending（预检和写入之间的竞态）：照片可能已成孤儿
    // ref，但记录没写成——申请被拒，调用方看到 duplicate-pending。
    if (isDuplicatePendingCredentialError(error)) {
      throw new CredentialApplyRejectedError("duplicate-pending");
    }
    throw error;
  }
}

export interface CredentialReviewDeps {
  repo: Repository;
  clock: Clock;
  /** 审核出结果后的站内通知渠道（#1782）：可选，路由层注入，不发短信。 */
  notifier?: Notifier;
}

/** Operator 的审核决定：通过必须带到期时间；驳回必须带理由（UAT R4 G3，#2799），reason 保持 unknown，由本命令校验。 */
export type CredentialReviewDecision =
  | { status: "verified"; expiresAt: Date }
  | { status: "rejected"; reason: unknown };

/** reviewCredential 的结果：not-found / not-pending 都不改记录；理由非法时同样不动记录、不调仓库（#2799）。 */
export type CredentialReviewResult =
  | { ok: true; credential: WorkerCredential }
  | { ok: false; reason: "not-found" | "not-pending" }
  | { ok: false; reason: "reason-invalid"; textError: TextErrorCode };

/**
 * Operator 审核 Credential（#494）：只改 pending 记录，条件更新在仓库
 * 里完成。通过时 expiresAt 必须是合法 Date 且晚于当前时间（否则抛错，
 * 属调用方 bug 而不是业务拒绝）。驳回必须带理由（UAT R4 G3，#2799）：
 * 与身份核验驳回理由同一套校验（parseRejectionReason——trim 后非空、
 * 不超 MAX_REJECTION_REASON_LENGTH、无控制字符与不可见字符），非法时
 * 记录不动、不发通知（先校验完所有输入再写库），合法时按 trim 后的
 * 原文落库。Operator 权限门禁在后续页面票。
 */
export async function reviewWorkerCredential(
  deps: CredentialReviewDeps,
  operatorId: string,
  id: string,
  decision: CredentialReviewDecision,
): Promise<CredentialReviewResult> {
  const now = deps.clock.now();
  if (decision.status === "verified") {
    if (
      !(decision.expiresAt instanceof Date) ||
      Number.isNaN(decision.expiresAt.getTime())
    ) {
      throw new Error(
        "reviewWorkerCredential: verified credential requires a valid expiresAt",
      );
    }
    if (decision.expiresAt.getTime() <= now.getTime()) {
      throw new Error(
        "reviewWorkerCredential: verified credential must expire after now",
      );
    }
    return finishReview(deps, id, {
      status: "verified",
      expiresAt: decision.expiresAt,
      reviewedBy: operatorId,
      reviewedAt: now,
    });
  }
  const parsed = parseRejectionReason(decision.reason);
  if ("error" in parsed) {
    return { ok: false, reason: "reason-invalid", textError: parsed.error };
  }
  return finishReview(deps, id, {
    status: "rejected",
    reason: parsed.text,
    reviewedBy: operatorId,
    reviewedAt: now,
  });
}

/**
 * 已通过校验的审核写仓库并通知：not-found / not-pending 记录不动也不
 * 通知；通知失败只记一条固定文案日志（理由等隐私数据不进日志）。
 */
async function finishReview(
  deps: CredentialReviewDeps,
  id: string,
  review: WorkerCredentialReview,
): Promise<CredentialReviewResult> {
  const result = await deps.repo.reviewCredential(id, review);
  // not-found / not-pending：记录没改，也不发通知。
  if (!result.ok) {
    return result;
  }
  // 通知写入失败不影响审核结果（决定同 shared.ts 的 jobAccepted）：
  // 只记一条日志，不打错误文本，不再抛出。
  if (deps.notifier) {
    try {
      await deps.notifier.publish(result.credential.workerId, {
        kind: "credentialReviewed",
        credentialId: result.credential.id,
        verified: result.credential.status === "verified",
      });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(
        `notification credentialReviewed ${result.credential.id}: ${errorName}`,
      );
    }
  }
  return result;
}

/**
 * Worker 当前有效的 Credential 类型集合：随 now 变化（过期即退出集合）。
 * 不看类型是否 active：停用类型只是不再接受新申请，已核验且未过期的
 * 记录照常有效（#493「停用只是不再被新使用」），影响 #499 Grab 与 #491 Tier。
 */
export async function validCredentialTypeIdsFor(
  repo: Repository,
  workerId: string,
  now: Date,
): Promise<Set<string>> {
  const credentials = await repo.listWorkerCredentials(workerId);
  const typeIds = new Set<string>();
  for (const credential of credentials) {
    if (isCredentialValid(credential, now)) {
      typeIds.add(credential.typeId);
    }
  }
  return typeIds;
}
