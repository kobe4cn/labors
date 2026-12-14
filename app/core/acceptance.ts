import { isPhotoUpload, MAX_PHOTOS } from "./photo-limits";
import type { Assignment, Rejection } from "./ports";

/**
 * Requester 在 Worker 提交 Completion Evidence 后既不验收也不打回的
 * 自动 Acceptance 时限（GLOSSARY：Acceptance）。从最近一次提交的
 * evidence.submittedAt 起算；到期由 advanceToNow 驱动，没有定时器。
 */
export const ACCEPTANCE_WINDOW_MS = 72 * 3600_000;

/** 到期判定：evidenceSubmitted 且距最近一次提交满 72 小时。 */
export function isAcceptanceDue(assignment: Assignment, now: Date): boolean {
  if (assignment.status !== "evidenceSubmitted") {
    return false;
  }
  // evidenceSubmitted 的 Assignment 必有 evidence；再判一次是防御非法状态。
  const submittedAt = assignment.evidence?.submittedAt;
  if (submittedAt === undefined) {
    return false;
  }
  return now.getTime() - submittedAt.getTime() >= ACCEPTANCE_WINDOW_MS;
}

/**
 * 72 小时窗口剩 12 小时（距提交满 60 小时）时给 Requester 发验收提醒
 * （#104，父票 #17 上 sandcastle:decided 第 2 条选 A）：每次提交各提醒
 * 一次，一次推进直接越过 72 小时不补发。
 */
export const REMINDER_BEFORE_MS = 12 * 3600_000;

/**
 * 提醒判定：evidenceSubmitted、有 evidence、本次提交还没提醒过
 * （reminderSentAt 为空或早于 submittedAt——Rework 重交用 {...current}
 * 会把旧值带过来，必须和 submittedAt 比），且 now 落在
 * [submittedAt + 60h, submittedAt + 72h) 内。保留 < 72h 上限后，
 * 一次推进越过 72 小时时即使规则顺序变化也不会补发。
 */
export function isReminderDue(assignment: Assignment, now: Date): boolean {
  if (assignment.status !== "evidenceSubmitted") {
    return false;
  }
  const submittedAt = assignment.evidence?.submittedAt;
  if (submittedAt === undefined) {
    return false;
  }
  const remindedForThisSubmission =
    assignment.reminderSentAt !== undefined &&
    assignment.reminderSentAt.getTime() >= submittedAt.getTime();
  if (remindedForThisSubmission) {
    return false;
  }
  const dueAt = submittedAt.getTime() + ACCEPTANCE_WINDOW_MS;
  return now.getTime() >= dueAt - REMINDER_BEFORE_MS && now.getTime() < dueAt;
}

/** 打回理由长度上限（UTF-16 码元数）；父票 #17 上 sandcastle:decided 的局部取舍。 */
export const MAX_REJECTION_REASON_LENGTH = 500;

/**
 * 首次打回后 Worker 的 Rework 时限（GLOSSARY：Rework）：从最后一次
 * rejectedAt 起算，满 48 小时未重交则由 advanceToNow 自动进入 Dispute。
 */
export const REWORK_WINDOW_MS = 48 * 3600_000;

/** 到期判定：rejected 且距最后一次打回满 48 小时（>=，与 72 小时规则一致）。 */
export function isReworkExpired(assignment: Assignment, now: Date): boolean {
  if (assignment.status !== "rejected") {
    return false;
  }
  // 多条时取最后一条；rejected 的 Assignment 必有打回记录，
  // 再判一次是防御非法状态。
  const lastRejectedAt = assignment.rejections.at(-1)?.rejectedAt;
  if (lastRejectedAt === undefined) {
    return false;
  }
  return now.getTime() - lastRejectedAt.getTime() >= REWORK_WINDOW_MS;
}

/**
 * 校验 Requester 的打回输入（外部输入，#102）：理由必须是非空、不超过
 * 500 字符的文本，照片至少一张。失败抛 Error，调用方在抛错前不得产生
 * 任何副作用（不上传照片、不写 rejections）。
 */
export function validateRejection(input: unknown): void {
  if (typeof input !== "object" || input === null) {
    throw new Error("rejection input must be an object");
  }
  const { reason, photos } = input as { reason?: unknown; photos?: unknown };
  if (typeof reason !== "object" || reason === null) {
    throw new Error("rejection reason must be an object");
  }
  const text = (reason as { text?: unknown }).text;
  if (typeof text !== "string") {
    throw new Error("rejection reason text must be a string");
  }
  if (text.length === 0 || text.trim().length === 0) {
    throw new Error("rejection reason must not be empty or blank");
  }
  if (text.length > MAX_REJECTION_REASON_LENGTH) {
    throw new Error(
      `rejection reason must not exceed ${MAX_REJECTION_REASON_LENGTH} characters`,
    );
  }
  // C0 控制字符（含 TAB、LF、CR、NUL）与 DEL 全部挡下：打回理由是单行
  // 文本，与 chat 放行 LF 不同；也不做 CRLF 规范化，保证照原文保存。
  // NUL 必须挡掉：PostgreSQL 的 text 和 jsonb 都不接受 NUL。
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error("rejection reason must not contain control characters");
  }
  if (!Array.isArray(photos) || photos.length < 1) {
    throw new Error("rejection photos must be a non-empty array");
  }
  // 张数上限（#138）：恶意输入一次传上万张会全部真实上传、占用存储。
  // 上限取值与完工证据、表单层共用同一份 MAX_PHOTOS。
  if (photos.length > MAX_PHOTOS) {
    throw new Error(
      `rejection photos must not exceed ${MAX_PHOTOS} photos`,
    );
  }
  // 元素必须是照片载荷（PhotoUpload）：裸字节 / 字符串是旧形式，对象
  // 形式只认 data 是 Uint8Array 的（#1402，与完工证据、Dispute 说明的
  // 照片同一份判定）；contentType 不在这里校验，由 put 前的白名单处理。
  // 夹着别的类型会让 put 中途失败，前几张已经上传、留下没有
  // Assignment 引用的孤儿照片。
  if (photos.some((photo) => !isPhotoUpload(photo))) {
    throw new Error("rejection photos must contain only photo payloads");
  }
}

/**
 * 这次打回会不会直接开 Dispute（#990）：已经打回过一次（rejections 至少
 * 一条）的 Assignment 再打回不再是 Rework，而是进 Dispute 由 Operator
 * 裁决。nextAfterRejection 与 Requester 详情页的第二轮文案共用这一判定。
 */
export function rejectionOpensDispute(
  current: Pick<Assignment, "rejections">,
): boolean {
  return current.rejections.length >= 1;
}

/**
 * 打回后的下一个状态（#102）：第一次打回 → rejected（Rework，Worker 可
 * 重交 Completion Evidence）；第二次打回 → disputed（每个 Assignment 至
 * 多一次 Dispute，GLOSSARY）。按已有 rejections 条数判断，不按当前状态。
 */
export function nextAfterRejection(
  current: Assignment,
  rejection: Rejection,
  now: Date,
): Assignment {
  const rejections = [...current.rejections, rejection];
  if (rejectionOpensDispute(current)) {
    return { ...current, status: "disputed", disputedAt: now, rejections };
  }
  return { ...current, status: "rejected", rejections };
}
