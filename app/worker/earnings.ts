// Worker 收入页的汇总口径（#686 拆 1/3，只读，不写账本）：从本人的
// Assignment、账本快照与 Payout 批次算五个数——锁定中、待打款、转账中、
// 未结 Recovery、已打款累计——和本人的 Payout 记录（倒序）。#686 的口径：
// - locked：本人状态在 IN_PROGRESS_STATUSES 或 disputed 的 Assignment，
//   各取 SECURED:<jobId> 余额（已含批准的 Variation），只加正数。
//   Secured Amount 没有对应列，只能从账本取；开始前放弃不记账，同一笔
//   SECURED 会留给这单后来的接单人，所以必须按本人的 Assignment 状态
//   过滤、按 jobId 去重，withdrawn 的排除。
// - payable：PAYABLE:<workerId> 余额，负数按 0（负余额是 Recovery 扣回
//   后的未结，不在待打款里，见 planPayout 头注释）。
// - recoveryOutstanding / recoveryNextDeduction：直接复用 #334 / #375 的
//   同一份算法（outstandingRecovery、planPayout），保证「我的」页与
//   Operator 打款弹窗看到的口径一致。
// - inTransfer：`PAYOUT_PENDING:<workerId>` 余额（#1308）。runPayout 建批
//   只记 PAYABLE → PAYOUT_PENDING，财务登记转账（#1311）后才进 PAIDOUT。
// - paidTotal：`PAIDOUT:<workerId>` 余额（#1308）。不从 Payout 记录累加：
//   新批次的明细在批次行里、jsonb lines 是空的，待转账的钱也不算已打款。
// - payouts：老批次（#1307 之前调网关建的，明细在 jsonb lines）从 Payout
//   记录里筛本人那行，amount 是实付；新批次按批次行合并进来（#1705，
//   调用方经 listPayoutLinesForWorker 读入 batchLines，账号只有掩码），
//   待转账 / 已转账的行都显示并带状态，转账失败的行不出现。老批次直接
//   记 PAIDOUT（app/core/reconciliation.ts 同口径），按已转账显示。
//   recovered 缺（老批次没有该字段）或为 0 时不写这个键（页面不显示这
//   一列的值）。
// 金额都是敏感数据：调用方（路由 loader）只下发本函数的返回对象，
// 不带账本条目、余额表或批次的 reference / operatorId。
import type { Cents } from "../core/money";
import { balances, type LedgerEntry } from "../core/ledger";
import { planPayout } from "../core/payout-summary";
import { outstandingRecovery } from "../core/recovery";
import { IN_PROGRESS_STATUSES } from "../core/grab-limits";
import type { Assignment, Payout, WorkerPayoutLine } from "../core/ports";

/** 本人的一次 Payout 记录行：老批次 id 与批次同源（一次批次本人最多
 *  一行），新批次行用批次行 id。 */
export interface WorkerEarningsPayout {
  id: string;
  at: Date;
  /** 实付金额（已扣本次 Recovery）。 */
  amount: Cents;
  /** 本次扣回的 Recovery；缺或为 0 时不写这个键，页面不显示。 */
  recovered?: Cents;
  /** 行状态：老批次按已转账显示；转账失败的批次行不在这里。 */
  status: "pending" | "paid";
}

export interface WorkerEarnings {
  /** 锁定中：进行中 / Dispute 未结案的单的 Secured Amount 之和。 */
  locked: Cents;
  /** 待打款：PAYABLE 正余额（负按 0）。 */
  payable: Cents;
  /** 未结 Recovery 余额（#334）。 */
  recoveryOutstanding: Cents;
  /** 下一次打款会扣回的 Recovery（与 planPayout 的 recovered 一致）。 */
  recoveryNextDeduction: Cents;
  /** 转账中：已入「待转账」批次、财务还没登记转账的钱（PAYOUT_PENDING 余额）。 */
  inTransfer: Cents;
  /** 已打款累计：PAIDOUT 余额（财务登记转账后的钱）。 */
  paidTotal: Cents;
  /**
   * 本人的 Payout 记录（按时间倒序）：老批次从 jsonb lines 筛本人那行，
   * 新批次按批次行合并（待转账 / 已转账带状态，失败行不出现）；at 相同
   * 保写入序。
   */
  payouts: WorkerEarningsPayout[];
}

/** 算 Worker 收入页的汇总与 Payout 记录（纯函数，空数据得全 0）。 */
export function workerEarnings(
  workerId: string,
  assignments: readonly Assignment[],
  ledgerEntries: readonly LedgerEntry[],
  payouts: readonly Payout[],
  batchLines: readonly WorkerPayoutLine[],
): WorkerEarnings {
  const snapshot = balances(ledgerEntries);
  // 先收本人「进行中 / disputed」的 jobId 再取余额：同一笔 SECURED 可能
  // 被两个 Worker 的 Assignment 指到（放弃后别人接手），Set 去重后只数
  // 属于本人状态的那部分。
  const activeJobIds = new Set<string>();
  for (const a of assignments) {
    if (a.workerId !== workerId) {
      continue;
    }
    const inProgress = IN_PROGRESS_STATUSES.includes(a.status);
    if (inProgress || a.status === "disputed") {
      activeJobIds.add(a.jobId);
    }
  }
  let locked: Cents = 0;
  for (const jobId of activeJobIds) {
    // 只加正数：资金类裁决确认后 Assignment 仍是 disputed（app/core/
    // dispute.ts 头注释），已结案只能靠 SECURED 余额为 0 排除。
    const secured = snapshot.get(`SECURED:${jobId}`) ?? 0;
    if (secured > 0) {
      locked += secured;
    }
  }
  const payable = Math.max(0, snapshot.get(`PAYABLE:${workerId}`) ?? 0);
  // 与 Operator 打款共用同一份计划：下次扣回额就是 planPayout 里本人
  // 那行的 recovered（没有应付时没有这行，按 0）。
  const planLine = planPayout(ledgerEntries).lines.find(
    (l) => l.workerId === workerId,
  );
  const rows: WorkerEarningsPayout[] = [];
  for (const p of payouts) {
    for (const l of p.lines) {
      if (l.workerId !== workerId) {
        continue;
      }
      rows.push({
        id: p.id,
        at: p.at,
        amount: l.amount,
        ...(l.recovered !== undefined && l.recovered > 0
          ? { recovered: l.recovered }
          : {}),
        // 老批次调网关直接转出（PAYABLE → PAIDOUT），按已转账显示。
        status: "paid",
      });
    }
  }
  // 新批次的批次行（#1705）：待转账 / 已转账的行并进记录带状态；转账
  // 失败的行不显示（钱已退回 PAYABLE，回到待打款里）。batchLines 是
  // Worker 自己的读法（掩码账号），仍按 workerId 过滤兜一层。
  for (const l of batchLines) {
    if (l.workerId !== workerId || l.status === "failed") {
      continue;
    }
    rows.push({
      id: l.id,
      at: l.payoutAt,
      amount: l.amount,
      ...(l.recovered > 0 ? { recovered: l.recovered } : {}),
      status: l.status,
    });
  }
  rows.sort((a, b) => b.at.getTime() - a.at.getTime());
  return {
    locked,
    payable,
    recoveryOutstanding: outstandingRecovery(ledgerEntries, workerId),
    recoveryNextDeduction: planLine?.recovered ?? 0,
    inTransfer: snapshot.get(`PAYOUT_PENDING:${workerId}`) ?? 0,
    paidTotal: snapshot.get(`PAIDOUT:${workerId}`) ?? 0,
    payouts: rows,
  };
}
