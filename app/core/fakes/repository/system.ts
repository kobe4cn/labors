// 内存 Repository 的系统状态部分（#466 从 fakes.ts 拆出）。

import type { SystemState, SystemStateRepository } from "../../ports";
import { InMemoryPayoutStore } from "./payout";

/** 系统状态层（#466）。 */
export class InMemorySystemStateStore extends InMemoryPayoutStore implements SystemStateRepository {
  private systemState: SystemState | undefined;

  async getSystemState(): Promise<SystemState | undefined> {
    return this.systemState === undefined
      ? undefined
      : { lastAdvancedAt: new Date(this.systemState.lastAdvancedAt) };
  }

  async saveSystemState(state: SystemState): Promise<void> {
    this.systemState = { lastAdvancedAt: new Date(state.lastAdvancedAt) };
  }
}
