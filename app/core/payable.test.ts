import { describe, expect, it } from "vitest";

import { workerPayableOnAcceptance } from "./payable";
import type { Variation } from "./ports";

const PROPOSED_AT = new Date("2026-12-08T10:00:00.000Z");

function variation(
  amount: number,
  status: Variation["status"],
): Variation {
  return {
    amount,
    status,
    note: { text: "Stairs involved", lang: "en" },
    proposedAt: PROPOSED_AT,
    ...(status === "pending" ? {} : { respondedAt: PROPOSED_AT }),
  };
}

describe("workerPayableOnAcceptance", () => {
  it("没有 Variation 时等于 Job 价格", () => {
    expect(workerPayableOnAcceptance(10_000, [])).toBe(10_000);
  });

  it("只累加 approved Variation，忽略 pending 和 rejected", () => {
    const variations = [
      variation(2_000, "approved"),
      variation(3_000, "pending"),
      variation(4_000, "rejected"),
    ];
    expect(workerPayableOnAcceptance(10_000, variations)).toBe(12_000);
  });

  it("合计金额过 assertCents：负数被拒", () => {
    expect(() =>
      workerPayableOnAcceptance(1_000, [variation(-2_000, "approved")]),
    ).toThrow(/>= 0/);
  });
});
