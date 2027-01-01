// Requester 以 Organization 身份对 Worker 的操作补写审计（#3105，Audit
// Log 8/11；#3709 加标记 / 撤销 Worker；#3710 从工单页抽出来，给工单页
// 与「我的工人」页共用——路由模块之间不互相 import）。操作成功后补写
// 一条审计（ADR 0027）：actor 是当前登录的用户，数据主体是 Assignment
// 的 Worker，对象是这条 Assignment，范围是该 Organization，理由不随操作
// 填写。命令先跑（runAudited 先 fn 后算条目并校验，与命令同事务），命令
// 抛错即不写——被拒 / 409 的操作天然不落审计。个人单（onBehalfOf 为空）
// 不写，也不为它开事务。
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";

/** Organization 名下的操作：包住命令调用，成功后按 orgId 计算审计条目；
 *  个人单直接跑命令，不碰审计存储。orgId 以参数传给回调，避免闭包里
 *  string | undefined 的收窄问题。只包会写的那一个命令调用：fn 跑在审计
 *  事务里，在外面已有事务时 runAudited 会抛错，查询和 409 预检放在调用
 *  它之前。 */
export function auditedIfOrg<T>(
  onBehalfOf: string | undefined,
  entriesFor: (orgId: string) => readonly AuditEntry[],
  fn: () => Promise<T>,
): Promise<T> {
  if (onBehalfOf === undefined) {
    return fn();
  }
  return getServerAuditLog().runAudited(() => entriesFor(onBehalfOf), fn);
}

/** 对 Worker（数据主体）的 Assignment（对象）的一次操作。 */
export function workerAuditEntry(
  actorUserId: string,
  action: AuditAction,
  workerId: string,
  assignmentId: string,
  orgId: string,
): AuditEntry {
  return {
    actor: { kind: "user", userId: actorUserId },
    action,
    subject: { type: "user", id: workerId },
    object: { type: "assignment", id: assignmentId },
    scopeOrganizationId: orgId,
    reason: null,
  };
}
