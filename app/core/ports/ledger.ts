// 账本的持久化端口 LedgerRepository（#466 从 ports.ts 拆出；条目类型在 ../ledger.ts）。

import type { LedgerEntry, NewLedgerEntry } from "../ledger";

/** 账本只追加（#466 从 Repository 拆出）。 */
export interface LedgerRepository {
  appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry>;
  listLedgerEntries(): Promise<LedgerEntry[]>;
}
