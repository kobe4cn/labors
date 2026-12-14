// Payout 领域类型与 PayoutRepository（#466 从 ports.ts 拆出）。

import type { Cents } from "../money";

/** Operator 触发的一次 Payout（GLOSSARY：Payout）里的单笔转账。 */
export interface PayoutLine {
  workerId: string;
  /** 实付金额：应付减去本次扣回的 Recovery（#333）。 */
  amount: Cents;
  /** 本次扣回的未结 Recovery 扣减额（#333）；历史 Payout 没有该字段。 */
  recovered?: Cents;
  /** 支付网关返回的转账引用。 */
  reference: string;
}

/**
 * Operator 触发的一次 Payout（GLOSSARY：Payout）：把触发时刻之前的
 * Acceptance 应付（PAYABLE 余额）按 Worker 汇总转出。
 */
export interface Payout {
  id: string;
  /** 批次序号（payouts.seq，建批顺序）；两个实现都按它读出。 */
  seq: number;
  at: Date;
  operatorId: string;
  lines: PayoutLine[];
}

/** Payout 批次行（payout_lines）的状态：待转账 / 已转账 / 失败（#1307）。 */
export type PayoutLineStatus = "pending" | "paid" | "failed";

/**
 * Payout 批次里一位 Worker 的一行（#1307）：金额、建批那一刻的收款
 * 户名与账号快照、这一行覆盖的 PAYABLE 账本条目 id。快照按建批时刻
 * 取：导出文件与批次一致，不随后续改绑付款方式变化（#24）。
 */
export interface PayoutBatchLine {
  id: string;
  payoutId: string;
  /** 批次内行号，从 1 起按传入顺序分配。 */
  lineNo: number;
  workerId: string;
  /** 实付金额：应付减去本次扣回的 Recovery（#333）。 */
  amount: Cents;
  /** 本次扣回的未结 Recovery 扣减额（#333）。 */
  recovered: Cents;
  status: PayoutLineStatus;
  /** 建批那一刻的收款户名快照。 */
  accountName: string;
  /** 建批那一刻的收款账号快照。 */
  accountNumber: string;
  /** 这一行覆盖的 PAYABLE 账本条目 id。 */
  payableEntryIds: string[];
}

/** savePayoutWithLines 的行入参：id、批次归属、行号与初始状态由 Repository 分配。 */
export type NewPayoutBatchLine = Omit<
  PayoutBatchLine,
  "id" | "payoutId" | "lineNo" | "status"
>;

/** Payout 批次的持久化（#466 从 Repository 拆出）。 */
export interface PayoutRepository {
  /** 保存一次 Payout，id 与批次序号由 Repository 分配。 */
  savePayout(payout: Omit<Payout, "id" | "seq">): Promise<Payout>;
  /**
   * 同一个事务里写批次与批次行（#1307）：批次 jsonb lines 写空数组
   * （明细在批次行里），行号从 1 起按传入顺序分配、初始状态 pending；
   * 任一行写失败整批回滚。
   */
  savePayoutWithLines(
    payout: Omit<Payout, "id" | "seq">,
    lines: NewPayoutBatchLine[],
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] }>;
  /** 全部批次行，按批次序号、行号排序（一次查出，常数查库次数）。 */
  listPayoutLines(): Promise<PayoutBatchLine[]>;
  /** 一个批次和它的行（行按行号排序）；批次不存在时 undefined。 */
  getPayoutBatch(
    id: string,
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] } | undefined>;
  listPayouts(): Promise<Payout[]>;
}
