import { describe, expect, it } from "vitest";

import { workerPayableOnAcceptance } from "./payable";

describe("workerPayableOnAcceptance", () => {
  it("没有 Variation 时等于 Job 价格", () => {
    expect(workerPayableOnAcceptance(10_000, [])).toBe(10_000);
  });

  it("只累加 approved Variation，忽略 pending 和 rejected", () => {
    const variations = [
      { amount: 2_000, status: "approved" },
      { amount: 3_000, status: "pending" },
      { amount: 4_000, status: "rejected" },
    ] as const;
    expect(workerPayableOnAcceptance(10_000, variations)).toBe(12_000);
  });

  it("合计金额过 assertCents：负数被拒", () => {
    expect(() =>
      workerPayableOnAcceptance(1_000, [
        { amount: -2_000, status: "approved" },
      ]),
    ).toThrow(/>= 0/);
  });
});
