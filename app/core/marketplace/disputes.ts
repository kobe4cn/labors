// Dispute 命令（Worker 发起）与 48 小时到期规则：首次打回的自动 Dispute
//（#103）与 Rework 满 48 小时未重交的自动退回（#2396，#466 从 marketplace.ts 拆出）。

import { isReworkExpired, REWORK_WINDOW_MS } from "../acceptance";
import type { DisputeRecord } from "../dispute";
import type { Assignment } from "../ports";
import type { MarketplaceContext } from "./context";
import {
  preconditionOf,
  publishDisputeToEach,
  recipientsFor,
} from "./shared";

/**
 * 进入 Dispute 的站内通知（#1781）：Requester 一侧按 ADR 0007 的
 * recipientsFor 展开（个人发本人、Organization 发发布 Member 或管理员），
 * Worker 另发 workerId。发送骨架见 publishDisputeToEach：查收件人或
 * publish 失败都只记日志、不抛出——raiseDispute 已成功落库，autoDisputeDue 更是在 advanceToNow
 * 的锁里，一个收件人失败不能拖垮命令或挡住后面的收件人。
 */
async function notifyDisputeOpened(
  ctx: MarketplaceContext,
  assignment: Assignment,
): Promise<void> {
  await publishDisputeToEach(
    ctx.notifier,
    "disputeOpened",
    assignment,
    () => recipientsFor(ctx, assignment.requesterId, assignment.jobId),
    [assignment.workerId],
  );
}

/** Dispute 相关命令（#466）。 */
export interface DisputeCommands {
  /**
   * 该 Assignment 的 Worker 在首次打回后发起 Dispute（#103）：
   * rejected → disputed（记 disputedAt）。每个 Assignment 至多一次
   * Dispute（#547）：进过 Dispute 后被 Rework 退回返工的，不能再次
   * 发起。不写账本，发站内通知（#1781）。
   */
  raiseDispute(workerId: string, assignmentId: string): Promise<Assignment>;
}

/**
 * Rework 下达满 48 小时未重交的到期判定（#2396）：从 Rework 裁决下达
 * 时刻（reworkOrderedAt）起算，不是最后一次 rejectedAt——orderRework
 * 不追加打回条目（dispute.ts 的 orderReworkAndReject），按 rejectedAt
 * 算 Rework 一下达就已到期。只认仍在 rejected、带 disputedAt（进过
 * Dispute，#547）、记录没提交过裁决也没确认的单子；到期用 >=（与
 * 72 小时规则一致）。候选记录先经 listReworkExpiring 按这三个记录条件
 * 一次查出，这里再判一遍是防御非法状态（口径同 isAcceptanceDue）。
 */
export function isDisputeReworkExpired(
  assignment: Assignment,
  record: Pick<
    DisputeRecord,
    "reworkOrderedAt" | "verdictKind" | "confirmedAt"
  >,
  now: Date,
): boolean {
  if (assignment.status !== "rejected") {
    return false;
  }
  if (assignment.disputedAt === undefined) {
    return false;
  }
  if (
    record.reworkOrderedAt === undefined ||
    record.verdictKind !== undefined ||
    record.confirmedAt !== undefined
  ) {
    return false;
  }
  return now.getTime() - record.reworkOrderedAt.getTime() >= REWORK_WINDOW_MS;
}

/**
 * 48 小时到期规则（advanceToNow 内置，在 autoAcceptDue 之后、注入的
 * dueRules 之前执行，内置规则互不依赖）。两条互不重叠，按 disputedAt
 * 分流：
 * - 首次打回（没有 disputedAt，#103）：isReworkExpired 到期即自动
 *   Dispute，记 disputedAt，发站内通知（#1781）。
 * - 进过 Dispute 被退回返工的（带 disputedAt，#547）：不再自动进第二次
 *   Dispute；Rework 下达满 48 小时仍未重交的自动退回 disputed（#2396），
 *   交给 Operator 用资金类裁决终裁。disputedAt 不改写（还是同一次
 *   Dispute）、不写账本（资金留在 SECURED，ADR 0004）、不发通知
 *  （#433 的 sandcastle:decided）。
 * transitionAssignment 返回 undefined 说明并发下已被别人推进（Worker
 * 发起 Dispute、Rework 重交等），跳过而不是抛错中断整个推进。
 */
export async function autoDisputeDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo } = ctx;
  // Rework 到期的候选一次查出（#2396）：不按单逐条查 Dispute 记录，
  // 查库次数不随返工中的单子数增长；按 assignmentId 建索引只是内存
  // 查找，不产生查库。
  const expiringById = new Map(
    (await ctx.disputes.listReworkExpiring(now)).map((record) => [
      record.assignmentId,
      record,
    ]),
  );
  // 窄读（#3541）：两条分支的判定（isReworkExpired / isDisputeReworkExpired）
  // 第一行都要求 rejected，写入前置条件也是 preconditionOf("rejected")，
  // 按状态预过滤不会漏行，不再整表读。
  for (const current of await repo.listAssignmentsByStatusOrIds(
    ["rejected"],
    [],
  )) {
    if (current.disputedAt === undefined) {
      // 首次打回满 48 小时未重交：自动 Dispute（#103）
      if (!isReworkExpired(current, now)) {
        continue;
      }
      const next = await repo.transitionAssignment(
        { ...current, status: "disputed", disputedAt: now },
        preconditionOf("rejected", current),
      );
      // 通知只跟落库成功的那一次推进：返回 undefined（并发下已被别人
      // 推进）时不发，见函数头注释
      if (next !== undefined) {
        await notifyDisputeOpened(ctx, next);
      }
      continue;
    }
    // 带 disputedAt 的 rejected 是返工中的单子：满 48 小时未重交自动
    // 退回（#2396）；没下过 Rework（没有到期候选）的照旧跳过（#547）
    const record = expiringById.get(current.id);
    if (record === undefined || !isDisputeReworkExpired(current, record, now)) {
      continue;
    }
    await repo.transitionAssignment(
      { ...current, status: "disputed" },
      preconditionOf("rejected", current),
    );
  }
}

export function createDisputeCommands(ctx: MarketplaceContext): DisputeCommands {
  const { clock, repo } = ctx;

  return {
    async raiseDispute(workerId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (current.status !== "rejected" || current.workerId !== workerId) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be disputed by worker ${workerId}`,
        );
      }
      // 每个 Assignment 至多一次 Dispute（#547）：进过 Dispute 后被
      // Rework 退回返工的（status 又回到 rejected），不能再次发起
      if (current.disputedAt !== undefined) {
        throw new Error(
          `assignment ${assignmentId} has already been disputed`,
        );
      }
      const now = clock.now();
      const next = await repo.transitionAssignment(
        { ...current, status: "disputed", disputedAt: now },
        // rejections 条数一起比：读到的快照若已被重交等推进，旧快照推不动
        preconditionOf("rejected", current),
      );
      if (next === undefined) {
        throw new Error(`assignment ${assignmentId} is no longer rejected`);
      }
      // Dispute 期间资金留在 SECURED（ADR 0004），不写账本；站内通知
      // 双方（#1781），失败不拖垮命令
      await notifyDisputeOpened(ctx, next);
      return next;
    },
  };
}
