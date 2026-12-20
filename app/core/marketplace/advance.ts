// advanceToNow：在 exclusive("advance") 锁内按顺序跑内置到期规则与注入的 dueRules（#466 从 marketplace.ts 拆出）。

import {
  autoAcceptDue,
  autoRejectVariationDue,
  remindDue,
} from "./acceptance";
import type { MarketplaceContext } from "./context";
import { autoDisputeDue } from "./disputes";
import { remindExpiryDue } from "./expiry-reminder";

/** 推进时间的命令（#466）。 */
export interface AdvanceCommands {
  /**
   * 推进到当前时间：读取 Clock，按注册顺序执行到期规则，
   * 全部成功后记录上次推进时间。时钟不动时重复调用幂等，回拨时抛错。
   */
  advanceToNow(): Promise<void>;
}

export function createAdvanceCommands(ctx: MarketplaceContext): AdvanceCommands {
  const { clock, repo, dueRules } = ctx;

  return {
    async advanceToNow() {
      // 时钟与 SystemState 都在锁内读：后拿到锁的进程必须看到先到者
      // 保存的推进时间，才能靠「时钟不动」分支不重复执行规则；
      // 在锁外读会拿到更早的快照而误判（甚至误抛 clock moved backwards）。
      return repo.exclusive("advance", async () => {
        const now = clock.now();
        const state = await repo.getSystemState();
        if (state !== undefined) {
          if (now.getTime() < state.lastAdvancedAt.getTime()) {
            throw new Error(
              `clock moved backwards: now ${now.toISOString()} is before last advance ${state.lastAdvancedAt.toISOString()}`,
            );
          }
          // 时钟不动：上次已按同一时间跑过规则，直接返回保持幂等
          if (now.getTime() === state.lastAdvancedAt.getTime()) {
            return;
          }
        }
        // 内置规则（72 小时自动 Acceptance、48 小时自动 Dispute 与
        // Rework 满 48 小时未重交自动退回 disputed（#2396）、剩 12
        // 小时验收提醒、2 小时 Variation 超时拒绝、过期前 24 小时加价
        // 提醒）在注入的 dueRules 之前执行；加价提醒排在最后：同一轮里
        // 注册了 Time Window 过期（#391）的 Job 也是先提醒再过期
        await autoAcceptDue(ctx, now);
        await autoDisputeDue(ctx, now);
        await remindDue(ctx, now);
        await autoRejectVariationDue(ctx, now);
        await remindExpiryDue(ctx, now);
        for (const rule of dueRules) {
          await rule(now);
        }
        // 规则全部成功后才记录：中途失败时下次从旧时间重跑
        await repo.saveSystemState({ lastAdvancedAt: now });
      });
    },
  };
}
