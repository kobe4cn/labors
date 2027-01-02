// 内存 Repository 的账本部分与账本写入失败钩子，是各聚合层的基类（#466 从 fakes.ts 拆出）。

import {
  AdditionalBonusDuplicateError,
  additionalBonusLedgerEntry,
  type AdditionalBonus,
  type NewAdditionalBonus,
} from "../../additional-bonus";
import { isPlausibleId } from "../../ids";
import type { LedgerEntry, NewLedgerEntry } from "../../ledger";
import type {
  ExternalRefundRegistration,
  ExternalRefundRegistrationResult,
  GatewayRefundEventInput,
  GatewayRefundEventWriteResult,
  GatewayRefundEventRecord,
  GatewayRefundPartRecord,
  GatewayRefundRecord,
  GatewayRefundReplayHold,
  GatewayRefundShortfallRecord,
  GatewayRefundStatus,
  GatewayRefundVoidCounts,
  GatewayRefundVoidInput,
  GuaranteeOfflineTransfer,
  LedgerRepository,
  VoidableGatewayRefund,
} from "../../ports";
import type { Cents } from "../../money";
import type { NewRecoveryAction, RecoveryAction } from "../../recovery-actions";

/**
 * 拷贝一条限频和退避状态：两个时间各自新建 Date，其余字段原样。存与读
 * 都过它，调用方改手里的对象（含 Date）改不到存着的状态。
 */
function copyGatewayRefundReplayHold(
  hold: GatewayRefundReplayHold,
): GatewayRefundReplayHold {
  return {
    ledgerEntryId: hold.ledgerEntryId,
    refundId: hold.refundId,
    alertedAt: new Date(hold.alertedAt.getTime()),
    nextAttemptAt: new Date(hold.nextAttemptAt.getTime()),
    attempts: hold.attempts,
  };
}

/**
 * 账本层（InMemoryRepository 继承链的最底层，#466）。listPendingRefundEntries
 * 排除在 implements 之外（#1014）：它的条件③要查付款记录的 PaymentIntent，
 * listRegistrableRefundEntries 排除在 implements 之外（#2096）：拆分路径
 * 的判断要查 Top-up 的生效时间，claimJobRefundedNotice 也排除在外（#3298）：
 * 「还有待派发分录」的判断复用 listPendingRefundEntries 的同一份条件；
 * 退款派发退避的四个方法也排除在外（#3634、#3776）：退避状态与待派发查询同在
 * InMemoryJobStore。状态都在继承链上层的 InMemoryJobStore 里，方法实现
 * 在那一层；组合后的 InMemoryRepository implements Repository 仍会整链
 * 校验。
 */
export class InMemoryLedgerStore
  implements Omit<
    LedgerRepository,
    | "listPendingRefundEntries"
    | "listRegistrableRefundEntries"
    | "claimJobRefundedNotice"
    | "recordRefundDispatchAttempt"
    | "getRefundDispatchAttempt"
    | "listRefundDispatchAttempts"
    | "clearRefundDispatchAttempt"
  >
{
  protected readonly ledger: LedgerEntry[] = [];

  async appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry> {
    const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
    this.appendLedger(saved);
    return saved;
  }

  /**
   * 一次追加多条账（#421）：逐条过失败钩子放进暂存数组，全部成功后一次
   * 提交——中途抛错时账本里不会留下部分写入，对齐 PG 侧同一个事务的
   * 语义。只在 fake 上提供，不进 Repository port（PG 用事务，不需要
   * 逐条接口）。方法体同步。
   */
  async appendLedgerEntries(
    entries: readonly NewLedgerEntry[],
  ): Promise<LedgerEntry[]> {
    const staged: LedgerEntry[] = [];
    for (const entry of entries) {
      const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
      this.maybeFailLedgerAppend();
      staged.push(saved);
    }
    this.ledger.push(...staged);
    return staged;
  }

  /** 置为 true 后，下一次真正要写账本时抛错（见 appendLedger）。 */
  private shouldFailNextLedgerAppend = false;

  /** failNextLedgerAppend 的 skip：先放行这么多次写入再抛错。 */
  private skipLedgerAppends = 0;

  /**
   * 测试钩子：让下一次真正要写账本时抛错（模拟存储故障），用于失败路径
   * 测试（写法同 FakePaymentGateway.failNextPaymentIntent）。可选 skip 先放行
   * 那么多次写入——失败落在第 skip+1 条上（#421：验证多条追加不留部分
   * 写入）。触发一次后自动复位；不传参时行为不变。
   */
  failNextLedgerAppend(skip = 0): void {
    this.skipLedgerAppends = skip;
    this.shouldFailNextLedgerAppend = true;
  }

  /** 真正落一条账（appendLedgerEntry 与原子版共用），被钩住时抛错。 */
  protected appendLedger(saved: LedgerEntry): void {
    this.maybeFailLedgerAppend();
    this.ledger.push(saved);
  }

  /**
   * 每次账本写入前过一遍失败钩子（appendLedger / appendLedgerEntries 共用；
   * 子类暂存后一次提交的写法，如 savePayoutWithLines，也调它）。
   */
  protected maybeFailLedgerAppend(): void {
    if (this.skipLedgerAppends > 0) {
      this.skipLedgerAppends -= 1;
      return;
    }
    if (this.shouldFailNextLedgerAppend) {
      this.shouldFailNextLedgerAppend = false;
      throw new Error("ledger append failed");
    }
  }

  async listLedgerEntries(): Promise<LedgerEntry[]> {
    return [...this.ledger];
  }

  async listLedgerEntriesForJob(jobId: string): Promise<LedgerEntry[]> {
    // 语义与 listLedgerEntries 同口径、按 jobId 过滤（#3572）：this.ledger
    // 本就按写入顺序（即 PG 的 seq）排列；不带 jobId 的分录不匹配。
    // 形状非法的 jobId 不遍历（同 listGatewayRefundOutcomes 的守卫）。
    if (!isPlausibleId(jobId)) return [];
    return this.ledger.filter((entry) => entry.jobId === jobId);
  }

  async listLedgerEntriesForJobs(
    jobIds: readonly string[],
  ): Promise<LedgerEntry[]> {
    // 语义与 listLedgerEntries 同口径、按 jobId 过滤（#3572）：this.ledger
    // 本就按写入顺序（即 PG 的 seq）排列。空集合不遍历；形状非法的 id
    // 忽略、Set 顺带去重（同 listAssignmentsForJobs 的 plausibleIds 口径）。
    const wanted = new Set(jobIds.filter(isPlausibleId));
    if (wanted.size === 0) return [];
    return this.ledger.filter(
      (entry) => entry.jobId !== undefined && wanted.has(entry.jobId),
    );
  }

  async listLedgerEntriesForAccounts(
    accounts: readonly string[],
  ): Promise<LedgerEntry[]> {
    // 语义与 listLedgerEntries 同口径、按 from/to 过滤（#3574）：
    // this.ledger 本就按写入顺序（即 PG 的 seq）排列；from、to 都命中
    // 只出现一次。账户名含 FEE、BONUS 等固定名，不做 id 形状过滤，
    // 只去重 + 空集合短路。
    const wanted = new Set(accounts);
    if (wanted.size === 0) return [];
    return this.ledger.filter(
      (entry) => wanted.has(entry.from) || wanted.has(entry.to),
    );
  }

  async listGuaranteeRefundEntriesBetween(
    from: Date,
    to: Date,
  ): Promise<LedgerEntry[]> {
    // 口径见端口注释（#3863）：this.ledger 本就按写入顺序（即 PG 的
    // seq）排列，过滤后顺序不变，不必再排。
    return this.ledger.filter(
      (entry) =>
        entry.from === "GUARANTEE" &&
        entry.to.startsWith("REQUESTER:") &&
        entry.jobId !== undefined &&
        from <= entry.at &&
        entry.at < to,
    );
  }

  /** 已落的 Additional Bonus（additional_bonuses 的内存版）。 */
  protected readonly additionalBonuses: AdditionalBonus[] = [];

  /**
   * 同一「事务」写一条 Bonus 记录和一条账本条目（#1017）：先查重、暂
   * 存、过失败钩子，都通过后才提交——中途抛错时两边都不留，对齐 PG
   * 侧同一个事务的语义（写法同 appendLedgerEntries）。幂等键查重
   * （#1222）：同一非空键第二次抛 AdditionalBonusDuplicateError（先查
   * 后存，并发下由 PG 的唯一索引兜底转成同一个错误）；null 互不冲突。
   * 项目红线：多实例下进程内存去重不生效，真正兜底的是数据库唯一索引。
   */
  async recordAdditionalBonus(
    input: NewAdditionalBonus,
  ): Promise<{ bonus: AdditionalBonus; entry: LedgerEntry }> {
    const { idempotencyKey } = input;
    if (idempotencyKey != null) {
      if (
        this.additionalBonuses.some(
          (b) => b.idempotencyKey === idempotencyKey,
        )
      ) {
        throw new AdditionalBonusDuplicateError(idempotencyKey);
      }
    }
    // 归一成 null，与 PG 写入处的 `?? null` 一致（#2156 代理验收补充）。
    const bonus: AdditionalBonus = {
      ...input,
      idempotencyKey: idempotencyKey ?? null,
      id: crypto.randomUUID(),
    };
    const entry: LedgerEntry = {
      ...additionalBonusLedgerEntry(bonus),
      id: crypto.randomUUID(),
    };
    this.maybeFailLedgerAppend();
    this.additionalBonuses.push(bonus);
    this.ledger.push(entry);
    return { bonus, entry };
  }

  /** 只给测试用，不进 port（port 上没有按需读审计表的接口）。 */
  async listAdditionalBonuses(): Promise<AdditionalBonus[]> {
    return [...this.additionalBonuses];
  }

  /** 已落的 Recovery 处理记录（recovery_actions 的内存版）。 */
  protected readonly recoveryActions: RecoveryAction[] = [];

  /**
   * 同一「事务」写一条 Recovery 处理记录和（核销 / 收回时的）一条账本
   * 条目（#1024，ADR 0012）：账本走 appendLedger 过失败钩子，抛错时
   * 处理记录也不留；账本落了之后才 push 处理记录（写法同
   * recordAdditionalBonus）。催收中不传 entry、只落记录。
   */
  async recordRecoveryAction(
    action: NewRecoveryAction,
    entry?: NewLedgerEntry,
  ): Promise<RecoveryAction> {
    const saved: RecoveryAction = { ...action, id: crypto.randomUUID() };
    if (entry !== undefined) {
      this.appendLedger({ ...entry, id: crypto.randomUUID() });
    }
    this.recoveryActions.push(saved);
    return saved;
  }

  async listRecoveryActions(): Promise<RecoveryAction[]> {
    return [...this.recoveryActions];
  }

  /** 已发出的网关退款（gateway_refunds 的内存版），key 是分录 id。 */
  protected readonly gatewayRefunds = new Map<string, GatewayRefundRecord>();

  /**
   * 已作废的网关退款（gateway_refunds 里 voided_at 非空的行，#2342）。
   * 行不删（#2096 Q3=C）：PG 里留在表上、读路径按 voided_at 跳过，内存
   * 版对应地从 Map 移到这里，读 gatewayRefunds 的地方就自动跳过作废行
   * （包括继承链上层的 listPendingRefundEntries / listRegistrableRefund
   * Entries / getJobFundingSources，不用各改一遍）。
   */
  protected readonly voidedGatewayRefunds: GatewayRefundRecord[] = [];

  /** 作废记录（gateway_refund_voids 的内存版，#2342），只追加。 */
  protected readonly gatewayRefundVoids: (GatewayRefundVoidInput & {
    id: string;
    amount: Cents;
    refundedAt: Date;
  })[] = [];

  async listGatewayRefundEntryIds(): Promise<Set<string>> {
    const ids = new Set([
      ...this.gatewayRefunds.keys(),
      ...this.gatewayRefundShortfalls.keys(),
    ]);
    // parts 合计到分录金额的也算已处理（#2088）：拆分路径只写 parts，
    // 满额即整条完成。分录在账本里查无（比不了金额）时不进集合
    const partsByEntry = new Map<string, number>();
    for (const part of this.gatewayRefundParts.values()) {
      partsByEntry.set(
        part.ledgerEntryId,
        (partsByEntry.get(part.ledgerEntryId) ?? 0) + part.amount,
      );
    }
    if (partsByEntry.size > 0) {
      for (const entry of this.ledger) {
        // 防御：PG 里 amount 非空、parts 有外键指向分录，这两种都不会出现；
        // InMemory 的类型允许 null，比不了就不算满额
        if (
          entry.amount !== null &&
          (partsByEntry.get(entry.id) ?? 0) >= entry.amount
        ) {
          ids.add(entry.id);
        }
      }
    }
    return ids;
  }

  async listGatewayRefunds(): Promise<GatewayRefundRecord[]> {
    return [...this.gatewayRefunds.values()];
  }

  async recordGatewayRefund(record: GatewayRefundRecord): Promise<void> {
    // 同一分录重复落记录幂等：保留第一次的记录，与 PG 的
    // ON CONFLICT DO NOTHING 一致。created_at：不传时取写入当时，
    // 作废记录的 refunded_at 要从读出来的记录拿到它（#2342）
    if (!this.gatewayRefunds.has(record.ledgerEntryId)) {
      this.gatewayRefunds.set(record.ledgerEntryId, {
        ...record,
        createdAt: record.createdAt ?? new Date(),
      });
    }
  }

  async voidGatewayRefund(input: GatewayRefundVoidInput): Promise<boolean> {
    // 口径与 PG 一致：先在该分录的未作废 gateway_refunds 行里找
    // reference 匹配的；没有再找该分录未作废的 parts（#2343，Top-up
    // 拆分路径），作废记录的金额取 part 金额。作废行移出 Map（等于
    // voided_at 非空），两处都查无即退款号不匹配、已作废或本来就没
    // 发过。几处一起写（方法体同步，对齐 PG 的同一个事务）。
    // 已线下转账登记的分录不可作废（#3055，存储层兜底）：该笔已视为
    // 结清，refunds 与 parts 两条路径一起挡在开头
    if (this.guaranteeOfflineTransfers.has(input.ledgerEntryId)) {
      return false;
    }
    const record = this.gatewayRefunds.get(input.ledgerEntryId);
    if (record !== undefined && record.reference === input.refundId) {
      this.gatewayRefunds.delete(input.ledgerEntryId);
      this.voidedGatewayRefunds.push(record);
      this.gatewayRefundVoids.push({
        ...input,
        id: crypto.randomUUID(),
        amount: record.amount,
        refundedAt: record.createdAt ?? new Date(),
      });
      return true;
    }
    const partKeys = [...this.gatewayRefundParts.entries()]
      .filter(
        ([, part]) =>
          part.ledgerEntryId === input.ledgerEntryId &&
          part.reference === input.refundId,
      )
      .map(([key]) => key);
    if (partKeys.length === 0) {
      return false;
    }
    // 同一分录多条未作废 part 共用一个退款号是数据异常（#2359 代理验收
    // 补充）：口径同 PG——抛错、什么都不动，不挑一条作废
    if (partKeys.length > 1) {
      throw new Error(
        "voidGatewayRefund: multiple active gateway_refund_parts share this refund id",
      );
    }
    const partKey = partKeys[0]!;
    const part = this.gatewayRefundParts.get(partKey)!;
    // 必须先从 Map 移除再进作废数组（#2343）：同一键（分录 + PI）作废
    // 后还能写进新 part，留在 Map 里会被当成幂等的旧行返回
    this.gatewayRefundParts.delete(partKey);
    this.voidedGatewayRefundParts.push(part);
    this.gatewayRefundVoids.push({
      ...input,
      id: crypto.randomUUID(),
      amount: part.amount,
      refundedAt: part.createdAt,
    });
    return true;
  }

  /** 退款差额记录（gateway_refund_shortfalls 的内存版），key 是分录 id。 */
  protected readonly gatewayRefundShortfalls = new Map<
    string,
    GatewayRefundShortfallRecord
  >();

  async recordGatewayRefundShortfall(
    record: GatewayRefundShortfallRecord,
  ): Promise<void> {
    // 同一分录重复写差额幂等：保留第一次的记录，与 PG 的
    // ON CONFLICT DO NOTHING 一致
    if (!this.gatewayRefundShortfalls.has(record.ledgerEntryId)) {
      this.gatewayRefundShortfalls.set(record.ledgerEntryId, record);
    }
  }

  async listGatewayRefundOutcomes(jobIds: readonly string[]): Promise<{
    refunds: GatewayRefundRecord[];
    shortfalls: GatewayRefundShortfallRecord[];
  }> {
    // 与 PG 同语义：非法形状的 id 按查无处理，整理后为空直接返回空结果
    const ids = new Set(jobIds.filter(isPlausibleId));
    if (ids.size === 0) {
      return { refunds: [], shortfalls: [] };
    }
    // 退款按退款号带 gateway_refund_events 里的最新状态（#2946），没有
    // 事件行时不放键，与 PG 的 left join 同形状
    const statusOf = (refundId: string): GatewayRefundStatus | undefined =>
      this.gatewayRefundEvents.get(refundId)?.status;
    return {
      refunds: [...this.gatewayRefunds.values()]
        .filter((record) => ids.has(record.jobId))
        .map((record) => {
          const status = statusOf(record.reference);
          return status === undefined
            ? record
            : { ...record, gatewayStatus: status };
        }),
      shortfalls: [...this.gatewayRefundShortfalls.values()].filter(
        (record) => ids.has(record.jobId),
      ),
    };
  }

  /**
   * 退款拆分记录（gateway_refund_parts 的内存版，#2042）：一条分录可拆
   * 到多笔 PaymentIntent 上，key 是分录 id + NUL + PaymentIntent id。
   * protected：下一张票的 InMemoryJobStore（资金来源查询）要读它。
   */
  protected readonly gatewayRefundParts = new Map<
    string,
    GatewayRefundPartRecord
  >();

  /**
   * 已作废的退款拆分（gateway_refund_parts 里 voided_at 非空的行，
   * #2343）。行不删（#2096 Q3=C）：PG 里留在表上、读路径按 voided_at
   * 跳过，内存版对应地从 Map 移到这里，读 gatewayRefundParts 的地方
   * （包括继承链上层的 listPendingRefundEntries / listRegistrableRefund
   * Entries / getJobFundingSources / hasGatewayRecord）就自动跳过作废行，
   * 不用各改一遍。退款号是否「已用过」的判断仍要算上它（同
   * voidedGatewayRefunds）。
   */
  protected readonly voidedGatewayRefundParts: GatewayRefundPartRecord[] = [];

  async recordGatewayRefundPart(
    record: GatewayRefundPartRecord,
  ): Promise<GatewayRefundPartRecord> {
    // 同一 (分录, PaymentIntent) 重复落记录幂等：保留第一次的记录并
    // 返回它，与 PG 的 ON CONFLICT DO NOTHING 一致
    const key = `${record.ledgerEntryId}\u0000${record.paymentIntentId}`;
    const existing = this.gatewayRefundParts.get(key);
    if (existing) {
      return existing;
    }
    this.gatewayRefundParts.set(key, record);
    return record;
  }

  async listGatewayRefundParts(
    jobIds: readonly string[],
  ): Promise<GatewayRefundPartRecord[]> {
    // 与 PG 同语义：非法形状的 id 按查无处理，整理后为空直接返回空结果。
    // part 按退款号带 gateway_refund_events 里的最新状态（#2946），没有
    // 事件行时不放键
    const ids = new Set(jobIds.filter(isPlausibleId));
    if (ids.size === 0) {
      return [];
    }
    return [...this.gatewayRefundParts.values()]
      .filter((record) => ids.has(record.jobId))
      .map((record) => {
        const status = this.gatewayRefundEvents.get(record.reference)?.status;
        return status === undefined
          ? record
          : { ...record, gatewayStatus: status };
      });
  }

  async findGatewayRefundJobId(
    reference: string,
  ): Promise<string | undefined> {
    // 与 PG 同语义：非法形状的退款号按查无处理。gatewayRefunds /
    // gatewayRefundParts 两个 Map 里只有未作废的行（作废行移到了
    // voidedGatewayRefunds / voidedGatewayRefundParts），已作废的退款号
    // 自然查无；原路径在前、拆分路径在后
    if (!isPlausibleId(reference)) {
      return undefined;
    }
    const refund = [...this.gatewayRefunds.values()].find(
      (record) => record.reference === reference,
    );
    if (refund !== undefined) {
      return refund.jobId;
    }
    const part = [...this.gatewayRefundParts.values()].find(
      (record) => record.reference === reference,
    );
    return part?.jobId;
  }

  async listVoidableGatewayRefunds(
    jobId: string,
  ): Promise<VoidableGatewayRefund[]> {
    // 与 PG 同语义：非法形状的 id 按查无处理。gatewayRefunds /
    // gatewayRefundParts 两个 Map 里都只有未作废的行（作废行移到了
    // voidedGatewayRefunds / voidedGatewayRefundParts），状态取退款号的
    // 事件（gateway_refund_events 的 key 就是退款号），没有事件为 null。
    // 顺序不是契约的一部分。
    if (!isPlausibleId(jobId)) {
      return [];
    }
    const statusOf = (refundId: string): GatewayRefundStatus | null =>
      this.gatewayRefundEvents.get(refundId)?.status ?? null;
    const toVoidable = (
      record: GatewayRefundRecord | GatewayRefundPartRecord,
    ): VoidableGatewayRefund => ({
      ledgerEntryId: record.ledgerEntryId,
      refundId: record.reference,
      amount: record.amount,
      // PG 列 NOT NULL；GatewayRefundRecord 的 createdAt 类型上可省
      // （写入时补），兜底取写入当时，同 voidGatewayRefund 的作废记录
      createdAt: record.createdAt ?? new Date(),
      status: statusOf(record.reference),
    });
    return [
      ...[...this.gatewayRefunds.values()],
      ...[...this.gatewayRefundParts.values()],
    ]
      // 已线下转账登记的分录不在结果里（#3055，同 PG 的 NOT EXISTS）
      .filter(
        (record) =>
          record.jobId === jobId &&
          !this.guaranteeOfflineTransfers.has(record.ledgerEntryId),
      )
      .map(toVoidable);
  }

  async recordGuaranteeOfflineTransfer(
    input: GuaranteeOfflineTransfer,
  ): Promise<"recorded" | "alreadyRecorded"> {
    // 同一分录只能登记一次（#3055）：重复登记幂等返回、不覆盖第一笔，
    // 与 PG 的 UNIQUE 冲突映射一致。深拷贝存、读回时也拷，读侧改不到
    // 存储
    if (this.guaranteeOfflineTransfers.has(input.ledgerEntryId)) {
      return "alreadyRecorded";
    }
    this.guaranteeOfflineTransfers.set(input.ledgerEntryId, { ...input });
    return "recorded";
  }

  async listGuaranteeOfflineTransfers(
    jobIds: readonly string[],
  ): Promise<GuaranteeOfflineTransfer[]> {
    // 与 PG 同语义：非法形状的 id 按查无处理，整理后为空直接返回空结果
    const ids = new Set(jobIds.filter(isPlausibleId));
    return [...this.guaranteeOfflineTransfers.values()]
      .filter((record) => ids.has(record.jobId))
      .map((record) => ({ ...record }));
  }

  async listGatewayRefundVoidedReferences(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, Set<string>>> {
    // 与 PG 同语义：非法形状的 id 按查无处理，整理后为空直接返回空结果。
    // gatewayRefundVoids 只追加（#2276 拍板：作废不删行），原路径与拆分
    // 路径的作废记录都在里面，按分录归组退款号
    const ids = new Set(ledgerEntryIds.filter(isPlausibleId));
    const result = new Map<string, Set<string>>();
    if (ids.size === 0) {
      return result;
    }
    for (const row of this.gatewayRefundVoids) {
      if (!ids.has(row.ledgerEntryId)) {
        continue;
      }
      const refundIds = result.get(row.ledgerEntryId);
      if (refundIds) {
        refundIds.add(row.refundId);
      } else {
        result.set(row.ledgerEntryId, new Set([row.refundId]));
      }
    }
    return result;
  }

  async countGatewayRefundVoids(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, GatewayRefundVoidCounts>> {
    // 与 PG 同语义：非法形状的 id 按查无处理，整理后为空直接返回空结果
    const ids = new Set(ledgerEntryIds.filter(isPlausibleId));
    const result = new Map<string, GatewayRefundVoidCounts>();
    if (ids.size === 0) {
      return result;
    }
    for (const row of this.gatewayRefundVoids) {
      if (!ids.has(row.ledgerEntryId)) {
        continue;
      }
      // 退款号属于这条分录某条 part 的归到该 part 的 PaymentIntent（按
      // 路径 / 来源分开数，#3697 sandcastle:decided）：作废的 part 已被
      // voidGatewayRefund 移出 gatewayRefundParts、推进 voidedGateway
      // RefundParts，从这里按（分录, 退款号）找回它；找不到的归原路径。
      // PG 的作废 part 行留在表上（voided_at 非空）同样能被找回
      const part = this.voidedGatewayRefundParts.find(
        (candidate) =>
          candidate.ledgerEntryId === row.ledgerEntryId &&
          candidate.reference === row.refundId,
      );
      const counts = result.get(row.ledgerEntryId) ?? {
        refunds: 0,
        parts: new Map<string, number>(),
      };
      if (part) {
        counts.parts.set(
          part.paymentIntentId,
          (counts.parts.get(part.paymentIntentId) ?? 0) + 1,
        );
      } else {
        counts.refunds += 1;
      }
      result.set(row.ledgerEntryId, counts);
    }
    return result;
  }

  /**
   * 已作废退款号重放的限频和退避状态（gateway_refund_replay_holds 的内存
   * 版，#3690），key 是分录 id。只存拷贝，见 copyGatewayRefundReplayHold。
   */
  private readonly gatewayRefundReplayHolds = new Map<
    string,
    GatewayRefundReplayHold
  >();

  async listGatewayRefundReplayHolds(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, GatewayRefundReplayHold>> {
    // 与 PG 同语义：非法形状的 id 按查无处理，整理后为空就是空结果
    const ids = new Set(ledgerEntryIds.filter(isPlausibleId));
    const result = new Map<string, GatewayRefundReplayHold>();
    for (const id of ids) {
      const hold = this.gatewayRefundReplayHolds.get(id);
      if (hold !== undefined) {
        result.set(id, copyGatewayRefundReplayHold(hold));
      }
    }
    return result;
  }

  async saveGatewayRefundReplayHold(
    hold: GatewayRefundReplayHold,
  ): Promise<void> {
    // 一条分录一行：再写整行覆盖（同 PG 的 ON CONFLICT DO UPDATE）
    this.gatewayRefundReplayHolds.set(
      hold.ledgerEntryId,
      copyGatewayRefundReplayHold(hold),
    );
  }

  /** 退款事件（gateway_refund_events 的内存版，#1996），key 是退款号。 */
  protected readonly gatewayRefundEvents = new Map<
    string,
    GatewayRefundEventRecord
  >();

  async recordGatewayRefundEvent(
    input: GatewayRefundEventInput,
  ): Promise<GatewayRefundEventWriteResult> {
    const existing = this.gatewayRefundEvents.get(input.refundId);
    // 首次写入：插入，origin / amount / payment_intent_id 落定后不再改
    if (!existing) {
      this.gatewayRefundEvents.set(input.refundId, {
        refundId: input.refundId,
        paymentIntentId: input.paymentIntentId,
        amount: input.amount,
        origin: input.origin,
        status: input.status,
        recordedAt: new Date(input.at),
        updatedAt: new Date(input.at),
      });
      return { previousStatus: undefined, status: input.status };
    }
    const previousStatus = existing.status;
    // 状态只前进（REF-040）：failed / canceled 是终态，不再改回别的
    // 状态；已存 succeeded 后晚到的 pending / requires_action 也忽略
    // （Stripe 的 event.created 只精确到秒，同一秒到达的事件不能按
    // 「相等时后到者覆盖」盖掉已存的 succeeded）；事件时间早于已存
    // updatedAt 的（迟到的旧事件）不覆盖新状态。三种情况行都原样不动
    // （与 PG 的 UPDATE … WHERE 同语义）
    const latePending =
      input.status === "pending" || input.status === "requires_action";
    if (
      previousStatus !== "failed" &&
      previousStatus !== "canceled" &&
      !(previousStatus === "succeeded" && latePending) &&
      existing.updatedAt.getTime() <= input.at.getTime()
    ) {
      existing.status = input.status;
      existing.updatedAt = new Date(input.at);
    }
    return { previousStatus, status: existing.status };
  }

  async listGatewayRefundEvents(): Promise<GatewayRefundEventRecord[]> {
    // 顺序不是契约的一部分，按 updatedAt 再按退款号排，与 PG 同口径
    // 返回拷贝：调用方改返回值不能污染存储（PG 每次也是新对象）
    return [...this.gatewayRefundEvents.values()]
      .map((event) => ({
        ...event,
        recordedAt: new Date(event.recordedAt),
        updatedAt: new Date(event.updatedAt),
      }))
      .sort(
        (a, b) =>
          a.updatedAt.getTime() - b.updatedAt.getTime() ||
          a.refundId.localeCompare(b.refundId),
      );
  }

  async listExternalGatewayRefundEvents(
    paymentIntentIds: readonly string[],
  ): Promise<GatewayRefundEventRecord[]> {
    // 与 PG 同语义：非法形状的 id 按查无处理，整理后为空直接返回空结果
    const ids = new Set(paymentIntentIds.filter(isPlausibleId));
    return [...this.gatewayRefundEvents.values()]
      .filter(
        (event) =>
          event.origin === "external" && ids.has(event.paymentIntentId),
      )
      .map((event) => ({
        ...event,
        recordedAt: new Date(event.recordedAt),
        updatedAt: new Date(event.updatedAt),
      }))
      .sort(
        (a, b) =>
          a.updatedAt.getTime() - b.updatedAt.getTime() ||
          a.refundId.localeCompare(b.refundId),
      );
  }

  /** 网关外退款登记（gateway_refund_registrations 的内存版，#1995）。 */
  protected readonly externalRefundRegistrations: ExternalRefundRegistration[] =
    [];

  /**
   * Guarantee 线下转账登记（guarantee_offline_transfers 的内存版，#3055），
   * key 是分录 id。只追加：没有改写或移除的路径。
   */
  protected readonly guaranteeOfflineTransfers = new Map<
    string,
    GuaranteeOfflineTransfer
  >();

  /** 分录在退款、差额、拆分三处任一处有记录（与 PG 同口径）。 */
  private hasGatewayRecord(ledgerEntryId: string): boolean {
    return (
      this.gatewayRefunds.has(ledgerEntryId) ||
      this.gatewayRefundShortfalls.has(ledgerEntryId) ||
      [...this.gatewayRefundParts.values()].some(
        (part) => part.ledgerEntryId === ledgerEntryId,
      )
    );
  }

  async registerExternalRefund(
    input: ExternalRefundRegistration,
  ): Promise<ExternalRefundRegistrationResult> {
    // 判断顺序与 PG 一致：先退款号、再分录；全部判断完才写，几处一起写
    // （方法体同步，对齐 PG 的同一个事务）。退款号的「已用过」按全表
    // 判断，含已作废的退款（#2342）：发到过网关的退款号不能当作新的
    // 手工退款再登记一遍。分录的「已有记录」只看未作废的行——作废后
    // 同一分录能登记。
    const refundIdTaken =
      this.externalRefundRegistrations.some(
        (registration) => registration.refundId === input.refundId,
      ) ||
      [...this.gatewayRefunds.values()].some(
        (record) => record.reference === input.refundId,
      ) ||
      this.voidedGatewayRefunds.some(
        (record) => record.reference === input.refundId,
      ) ||
      // 拆分路径（Top-up）的退款号只落在 gateway_refund_parts；已作废
      // 的 part 也算发到过网关（#2343），不能当作新的手工退款再登记
      [...this.gatewayRefundParts.values()].some(
        (part) => part.reference === input.refundId,
      ) ||
      this.voidedGatewayRefundParts.some(
        (part) => part.reference === input.refundId,
      );
    if (refundIdTaken) {
      return { ok: false, reason: "duplicateRefundId" };
    }
    if (this.hasGatewayRecord(input.ledgerEntryId)) {
      return { ok: false, reason: "alreadyRecorded" };
    }
    this.externalRefundRegistrations.push({ ...input });
    this.gatewayRefunds.set(input.ledgerEntryId, {
      ledgerEntryId: input.ledgerEntryId,
      jobId: input.jobId,
      paymentIntentId: input.paymentIntentId,
      amount: input.amount,
      reference: input.refundId,
      // created_at = 登记时刻（与 PG 一致，端口注释写明）
      createdAt: input.at,
    });
    if (input.shortfall !== undefined) {
      this.gatewayRefundShortfalls.set(input.ledgerEntryId, {
        ledgerEntryId: input.ledgerEntryId,
        jobId: input.jobId,
        paymentIntentId: input.paymentIntentId,
        ...input.shortfall,
      });
    }
    return { ok: true };
  }

  async registerExternalRefundPart(
    input: ExternalRefundRegistration,
  ): Promise<ExternalRefundRegistrationResult> {
    // 判断顺序与 PG 一致：先退款号，再「原路径已整条退过」，再同一
    // (分录, PI) 的 part，最后 parts 合计不超分录金额；全部判断完才写，
    // 两处一起写（方法体同步，对齐 PG 的同一个事务）。同一分录、不同
    // PaymentIntent 的已有 part 不算冲突（拆分路径逐笔来源登记）。
    // 退款号的「已用过」含已作废的退款（#2342，同 registerExternalRefund）
    const refundIdTaken =
      this.externalRefundRegistrations.some(
        (registration) => registration.refundId === input.refundId,
      ) ||
      [...this.gatewayRefunds.values()].some(
        (record) => record.reference === input.refundId,
      ) ||
      this.voidedGatewayRefunds.some(
        (record) => record.reference === input.refundId,
      ) ||
      [...this.gatewayRefundParts.values()].some(
        (part) => part.reference === input.refundId,
      ) ||
      this.voidedGatewayRefundParts.some(
        (part) => part.reference === input.refundId,
      );
    if (refundIdTaken) {
      return { ok: false, reason: "duplicateRefundId" };
    }
    if (
      this.gatewayRefunds.has(input.ledgerEntryId) ||
      this.gatewayRefundShortfalls.has(input.ledgerEntryId)
    ) {
      return { ok: false, reason: "alreadyRecorded" };
    }
    const key = `${input.ledgerEntryId}\u0000${input.paymentIntentId}`;
    if (this.gatewayRefundParts.has(key)) {
      return { ok: false, reason: "alreadyRecorded" };
    }
    // 分录查无（金额比不了）不在这里挡，交给写 part 撞外键（PG 同口径）
    const entry = this.ledger.find((item) => item.id === input.ledgerEntryId);
    if (
      entry !== undefined &&
      [...this.gatewayRefundParts.values()]
        .filter((part) => part.ledgerEntryId === input.ledgerEntryId)
        .reduce((total, part) => total + part.amount, 0) + input.amount >
        entry.amount
    ) {
      return { ok: false, reason: "alreadyRecorded" };
    }
    this.externalRefundRegistrations.push({ ...input });
    this.gatewayRefundParts.set(key, {
      ledgerEntryId: input.ledgerEntryId,
      jobId: input.jobId,
      paymentIntentId: input.paymentIntentId,
      amount: input.amount,
      reference: input.refundId,
      createdAt: input.at,
    });
    return { ok: true };
  }
}
