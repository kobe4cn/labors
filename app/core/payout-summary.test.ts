// pendingPayables（#374）：从账本余额里取「待打款」统计——PAYABLE:<workerId>
// 正余额的合计与个数，筛法与 marketplace.executePayout 一致（只统计会被
// 打款转出的账户）。覆盖：空账本、0 余额、已打款（转出后归零）账户、
// 多 Worker 合计、负余额不计入、非 PAYABLE 账户不计入。
import { describe, expect, it } from "vitest";

import type { LedgerEntry } from "./ledger";
import { balances } from "./ledger";
import { pendingPayables } from "./payout-summary";

const NOW = new Date("2026-12-08T08:00:00.000Z");

function entry(from: string, to: string, amount: number): LedgerEntry {
  return { id: crypto.randomUUID(), at: NOW, from, to, amount, memo: "test" };
}

describe("pendingPayables", () => {
  it("空账本：合计 0、个数 0", () => {
    expect(pendingPayables([])).toEqual({ workerCount: 0, total: 0 });
  });

  it("多个 Worker 的正余额：合计与个数", () => {
    const entries = [
      entry("SECURED:job-1", "PAYABLE:w1", 10_000),
      entry("SECURED:job-2", "PAYABLE:w2", 25_550),
      // 同一 Worker 两笔：个数仍计 1
      entry("SECURED:job-3", "PAYABLE:w1", 4_450),
    ];

    expect(pendingPayables(entries)).toEqual({ workerCount: 2, total: 40_000 });
  });

  it("已打款账户（转出后余额 0）不计入", () => {
    const entries = [
      entry("SECURED:job-1", "PAYABLE:w1", 10_000),
      entry("PAYABLE:w1", "PAIDOUT:w1", 10_000),
      entry("SECURED:job-2", "PAYABLE:w2", 6_000),
    ];

    expect(pendingPayables(entries)).toEqual({ workerCount: 1, total: 6_000 });
  });

  it("负余额的 PAYABLE 账户不计入（与 executePayout 的正余额筛法一致）", () => {
    // Recovery 扣回（#333）记 PAYABLE -> RECOVERY，Worker 未结时余额可为负
    const entries = [
      entry("PAYABLE:w1", "RECOVERY:w1", 3_000),
      entry("SECURED:job-1", "PAYABLE:w2", 8_000),
    ];

    expect(pendingPayables(entries)).toEqual({ workerCount: 1, total: 8_000 });
  });

  it("非 PAYABLE 账户（SECURED / FEE / REQUESTER …）不计入", () => {
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 10_000),
      entry("SECURED:job-1", "FEE", 30),
    ];

    expect(pendingPayables(entries)).toEqual({ workerCount: 0, total: 0 });
  });

  it("与 balances() 对齐：输入任意账本时，合计等于全部 PAYABLE 正余额之和", () => {
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 50_000),
      entry("SECURED:job-1", "PAYABLE:w1", 49_700),
      entry("SECURED:job-1", "FEE", 300),
      entry("SECURED:job-2", "PAYABLE:w2", 12_300),
      entry("PAYABLE:w2", "PAIDOUT:w2", 12_300),
    ];
    const snapshot = balances(entries);
    let expectedTotal = 0;
    let expectedCount = 0;
    for (const [account, amount] of snapshot) {
      if (account.startsWith("PAYABLE:") && amount > 0) {
        expectedTotal += amount;
        expectedCount += 1;
      }
    }

    expect(pendingPayables(entries)).toEqual({
      workerCount: expectedCount,
      total: expectedTotal,
    });
  });
});
