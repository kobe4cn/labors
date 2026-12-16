// 内存 Repository 的 Payout 部分（#466 从 fakes.ts 拆出）。

import type { LedgerEntry, NewLedgerEntry } from "../../ledger";
import { PayoutLineAlreadySettledError } from "../../payout-result";
import type {
  NewPayoutBatchLine,
  NewPayoutLineResult,
  Payout,
  PayoutBatchLine,
  PayoutBatchLineForExport,
  PayoutLineResult,
  PayoutRepository,
  WorkerPayoutLine,
} from "../../ports";
import { maskNzBankAccount } from "../../../worker/bank-account";
import { encryptBankAccountNumber } from "../../../worker/bank-account-crypto.server";
import { InMemoryAssignmentStore } from "./assignment";

/**
 * 存储里的批次行（#1719、#1722）：完整账号（明文快照）与它的密文
 *（以该行 worker_id 作 AAD），对应 payout_lines 的同名列；掩码是
 * PayoutBatchLine 自己的字段。读取按字段显式构造：copyLine 与 Worker
 * 读法只带掩码，copyExportLine（getPayoutBatch）再加完整账号，密文只留
 * 在存储里；读取路径改成解密在后续票。
 */
type StoredPayoutLine = PayoutBatchLineForExport & {
  accountNumberCiphertext: string;
};

function copyPayout(payout: Payout): Payout {
  return {
    ...payout,
    at: new Date(payout.at),
    lines: payout.lines.map((line) => ({ ...line })),
  };
}

function copyResult(result: PayoutLineResult): PayoutLineResult {
  return { ...result, at: new Date(result.at) };
}

function copyLine(line: StoredPayoutLine): PayoutBatchLine {
  // 按字段显式构造、不用展开：存储行带完整账号与密文（#1719），展开会
  // 把它们也带给调用方（掩码读法不该有，#1722）。
  return {
    id: line.id,
    payoutId: line.payoutId,
    lineNo: line.lineNo,
    workerId: line.workerId,
    amount: line.amount,
    recovered: line.recovered,
    status: line.status,
    accountName: line.accountName,
    accountNumberMasked: line.accountNumberMasked,
    payableEntryIds: [...line.payableEntryIds],
  };
}

function copyExportLine(line: StoredPayoutLine): PayoutBatchLineForExport {
  // 完整账号只给 getPayoutBatch（ADR 0015）：显式构造，密文不出去。
  // 本票直接读存储的明文列，解密留给 #1723。
  return { ...copyLine(line), accountNumber: line.accountNumber };
}

/** Payout 层（#466）。 */
export class InMemoryPayoutStore extends InMemoryAssignmentStore implements PayoutRepository {
  private readonly payouts: Payout[] = [];
  private readonly payoutLines: StoredPayoutLine[] = [];
  private readonly payoutLineResults: PayoutLineResult[] = [];
  /** 对齐 PG payouts.seq 的自增批次序号。 */
  private payoutSeq = 0;

  async savePayout(payout: Omit<Payout, "id" | "seq">): Promise<Payout> {
    const saved = copyPayout({
      ...payout,
      id: crypto.randomUUID(),
      seq: ++this.payoutSeq,
    });
    this.payouts.push(saved);
    return copyPayout(saved);
  }

  async savePayoutWithLines(
    payout: Omit<Payout, "id" | "seq" | "lines">,
    lines: NewPayoutBatchLine[],
    entries: NewLedgerEntry[],
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] }> {
    // 对齐 PG 同一个事务的语义：批次、行、账本条目先全部算好（条目逐条
    // 过失败钩子，测试用 failNextLedgerAppend 注入），都成功后才一起
    // 提交，中途抛错时什么都不留，序号也不前进。全程同步，没有 await。
    // 与 PG 相同的落库形状：批次 jsonb lines 写空数组，明细在批次行。
    // 加密和掩码放在最前面（与 PG 在事务外算一致）：账号不是规范账号时
    // 加密模块先抛固定文案（不带账号），这时还没有任何写入。
    const encrypted = lines.map((line) => ({
      ...line,
      accountNumberCiphertext: encryptBankAccountNumber(
        line.workerId,
        line.accountNumber,
      ),
      accountNumberMasked: maskNzBankAccount(line.accountNumber),
    }));
    const saved = copyPayout({
      ...payout,
      lines: [],
      id: crypto.randomUUID(),
      seq: this.payoutSeq + 1,
    });
    const savedLines = encrypted.map((line, index) => ({
      ...line,
      id: crypto.randomUUID(),
      payoutId: saved.id,
      lineNo: index + 1,
      status: "pending" as const,
      // 存储行不经 copyLine，数组要自己复制：调用方之后改入参不影响已存数据。
      payableEntryIds: [...line.payableEntryIds],
    }));
    const savedEntries: LedgerEntry[] = [];
    for (const entry of entries) {
      this.maybeFailLedgerAppend();
      savedEntries.push({ ...entry, id: crypto.randomUUID() });
    }
    this.payoutSeq = saved.seq;
    this.payouts.push(saved);
    this.payoutLines.push(...savedLines);
    this.ledger.push(...savedEntries);
    return { payout: copyPayout(saved), lines: savedLines.map(copyLine) };
  }

  async recordPayoutLineResult(
    result: NewPayoutLineResult,
    entries: NewLedgerEntry[],
  ): Promise<PayoutLineResult> {
    // 对齐 PG 同一个事务的语义（写法同 savePayoutWithLines）：先找到行，
    // 不是待转账就抛冲突、什么都不写；账目逐条过失败钩子
    // （failNextLedgerAppend），全部通过后才一起改行状态、追加账目、
    // 插登记记录，中途抛错时三样都不留。全程同步，没有 await。
    const line = this.payoutLines.find(
      (candidate) => candidate.id === result.payoutLineId,
    );
    if (line === undefined || line.status !== "pending") {
      throw new PayoutLineAlreadySettledError();
    }
    const savedEntries: LedgerEntry[] = [];
    for (const entry of entries) {
      this.maybeFailLedgerAppend();
      savedEntries.push({ ...entry, id: crypto.randomUUID() });
    }
    line.status = result.outcome;
    const saved: PayoutLineResult = { id: crypto.randomUUID(), ...result };
    this.payoutLineResults.push(saved);
    this.ledger.push(...savedEntries);
    return copyResult(saved);
  }

  async listPayoutLineResults(): Promise<PayoutLineResult[]> {
    return this.payoutLineResults.map(copyResult);
  }

  async listPayoutLines(): Promise<PayoutBatchLine[]> {
    // 与 PG 相同：按批次 seq、行号排序。行按批次顺序写入，lineNo 升序，
    // 数组顺序已经一致；sort 仍是稳定的，防御以后插入顺序变化。
    const seqOf = new Map(this.payouts.map((p) => [p.id, p.seq]));
    return [...this.payoutLines]
      .sort(
        (a, b) =>
          (seqOf.get(a.payoutId) ?? 0) - (seqOf.get(b.payoutId) ?? 0) ||
          a.lineNo - b.lineNo,
      )
      .map(copyLine);
  }

  async listPayoutLinesForWorker(
    workerId: string,
  ): Promise<WorkerPayoutLine[]> {
    // Worker 读法（#1704）：只返回本人的行，账号只有掩码——完整账号与
    // 户名不进返回值。排序、一次查出与 listPayoutLines 相同。
    const payoutOf = new Map(this.payouts.map((p) => [p.id, p]));
    return [...this.payoutLines]
      .filter((line) => line.workerId === workerId)
      .sort(
        (a, b) =>
          (payoutOf.get(a.payoutId)?.seq ?? 0) -
            (payoutOf.get(b.payoutId)?.seq ?? 0) || a.lineNo - b.lineNo,
      )
      .map((line) => {
        const payout = payoutOf.get(line.payoutId);
        if (payout === undefined) {
          // 行必然跟着某个批次写入（savePayoutWithLines），走不到。
          throw new Error("payout_lines 引用了不存在的批次");
        }
        return {
          id: line.id,
          payoutId: line.payoutId,
          lineNo: line.lineNo,
          workerId: line.workerId,
          amount: line.amount,
          recovered: line.recovered,
          status: line.status,
          accountNumberMasked: line.accountNumberMasked,
          payableEntryIds: [...line.payableEntryIds],
          payoutAt: new Date(payout.at),
          payoutSeq: payout.seq,
        };
      });
  }

  async getPayoutBatch(
    id: string,
  ): Promise<
    { payout: Payout; lines: PayoutBatchLineForExport[] } | undefined
  > {
    const payout = this.payouts.find((p) => p.id === id);
    if (payout === undefined) {
      return undefined;
    }
    return {
      payout: copyPayout(payout),
      lines: this.payoutLines
        .filter((line) => line.payoutId === id)
        .sort((a, b) => a.lineNo - b.lineNo)
        .map(copyExportLine),
    };
  }

  async getPayoutBatchMasked(
    id: string,
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] } | undefined> {
    // 掩码读法（#1760）：行用 copyLine 显式构造，密文与完整账号不出去。
    const payout = this.payouts.find((p) => p.id === id);
    if (payout === undefined) {
      return undefined;
    }
    return {
      payout: copyPayout(payout),
      lines: this.payoutLines
        .filter((line) => line.payoutId === id)
        .sort((a, b) => a.lineNo - b.lineNo)
        .map(copyLine),
    };
  }

  async listPayouts(): Promise<Payout[]> {
    return this.payouts.map(copyPayout);
  }

  /**
   * 存储里批次行的加密列（#1719）：port 上没有读密文的口，只给测试
   * 核对存储用（不在 port 上，同 failNextLedgerAppend 只活在 fake 上）。
   */
  storedPayoutLineCrypto(
    payoutLineId: string,
  ): { accountNumberCiphertext: string; accountNumberMasked: string } | undefined {
    const line = this.payoutLines.find(
      (candidate) => candidate.id === payoutLineId,
    );
    if (line === undefined) return undefined;
    return {
      accountNumberCiphertext: line.accountNumberCiphertext,
      accountNumberMasked: line.accountNumberMasked,
    };
  }
}
