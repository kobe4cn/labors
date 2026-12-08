import { describe, expect, it } from "vitest";

import { InMemoryRepository } from "./fakes";
import type { LedgerEntry } from "./ledger";
import { balances } from "./ledger";
import type { Repository } from "./ports";

function entry(from: string, to: string, amount: number): LedgerEntry {
  return {
    id: crypto.randomUUID(),
    at: new Date("2026-12-08T08:00:00.000Z"),
    from,
    to,
    amount,
    memo: "test",
  };
}

describe("balances", () => {
  it("每条账目从一个账户转入另一个账户，所有账户余额之和恒为 0", () => {
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 10_000),
      entry("REQUESTER:r1", "FEE", 500),
      entry("SECURED:job-1", "PAYABLE:w1", 10_000),
    ];

    const result = balances(entries);

    let sum = 0;
    for (const amount of result.values()) sum += amount;
    expect(sum).toBe(0);
  });

  it("按账户累计转出与转入", () => {
    const entries = [
      entry("REQUESTER:r1", "FEE", 500),
      entry("REQUESTER:r1", "FEE", 300),
      entry("REQUESTER:r2", "SECURED:job-1", 10_000),
    ];

    const result = balances(entries);

    expect(result.get("REQUESTER:r1")).toBe(-800);
    expect(result.get("REQUESTER:r2")).toBe(-10_000);
    expect(result.get("FEE")).toBe(800);
    expect(result.get("SECURED:job-1")).toBe(10_000);
  });

  it("空账本的余额之和为 0", () => {
    expect(balances([]).size).toBe(0);
  });
});

describe("Repository 账本只追加", () => {
  it("Repository 接口不提供 update / delete 方法", () => {
    const repo: Repository = new InMemoryRepository();

    // @ts-expect-error 账本只追加：Repository 不提供 updateLedgerEntry
    repo.updateLedgerEntry;
    // @ts-expect-error 账本只追加：Repository 不提供 deleteLedgerEntry
    repo.deleteLedgerEntry;
    // @ts-expect-error Repository 不提供 updateJob（状态流转走追加）
    repo.updateJob;

    expect(repo).toBeTruthy();
  });
});
