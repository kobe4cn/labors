import type { Assignment } from "./ports";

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
