// 内存 Repository 的 Payout 部分（#466 从 fakes.ts 拆出）。

import type { Payout, PayoutRepository } from "../../ports";
import { InMemoryAssignmentStore } from "./assignment";

function copyPayout(payout: Payout): Payout {
  return {
    ...payout,
    at: new Date(payout.at),
    lines: payout.lines.map((line) => ({ ...line })),
  };
}

/** Payout 层（#466）。 */
export class InMemoryPayoutStore extends InMemoryAssignmentStore implements PayoutRepository {
  private readonly payouts: Payout[] = [];

  async savePayout(payout: Omit<Payout, "id">): Promise<Payout> {
    const saved = copyPayout({ ...payout, id: crypto.randomUUID() });
    this.payouts.push(saved);
    return copyPayout(saved);
  }

  async listPayouts(): Promise<Payout[]> {
    return this.payouts.map(copyPayout);
  }
}
