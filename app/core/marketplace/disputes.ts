// Dispute 命令（Worker 发起）与 48 小时自动 Dispute 到期规则（#466 从 marketplace.ts 拆出）。

import { isReworkExpired } from "../acceptance";
import type { Assignment } from "../ports";
import type { MarketplaceContext } from "./context";
import { preconditionOf } from "./shared";

/** Dispute 相关命令（#466）。 */
export interface DisputeCommands {
  /**
   * 该 Assignment 的 Worker 在首次打回后发起 Dispute（#103）：
   * rejected → disputed（记 disputedAt）。每个 Assignment 至多一次
   * Dispute（#547）：进过 Dispute 后被 Rework 退回返工的，不能再次
   * 发起。不碰账本、不发通知。
   */
  raiseDispute(workerId: string, assignmentId: string): Promise<Assignment>;
}

/**
 * 48 小时自动 Dispute（#103）：advanceToNow 内置规则，在 autoAcceptDue
 * 之后、注入的 dueRules 之前执行，两条内置规则互不依赖。
 * transitionAssignment 返回 undefined 说明并发下已被别人推进（Worker
 * 发起 Dispute、Rework 重交等），跳过而不是抛错中断整个推进。
 * 与 autoAcceptDue 不同：不记账（资金留在 SECURED，ADR 0004）、不通知。
 */
export async function autoDisputeDue(
  ctx: MarketplaceContext,
  now: Date,
): Promise<void> {
  const { repo } = ctx;
  for (const current of await repo.listAssignments()) {
    if (!isReworkExpired(current, now)) {
      continue;
    }
    // 每个 Assignment 至多一次 Dispute（#547）：进过 Dispute 后被 Rework
    // 退回返工的，返工窗口照算（isReworkExpired 只看 rejected 与最后
    // rejectedAt），到期不再自动进第二次 Dispute
    if (current.disputedAt !== undefined) {
      continue;
    }
    await repo.transitionAssignment(
      { ...current, status: "disputed", disputedAt: now },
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
      // Dispute 期间资金留在 SECURED（ADR 0004），不写账本、不发通知（#103）
      return next;
    },
  };
}
