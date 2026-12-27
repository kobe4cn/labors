// offsetExternalRefunds（#3127，REF-036）：取消前有人在 Stripe 后台对该
// 单 PaymentIntent 做了退款（网关外，origin=external，不挂在退款分录
// 上），取消后退款派发按 PI 可退余额封顶、只退了剩下的部分，其余写成
// 差额记录。发单方实际已全额拿回，按退款卡行序（Job price → Service
// Fee → Payment Fee）把各行差额抵扣成「已退」：每行从该行 PI 的剩余
// 额度里扣 min(剩余额度, 差额)，扣掉的加进已退，processingCents 不动，
// 额度多出的部分丢掉。用例数据形状照 refund-status.test.ts「有 refund +
// shortfall（部分退款封顶，#1036）」与 j026 / j029 报告。
import { describe, expect, it } from "vitest";

import type { Cents } from "../core/money";

import { offsetExternalRefunds } from "./external-refund-offset";
import type { RefundLineDisplay } from "./refund-status";

describe("offsetExternalRefunds（#3127，REF-036）", () => {
  // j029 的形状：Grab 前取消，三行分录（Job price 12000 / Service Fee
  // 550 / Payment Fee 370）都按可退余额封顶派发、各有差额，同一笔 PI
  // 上有人网关外退了 11670。
  const jobPrice = { refundedCents: 1300, processingCents: 0, notAutoRefundedCents: 10700 };
  const serviceFee = { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 550 };
  const paymentFee = { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 370 };
  const j029Lines = [
    { display: jobPrice, paymentIntentId: "pi_1" },
    { display: serviceFee, paymentIntentId: "pi_1" },
    { display: paymentFee, paymentIntentId: "pi_1" },
  ];

  /** 三格之和等于该行原金额（抵扣只是从差额格挪进已退格）。 */
  const expectSumsKept = (
    input: readonly { display: RefundLineDisplay }[],
    output: readonly RefundLineDisplay[],
  ) => {
    input.forEach((line, i) => {
      const original =
        line.display.refundedCents +
        line.display.processingCents +
        line.display.notAutoRefundedCents;
      const summed =
        output[i].refundedCents +
        output[i].processingCents +
        output[i].notAutoRefundedCents;
      expect(summed).toBe(original);
    });
  };

  it("j029 形状：同一 PI 的网关外退款把三行差额全部抵扣，没有「不会自动退回」", () => {
    const result = offsetExternalRefunds(j029Lines, new Map([["pi_1", 11670]]));

    expect(result).toEqual([
      { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      { refundedCents: 550, processingCents: 0, notAutoRefundedCents: 0 },
      { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
    ]);
    expectSumsKept(j029Lines, result);
  });

  it("额度只够第一行：只抵 Job price，后面的行差额原样保留", () => {
    const result = offsetExternalRefunds(j029Lines, new Map([["pi_1", 5000]]));

    expect(result).toEqual([
      { refundedCents: 6300, processingCents: 0, notAutoRefundedCents: 5700 },
      serviceFee,
      paymentFee,
    ]);
    expectSumsKept(j029Lines, result);
  });

  it("额度超过差额合计：三行全部抵扣，多出的额度丢掉、不进任何一格", () => {
    const result = offsetExternalRefunds(j029Lines, new Map([["pi_1", 999_999]]));

    expect(result).toEqual([
      { refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 },
      { refundedCents: 550, processingCents: 0, notAutoRefundedCents: 0 },
      { refundedCents: 370, processingCents: 0, notAutoRefundedCents: 0 },
    ]);
    expectSumsKept(j029Lines, result);
    // 多出的 999_999 - 11_620 不落进最后一行
    expect(result[2].refundedCents).toBe(370);
  });

  it("别的 PI 的额度不抵：各行原样返回", () => {
    const result = offsetExternalRefunds(j029Lines, new Map([["pi_other", 999_999]]));

    expect(result).toEqual([jobPrice, serviceFee, paymentFee]);
    expectSumsKept(j029Lines, result);
  });

  it("没有差额的行与处理中的行不动，也不消耗额度：同一 PI 的下一行仍能全额抵扣", () => {
    const settled = { refundedCents: 600, processingCents: 0, notAutoRefundedCents: 0 };
    const processing = { refundedCents: 0, processingCents: 370, notAutoRefundedCents: 0 };
    const shortfallLine = { refundedCents: 0, processingCents: 0, notAutoRefundedCents: 300 };
    const input = [
      { display: settled, paymentIntentId: "pi_1" },
      { display: processing, paymentIntentId: "pi_1" },
      { display: shortfallLine, paymentIntentId: "pi_1" },
      { display: shortfallLine, paymentIntentId: null },
    ];
    const result = offsetExternalRefunds(input, new Map([["pi_1", 300]]));

    expect(result).toEqual([
      settled,
      processing,
      { refundedCents: 300, processingCents: 0, notAutoRefundedCents: 0 },
      shortfallLine,
    ]);
    expectSumsKept(input, result);
  });

  it("没有该 PI 的额度时全部原样返回；调用方的 Map 不被改", () => {
    const budget = new Map<string, Cents>([["pi_other", 1000]]);
    const result = offsetExternalRefunds(j029Lines, budget);

    expect(result).toEqual([jobPrice, serviceFee, paymentFee]);
    expect([...budget.entries()]).toEqual([["pi_other", 1000]]);
  });
});
