// Recovery（GLOSSARY：Recovery）：Guarantee 赔付后 Worker 欠平台的
// 欠款，记在账本科目 RECOVERY:<workerId>（负余额即未结，#331）。本模块
// 实现 #333 的两条规则：
// - 扣减：Payout 时每次最多扣本次应付的 50%，扣减额向下取整到分
//  （#21 决定评论第 5 条），由 marketplace.ts 的 executePayout 调
//   recoveryDeduction 完成；
// - 滞留：Recovery 产生（或最近一次扣回）后满 90 天仍没有扣回时，
//   把该 Worker 仍为 guaranteed 的 Claim 标为 recoveryEscalated（待
//   Operator 处理，核销 / 催收在 #162）。90 天按 Worker 计（#333
//   decided 评论），起点是该科目上最近一条账的时刻。
// ADR 0004 边界 3：Guarantee 由平台资金赔付，不从 Worker 未结的
// PAYABLE: 预扣，也不延后支付 Job 价格——扣回只发生在 Payout 时。
import { balances, type LedgerEntry } from "./ledger";
import type { Cents } from "./money";
import type { Repository } from "./ports";
import type { WarrantyClaimStore } from "./warranty-claim";

/** Recovery 产生（或最近一次扣回）后满多少天没有扣回就交 Operator 处理。 */
export const RECOVERY_STALE_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * 本次 Payout 的 Recovery 扣减额：min(未结余额, floor(应付 × 50%))。
 * 未结余额 ≤ 0（没有欠款）或应付 ≤ 0 时返回 0。奇数分向下取整
 * （#21 决定评论第 5 条），保证实付与扣减额都是整数分。
 */
export function recoveryDeduction(payable: Cents, outstanding: Cents): Cents {
  if (payable <= 0 || outstanding <= 0) {
    return 0;
  }
  return Math.min(outstanding, Math.floor(payable / 2));
}

/**
 * Recovery 是否滞留：距最近一次账目（产生或扣回）满 90 天（含）为真，
 * 差 1ms 仍为假。
 */
export function isRecoveryStale(lastEventAt: Date, now: Date): boolean {
  return now.getTime() - lastEventAt.getTime() >= RECOVERY_STALE_MS;
}

/**
 * Worker 的未结 Recovery 余额（#334，「我的工单」只读展示）：
 * `RECOVERY:<workerId>` 科目的负余额（账本约定：负即欠着，见
 * ledger.ts 头注释），正余额（理论上不该出现）按 0 处理。只算传入
 * workerId 自己的科目，别的 Worker 的欠款天然不计入。
 */
export function outstandingRecovery(
  entries: readonly LedgerEntry[],
  workerId: string,
): Cents {
  return Math.max(0, -(balances(entries).get(`RECOVERY:${workerId}`) ?? 0));
}

/**
 * 90 天滞留规则（#333 验收 3）：注入 createMarketplace 的 dueRules，在
 * advanceToNow 的 exclusive("advance") 锁里执行——规则内部不能再调
 * repo.exclusive，否则死锁。把仍为 guaranteed、且 RECOVERY:<workerId>
 * 有未结欠款的 Claim 标为 recoveryEscalated（待 Operator 处理，#162），
 * 滞留起点是该科目上最近一条账（产生或扣回）的时刻，按 Worker 计。
 * 标记只加状态不改时间戳；标过后 Payout 仍继续扣，扣回也不把状态改
 * 回去。每条 Claim 单独 try/catch：一条失败不拖垮其他 Claim（安全与
 * 部署约定）；日志只写 claim id 与错误类型，不打 description。
 */
export function recoveryStaleRule(deps: {
  repo: Repository;
  store: WarrantyClaimStore;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    const claims = await deps.store.listByStatuses(["guaranteed"]);
    const byWorker = new Map<string, typeof claims>();
    for (const claim of claims) {
      const list = byWorker.get(claim.workerId);
      if (list === undefined) {
        byWorker.set(claim.workerId, [claim]);
      } else {
        list.push(claim);
      }
    }
    if (byWorker.size === 0) {
      return;
    }
    const entries = await deps.repo.listLedgerEntries();
    const accountBalances = balances(entries);
    for (const [workerId, workerClaims] of byWorker) {
      const account = `RECOVERY:${workerId}`;
      // 负余额才是未结欠款（ledger.ts 科目约定）；扣清的 Worker 不标
      const outstanding = -(accountBalances.get(account) ?? 0);
      if (outstanding <= 0) {
        continue;
      }
      let lastEventAt: Date | undefined;
      for (const entry of entries) {
        const touchesAccount = entry.from === account || entry.to === account;
        if (touchesAccount && (lastEventAt === undefined || entry.at > lastEventAt)) {
          lastEventAt = entry.at;
        }
      }
      if (lastEventAt === undefined || !isRecoveryStale(lastEventAt, now)) {
        continue;
      }
      for (const claim of workerClaims) {
        try {
          // 前置状态条件（仍是 guaranteed 才改）防并发推进
          await deps.store.transition(claim.id, ["guaranteed"], {
            status: "recoveryEscalated",
          });
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(
            `recovery escalation failed for claim ${claim.id}: ${errorName}`,
          );
        }
      }
    }
  };
}
