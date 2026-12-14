// 内存 Repository 的 Payout 部分（#466 从 fakes.ts 拆出）。

import type {
  NewPayoutBatchLine,
  Payout,
  PayoutBatchLine,
  PayoutRepository,
} from "../../ports";
import { InMemoryAssignmentStore } from "./assignment";

function copyPayout(payout: Payout): Payout {
  return {
    ...payout,
    at: new Date(payout.at),
    lines: payout.lines.map((line) => ({ ...line })),
  };
}

function copyLine(line: PayoutBatchLine): PayoutBatchLine {
  return {
    ...line,
    payableEntryIds: [...line.payableEntryIds],
  };
}

/** Payout 层（#466）。 */
export class InMemoryPayoutStore extends InMemoryAssignmentStore implements PayoutRepository {
  private readonly payouts: Payout[] = [];
  private readonly payoutLines: PayoutBatchLine[] = [];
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
    payout: Omit<Payout, "id" | "seq">,
    lines: NewPayoutBatchLine[],
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] }> {
    // 与 PG 相同的落库形状：批次 jsonb lines 写空数组，明细在批次行。
    const saved = copyPayout({
      ...payout,
      lines: [],
      id: crypto.randomUUID(),
      seq: ++this.payoutSeq,
    });
    this.payouts.push(saved);
    const savedLines = lines.map((line, index) =>
      copyLine({
        ...line,
        id: crypto.randomUUID(),
        payoutId: saved.id,
        lineNo: index + 1,
        status: "pending",
      }),
    );
    this.payoutLines.push(...savedLines);
    return { payout: copyPayout(saved), lines: savedLines.map(copyLine) };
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

  async getPayoutBatch(
    id: string,
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] } | undefined> {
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
}
