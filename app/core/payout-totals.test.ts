// sumPayoutLinesByStatus（#1443，方案 B）：打款页历史行与抽屉的三项合计
//「已转账 / 待转账 / 转账失败」各算各的——「实付」只含已转账的行，
// 转账失败的金额不再被算成实付。覆盖：三种状态混合、空数组、只有
// failed、只有 paid、同一状态多行累加、输入不被改动。
import { describe, expect, it } from "vitest";

import { sumPayoutLinesByStatus } from "./payout-totals";

describe("sumPayoutLinesByStatus", () => {
  it("三种状态混合：每项只含自己那一状态的行，同一状态多行累加，失败金额不进「已转账」", () => {
    const lines = [
      { amount: 10_766, status: "pending" },
      { amount: 6_150, status: "paid" },
      { amount: 12_000, status: "failed" },
      { amount: 3_850, status: "paid" },
      { amount: 900, status: "pending" },
    ] as const;

    expect(sumPayoutLinesByStatus(lines)).toEqual({
      paid: 10_000,
      pending: 11_666,
      failed: 12_000,
    });
  });

  it("空数组：三项都是 0", () => {
    expect(sumPayoutLinesByStatus([])).toEqual({
      paid: 0,
      pending: 0,
      failed: 0,
    });
  });

  it("只有 failed：「已转账」与「待转账」都是 0，失败的金额只进「转账失败」", () => {
    const lines = [
      { amount: 12_000, status: "failed" },
      { amount: 500, status: "failed" },
    ] as const;

    expect(sumPayoutLinesByStatus(lines)).toEqual({
      paid: 0,
      pending: 0,
      failed: 12_500,
    });
  });

  it("只有 paid：另两项是 0", () => {
    const lines = [{ amount: 10_766, status: "paid" }] as const;

    expect(sumPayoutLinesByStatus(lines)).toEqual({
      paid: 10_766,
      pending: 0,
      failed: 0,
    });
  });

  it("不改入参：每次调用都拿到新对象，累加不写回入参", () => {
    const lines = [{ amount: 5_000, status: "pending" }] as const;
    const first = sumPayoutLinesByStatus(lines);
    const second = sumPayoutLinesByStatus(lines);

    expect(lines).toEqual([{ amount: 5_000, status: "pending" }]);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });
});
