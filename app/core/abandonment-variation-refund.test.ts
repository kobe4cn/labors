import { describe, expect, it } from "vitest";

import type { TopUp } from "./ports/job";
import {
  abandonmentVariationRefundEntries,
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "./abandonment-variation-refund";

/** 一笔已付款（applied）的 Variation Top-up，金额可覆盖。 */
function appliedVariationTopUp(overrides?: Partial<TopUp>): TopUp {
  return {
    id: "tu-1",
    jobId: "job-1",
    kind: "variation",
    assignmentId: "a-1",
    variationIndex: 0,
    amount: 2_500,
    fee: 125,
    paymentFee: 30,
    status: "applied",
    createdAt: new Date("2026-12-08T07:00:00.000Z"),
    updatedAt: new Date("2026-12-08T07:30:00.000Z"),
    ...overrides,
  } as TopUp;
}

const AT = new Date("2026-12-08T08:00:00.000Z");

function entriesFor(topUps: TopUp[]) {
  return abandonmentVariationRefundEntries({
    topUps,
    assignmentId: "a-1",
    requesterId: "r1",
    jobId: "job-1",
    at: AT,
  });
}

describe("abandonmentVariationRefundEntries（#3048）", () => {
  it("一笔已付 Variation：追加金额、Service Fee、支付手续费各一条退款分录，逐字段核对", () => {
    expect(entriesFor([appliedVariationTopUp()])).toEqual([
      {
        at: AT,
        from: "SECURED:job-1",
        to: "REQUESTER:r1",
        amount: 2_500,
        jobId: "job-1",
        memo: ABANDONMENT_VARIATION_MEMO,
      },
      {
        at: AT,
        from: "FEE",
        to: "REQUESTER:r1",
        amount: 125,
        jobId: "job-1",
        memo: ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
      },
      {
        at: AT,
        from: "PAYMENT_FEE",
        to: "REQUESTER:r1",
        amount: 30,
        jobId: "job-1",
        memo: ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
      },
    ]);
  });

  it("多笔已付 Variation 求和：三项各一条分录，金额是合计", () => {
    const entries = entriesFor([
      appliedVariationTopUp({ id: "tu-1", amount: 2_500, fee: 125, paymentFee: 30 }),
      appliedVariationTopUp({ id: "tu-2", amount: 1_000, fee: 50, paymentFee: 20 }),
    ]);
    expect(entries.map((entry) => entry.amount)).toEqual([3_500, 175, 50]);
    expect(entries.map((entry) => entry.from)).toEqual([
      "SECURED:job-1",
      "FEE",
      "PAYMENT_FEE",
    ]);
  });

  it("只退本 Assignment 名下的：同一 Job 另一个 Assignment 的 Variation 不算", () => {
    const otherAssignment = appliedVariationTopUp({
      id: "tu-other",
      assignmentId: "a-2",
    });
    expect(entriesFor([otherAssignment])).toEqual([]);
  });

  it("只退已付款（applied）的：pending 不退（晚到的钱由 confirmTopUp 退回），void、refunded 不退", () => {
    const entries = entriesFor([
      appliedVariationTopUp({ id: "tu-pending", status: "pending" }),
      appliedVariationTopUp({ id: "tu-void", status: "void" }),
      appliedVariationTopUp({ id: "tu-refunded", status: "refunded" }),
      appliedVariationTopUp(),
    ]);
    expect(entries.map((entry) => entry.amount)).toEqual([2_500, 125, 30]);
  });

  it("price_change 的 Top-up 不退：加价部分留在托管里，由取消 / 过期路径按净额退", () => {
    const priceChange = appliedVariationTopUp({
      id: "tu-price",
      kind: "price_change",
      newPrice: 12_500,
      assignmentId: undefined,
      variationIndex: undefined,
    } as Partial<TopUp>);
    expect(entriesFor([priceChange])).toEqual([]);
  });

  it("某项为 0 不写那条分录：paymentFee 0 不写 PAYMENT_FEE，amount 0 不写 SECURED，fee 0 不写 FEE", () => {
    // paymentFee 0（平台承担，口径同收款侧）。
    expect(
      entriesFor([appliedVariationTopUp({ paymentFee: 0 })]).map(
        (entry) => entry.from,
      ),
    ).toEqual(["SECURED:job-1", "FEE"]);
    // 三项全 0：一条分录都不写。
    expect(entriesFor([appliedVariationTopUp({ amount: 0, fee: 0, paymentFee: 0 })])).toEqual([]);
    // fee 合计为 0（单笔 amount 非 0）：只写 SECURED 一条。
    expect(
      entriesFor([appliedVariationTopUp({ fee: 0, paymentFee: 0 })]).map(
        (entry) => entry.from,
      ),
    ).toEqual(["SECURED:job-1"]);
  });

  it("没有 applied Top-up 时返回空数组：一条分录都不写", () => {
    expect(entriesFor([])).toEqual([]);
  });
});
