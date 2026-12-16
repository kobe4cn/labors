// Payout 领域类型与 PayoutRepository（#466 从 ports.ts 拆出）。

import type { NewLedgerEntry } from "../ledger";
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

/** 财务对一行批次登记的转账结果（#1311）：即该行离开待转账后的状态。 */
export type PayoutLineOutcome = Exclude<PayoutLineStatus, "pending">;

/**
 * Payout 批次里一位 Worker 的一行（#1307）：金额、建批那一刻的收款
 * 户名与账号掩码快照、这一行覆盖的 PAYABLE 账本条目 id。快照按建批时刻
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
  /** 建批那一刻的收款账号掩码（maskNzBankAccount 的结果）。 */
  accountNumberMasked: string;
  /** 这一行覆盖的 PAYABLE 账本条目 id。 */
  payableEntryIds: string[];
}

/**
 * 带完整账号的批次行（#1720，ADR 0015）：完整账号是隐私数据，唯一的
 * 读取入口是 getPayoutBatch——只给财务批次明细页和付款文件 CSV 用，
 * 其余读法（getPayoutBatchMasked / listPayoutLines /
 * listPayoutLinesForWorker）要返回不带完整账号的类型，类型上就隔开
 * （照 #1377 的 WorkerBankAccountForPayout）。不进日志、不进错误信息。
 * 用交叉类型写：这个类型的值仍然能赋给收 PayoutBatchLine 的参数
 * （app/core/payout-result.ts）。
 */
export type PayoutBatchLineForExport = PayoutBatchLine & {
  accountNumber: string;
};

/** savePayoutWithLines 的行入参：id、批次归属、行号与初始状态由 Repository 分配。 */
export type NewPayoutBatchLine = Omit<
  PayoutBatchLineForExport,
  "id" | "payoutId" | "lineNo" | "status" | "accountNumberMasked"
>;

/**
 * Worker 侧读到的自己的批次行（#1704）：账号只有掩码，类型上就拿不到
 * 完整账号与户名（完整账号只给财务读法，ADR 0015）。批次时间与序号
 * 连带查出，Worker 页面按批次分组不用再查。
 */
export type WorkerPayoutLine = Omit<
  PayoutBatchLine,
  "accountNumber" | "accountName"
> & {
  /** 建批那一刻的收款账号掩码（maskNzBankAccount 的结果）。 */
  accountNumberMasked: string;
  /** 所属批次的触发时刻（payouts.at）。 */
  payoutAt: Date;
  /** 所属批次的批次序号（payouts.seq）。 */
  payoutSeq: number;
};

/**
 * 一行批次的转账结果登记（payout_line_results，#1311，ADR 0015）：财务
 * 把待转账的行登记为「已转账」（流水号选填）或「失败」（原因必填）。
 * 只追加的审计记录，一行只能登记一次——重复登记（含两次并发）由
 * Repository 改行状态时的条件更新挡下（PayoutLineAlreadySettledError）。
 */
export interface PayoutLineResult {
  id: string;
  payoutLineId: string;
  outcome: PayoutLineOutcome;
  /** 已转账时财务填的银行流水号（已去首尾空白）；没填时没有这个键。 */
  bankReference?: string;
  /** 失败原因（自由文本，不进日志）；已转账时没有这个键。 */
  reason?: string;
  operatorId: string;
  at: Date;
}

/** recordPayoutLineResult 的入参，id 由 Repository 分配。 */
export type NewPayoutLineResult = Omit<PayoutLineResult, "id">;

/** Payout 批次的持久化（#466 从 Repository 拆出）。 */
export interface PayoutRepository {
  /** 保存一次 Payout，id 与批次序号由 Repository 分配。 */
  savePayout(payout: Omit<Payout, "id" | "seq">): Promise<Payout>;
  /**
   * 同一个事务里写批次、批次行与账本条目（#1307）：批次 jsonb lines
   * 写空数组（明细在批次行里，入参不带 lines），行号从 1 起按传入顺序
   * 分配、初始状态 pending；entries 与批次同事务追加——#1308 建批时
   * PAYABLE→PAYOUT_PENDING 的条目随批次一起落，不能出现钱停在
   * PAYOUT_PENDING 却没有批次行。任一行或条目写失败整批回滚（批次、
   * 行、条目都不留）；PG 侧抛出的错误只带 SQLSTATE 与约束名，不带
   * 查询参数（账号、户名）。
   */
  savePayoutWithLines(
    payout: Omit<Payout, "id" | "seq" | "lines">,
    lines: NewPayoutBatchLine[],
    entries: NewLedgerEntry[],
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] }>;
  /**
   * 同一个事务里登记一行批次的转账结果（#1311，ADR 0015）：把行从
   * pending 改成 outcome、追加 entries、插入登记记录，三步同事务——
   * 不能出现行改了状态账没记（或反过来）。行不存在或已不是 pending
   * 时抛 PayoutLineAlreadySettledError，什么都不写（app/core/
   * payout-result.ts）；改行状态用「status = pending」的条件更新，
   * 不靠调用方拿锁兜底，两池并发登记同一行只成功一次。
   */
  recordPayoutLineResult(
    result: NewPayoutLineResult,
    entries: NewLedgerEntry[],
  ): Promise<PayoutLineResult>;
  /** 全部转账结果登记，按写入顺序返回。 */
  listPayoutLineResults(): Promise<PayoutLineResult[]>;
  /** 全部批次行，按批次序号、行号排序（一次查出，常数查库次数）。 */
  listPayoutLines(): Promise<PayoutBatchLine[]>;
  /**
   * 一位 Worker 自己的批次行（#1704），按批次序号、行号排序，连带
   * 所属批次的时刻与序号。账号只有掩码：返回类型没有完整账号与户名
   * 字段，别的人的行不返回。一次查出（常数查库次数）。
   */
  listPayoutLinesForWorker(workerId: string): Promise<WorkerPayoutLine[]>;
  /**
   * 一个批次和它的行（行按行号排序）；批次不存在时 undefined。这是批次
   * 快照里完整账号的唯一读取入口（#1720，ADR 0015）：只给财务批次明细页
   * 和付款文件 CSV 用，返回的行带完整账号（PayoutBatchLineForExport）；
   * Worker 当前账户的完整账号走 listWorkerBankAccountsForPayout
   *（worker-profile.ts）。只需要行 id 与状态、不需要完整账号的读法走
   * getPayoutBatchMasked，不为它们解密、不把完整账号带出存储。
   */
  getPayoutBatch(
    id: string,
  ): Promise<
    { payout: Payout; lines: PayoutBatchLineForExport[] } | undefined
  >;
  /**
   * 一个批次和它的批次行，账号只有掩码（#1760，ADR 0015）：行按行号
   * 排序，批次不存在时 undefined。给不需要完整账号的批次读法用（如
   * listPayoutLineResults 拿行 id 与状态），完整账号只在 getPayoutBatch
   * 读出来。固定两条查询，不随行数增长。
   */
  getPayoutBatchMasked(
    id: string,
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] } | undefined>;
  listPayouts(): Promise<Payout[]>;
}
