// Recovery（GLOSSARY：Recovery）：Guarantee 赔付后 Worker 欠平台的
// 欠款，记在账本科目 RECOVERY:<workerId>（负余额即未结，#331）。本模块
// 实现 #333 的两条规则：
// - 扣减：Payout 时每次最多扣本次应付的 50%，扣减额向下取整到分
//  （#21 决定评论第 5 条），由 marketplace.ts 的 executePayout 调
//   recoveryDeduction 完成；
// - 滞留：Recovery 产生（或最近一次扣回）后满 90 天仍没有扣回时，
//   把该 Worker 仍为 guaranteed 的 Claim 标为 recoveryEscalated（待
//   Operator 处理，核销 / 催收在 #162）。90 天按 Worker 计（#333
//   decided 评论），起点是该科目上最近一条账的时刻。#759 起第二类
//   滞留对象：另派返修产生的 Recovery 记在返修单上
//  （recoveryEscalatedAt），Claim 仍是 closed、不新增状态流转
//  （#460 决定 Q2 = A）。#1023 起余额 ≥ 0（已扣清）的 Worker 名下
//   在扫描范围的单写 recoverySettledAt（已结清），之后不再被本规则
//   全量扫描。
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
 * 90 天滞留规则（#333 验收 3；#759 起加返修单）：注入 createMarketplace
 * 的 dueRules，在 advanceToNow 的 exclusive("advance") 锁里执行——规则
 * 内部不能再调 repo.exclusive，否则死锁。把仍为 guaranteed、且
 * RECOVERY:<workerId> 有未结欠款的 Claim 标为 recoveryEscalated（待
 * Operator 处理，#162），滞留起点是该科目上最近一条账（产生或扣回）的
 * 时刻，按 Worker 计。#759 起同一 Worker 名下另派返修已完成的返修单
 *（originalWorkerId 取 Claim 的 workerId）写 recoveryEscalatedAt，
 * Claim 仍是 closed、不新增状态流转（#460 决定 Q2 = A）。两类欠款同一
 * 科目、按 Worker 汇总：同一 Worker 的 Claim 和返修单在同一次判断里
 * 一起标。标记只加状态 / 时间戳；标过后 Payout 仍继续扣，扣回也不把
 * 状态改回去。#1023 起：余额 ≥ 0（已扣清）的 Worker，给他名下仍在
 * 扫描范围的单写 recoverySettledAt，之后这些单不再进入候选列表；结清
 * 后又欠新款时只有新单被扫描。每条 Claim / 返修单独 try/catch：一条
 * 失败不拖垮其他（安全与部署约定）；日志只写 id 与错误类型，不打
 * description。
 */
export function recoveryStaleRule(deps: {
  repo: Repository;
  store: WarrantyClaimStore;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    const claims = await deps.store.listEscalatableClaims();
    const escalatableRepairs = await deps.store.listEscalatableRepairs();
    // 按 Worker 汇总两类滞留对象（欠款按 Worker 计，不按单）
    const byWorker = new Map<
      string,
      { claims: typeof claims; repairs: typeof escalatableRepairs }
    >();
    const groupOf = (workerId: string) => {
      let group = byWorker.get(workerId);
      if (group === undefined) {
        group = { claims: [], repairs: [] };
        byWorker.set(workerId, group);
      }
      return group;
    };
    for (const claim of claims) {
      groupOf(claim.workerId).claims.push(claim);
    }
    for (const escalatable of escalatableRepairs) {
      groupOf(escalatable.originalWorkerId).repairs.push(escalatable);
    }
    // 两类都空才返回：只有返修欠款的 Worker 也要被检查（#759）
    if (byWorker.size === 0) {
      return;
    }
    // 账本按账户读（#3560 拆 4）：规则只看涉事 Worker 的 RECOVERY 科目
    //（余额 + lastEventAt 都按账户过滤），不整表读。
    const entries = await deps.repo.listLedgerEntriesForAccounts(
      [...byWorker.keys()].map((workerId) => `RECOVERY:${workerId}`),
    );
    const accountBalances = balances(entries);
    for (const [workerId, group] of byWorker) {
      const account = `RECOVERY:${workerId}`;
      // 负余额才是未结欠款（ledger.ts 科目约定）；余额 ≥ 0 说明该 Worker
      // 名下的欠款都已扣清（guaranteed / completed 的单在入账的同一个
      // 事务里写，#1023）：给仍在扫描范围的单写上结清时刻，之后不再
      // 进入候选列表，扣清过的单不被全量重复扫描。
      const outstanding = -(accountBalances.get(account) ?? 0);
      if (outstanding <= 0) {
        for (const claim of group.claims) {
          try {
            // 前置条件（仍是 guaranteed 且未结清）由 markClaimRecoverySettled
            // 自带，防并发推进时重复写或覆盖
            await deps.store.markClaimRecoverySettled(claim.id, now);
          } catch (error) {
            const errorName = error instanceof Error ? error.name : typeof error;
            console.error(
              `recovery settlement failed for claim ${claim.id}: ${errorName}`,
            );
          }
        }
        for (const { repair } of group.repairs) {
          try {
            // 前置条件（结清时刻为空）由 markRepairRecoverySettled 自带
            await deps.store.markRepairRecoverySettled(repair.id, now);
          } catch (error) {
            const errorName = error instanceof Error ? error.name : typeof error;
            console.error(
              `recovery settlement failed for repair ${repair.id}: ${errorName}`,
            );
          }
        }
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
      for (const claim of group.claims) {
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
      for (const { repair } of group.repairs) {
        try {
          // 前置条件（completed 且未标过）由 markRepairRecoveryEscalated
          // 自带，防并发重复标记
          await deps.store.markRepairRecoveryEscalated(repair.id, now);
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(
            `recovery escalation failed for repair ${repair.id}: ${errorName}`,
          );
        }
      }
    }
  };
}
