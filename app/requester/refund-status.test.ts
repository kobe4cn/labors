// refundLineDisplay（#1875）：详情页退款区一行按网关结果显示
// Refunded / Refund processing / 差额终态的金额拆分。写法同
// cancel-settlement.test.ts 的「refundCardAmounts（#1872）」。
import { describe, expect, it } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import type { GatewayRefundRecord, GatewayRefundShortfallRecord } from "../core/ports/ledger";

import { refundLineDisplay } from "./refund-status";

describe("refundLineDisplay（#1875）", () => {
  const refund = (overrides?: Partial<GatewayRefundRecord>): GatewayRefundRecord => ({
    ledgerEntryId: "refund-price",
    jobId: "job-1",
    paymentIntentId: "pi_1",
    amount: 12000,
    reference: "re_1",
    ...overrides,
  });
  const shortfall = (
    overrides?: Partial<GatewayRefundShortfallRecord>,
  ): GatewayRefundShortfallRecord => ({
    ledgerEntryId: "refund-price",
    jobId: "job-1",
    paymentIntentId: "pi_1",
    entryAmount: 12000,
    refundedAmount: 0,
    shortfall: 12000,
    ...overrides,
  });

  it("无网关记录：全部显示为处理中，不显示 Refunded", () => {
    expect(refundLineDisplay(12000)).toEqual({
      refundedCents: 0,
      processingCents: 12000,
      notAutoRefundedCents: 0,
    });
  });

  it("有网关退款、金额等于应退：全部显示 Refunded", () => {
    expect(refundLineDisplay(12000, refund())).toEqual({
      refundedCents: 12000,
      processingCents: 0,
      notAutoRefundedCents: 0,
    });
  });

  it("有网关退款、金额小于应退（写 refund 成功、写 shortfall 失败）：差额也显示为处理中", () => {
    expect(refundLineDisplay(12000, refund({ amount: 11000 }))).toEqual({
      refundedCents: 11000,
      processingCents: 1000,
      notAutoRefundedCents: 0,
    });
  });

  it("有 refund + shortfall（部分退款封顶，#1036）：已退部分 Refunded、差额是终态不算处理中（#2335）", () => {
    expect(
      refundLineDisplay(12000, refund({ amount: 9000 }), shortfall({
        entryAmount: 12000,
        refundedAmount: 9000,
        shortfall: 3000,
      })),
    ).toEqual({ refundedCents: 9000, processingCents: 0, notAutoRefundedCents: 3000 });
  });

  it("只有 shortfall、refundedAmount 为 0（可退余额为 0）：全部按终态显示，不显示处理中（#2335）", () => {
    expect(refundLineDisplay(12000, undefined, shortfall())).toEqual({
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 12000,
    });
  });

  it("差额已为 0 的 shortfall 记录（补登后差额清零）：全部 Refunded，不出终态金额（#2335）", () => {
    expect(
      refundLineDisplay(
        12000,
        refund({ amount: 12000 }),
        shortfall({ refundedAmount: 12000, shortfall: 0 }),
      ),
    ).toEqual({ refundedCents: 12000, processingCents: 0, notAutoRefundedCents: 0 });
  });

  it("网关退款金额大于应退：已退封顶为应退金额，处理中为 0（#1875 验收补）", () => {
    expect(refundLineDisplay(12000, refund({ amount: 15000 }))).toEqual({
      refundedCents: 12000,
      processingCents: 0,
      notAutoRefundedCents: 0,
    });
  });

  it("refund 与 shortfall 金额不一致时以 shortfall.refundedAmount 为准（#1875 验收补）", () => {
    expect(
      refundLineDisplay(
        12000,
        refund({ amount: 9000 }),
        shortfall({ refundedAmount: 8000 }),
      ),
    ).toEqual({ refundedCents: 8000, processingCents: 0, notAutoRefundedCents: 4000 });
  });

  it("网关外登记的部分退款（registerExternalRefund 带 shortfall，#2274）：按登记写出的记录显示已退部分，差额按终态（#2335）", async () => {
    const repo = new InMemoryRepository();
    expect(
      await repo.registerExternalRefund({
        ledgerEntryId: "refund-price",
        jobId: "job-1",
        paymentIntentId: "pi_1",
        amount: 9900,
        refundId: "re_manual_1",
        reason: "Refunded manually in the Stripe dashboard",
        operatorId: "op1",
        at: new Date("2026-12-19T00:00:00.000Z"),
        shortfall: { entryAmount: 12000, refundedAmount: 9900, shortfall: 2100 },
      }),
    ).toEqual({ ok: true });
    const { refunds, shortfalls } = await repo.listGatewayRefundOutcomes(["job-1"]);
    expect(refunds).toHaveLength(1);
    expect(shortfalls).toHaveLength(1);
    expect(refundLineDisplay(12000, refunds[0], shortfalls[0])).toEqual({
      refundedCents: 9900,
      processingCents: 0,
      notAutoRefundedCents: 2100,
    });
  });

  it("0 元行（没有退款分录的 Service Fee）：三格都是 0，不显示处理中", () => {
    expect(refundLineDisplay(0)).toEqual({
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
    });
  });

  describe("按资金来源拆退的 parts 合计（#2090）", () => {
    it("parts 合计满额：全部显示 Refunded，处理中为 0", () => {
      expect(refundLineDisplay(12000, undefined, undefined, 12000)).toEqual({
        refundedCents: 12000,
        processingCents: 0,
        notAutoRefundedCents: 0,
      });
    });

    it("parts 合计不足（某笔 PI 还没退）：差额显示处理中，不误判成终态（#2335）", () => {
      expect(refundLineDisplay(12000, undefined, undefined, 7000)).toEqual({
        refundedCents: 7000,
        processingCents: 5000,
        notAutoRefundedCents: 0,
      });
    });

    it("parts 与 shortfall 同时存在：以 shortfall.refundedAmount 为准，差额按终态（#2335）", () => {
      expect(
        refundLineDisplay(
          12000,
          undefined,
          shortfall({ refundedAmount: 9000, shortfall: 3000 }),
          12000,
        ),
      ).toEqual({ refundedCents: 9000, processingCents: 0, notAutoRefundedCents: 3000 });
    });

    it("parts 合计超过分录金额：已退封顶为分录金额", () => {
      expect(refundLineDisplay(12000, undefined, undefined, 15000)).toEqual({
        refundedCents: 12000,
        processingCents: 0,
        notAutoRefundedCents: 0,
      });
    });
  });

  // #2946：网关退款在 Stripe 上还没确认（gateway_refund_events 最新
  // 状态 pending / requires_action）时按「还没退」处理；succeeded 或
  // 没有事件行（不带 gatewayStatus）维持现有显示。
  describe("网关退款状态 pending（#2946）", () => {
    it("gatewayStatus 是 pending：金额全部显示处理中，不显示 Refunded", () => {
      expect(refundLineDisplay(12000, refund({ gatewayStatus: "pending" }))).toEqual({
        refundedCents: 0,
        processingCents: 12000,
        notAutoRefundedCents: 0,
      });
    });

    it("gatewayStatus 是 requires_action：同样全部显示处理中", () => {
      expect(
        refundLineDisplay(12000, refund({ gatewayStatus: "requires_action" })),
      ).toEqual({
        refundedCents: 0,
        processingCents: 12000,
        notAutoRefundedCents: 0,
      });
    });

    it("gatewayStatus 是 succeeded：与没有状态时一致，全部显示 Refunded", () => {
      expect(refundLineDisplay(12000, refund({ gatewayStatus: "succeeded" }))).toEqual({
        refundedCents: 12000,
        processingCents: 0,
        notAutoRefundedCents: 0,
      });
    });

    it("没有 gatewayStatus（网关上还没有事件行）：维持现有显示，全部 Refunded", () => {
      expect(refundLineDisplay(12000, refund())).toEqual({
        refundedCents: 12000,
        processingCents: 0,
        notAutoRefundedCents: 0,
      });
    });

    it.each(["failed", "canceled"] as const)(
      "gatewayStatus 是 %s：显示与现在完全一致（不在 #2946 改），全部 Refunded",
      (gatewayStatus) => {
        expect(refundLineDisplay(12000, refund({ gatewayStatus }))).toEqual(
          refundLineDisplay(12000, refund()),
        );
        expect(refundLineDisplay(12000, refund({ gatewayStatus }))).toEqual({
          refundedCents: 12000,
          processingCents: 0,
          notAutoRefundedCents: 0,
        });
      },
    );

    it.each(["succeeded", "failed", "canceled"] as const)(
      "%s + shortfall：差额终态显示不变（#2335）",
      (gatewayStatus) => {
        const s = shortfall({ entryAmount: 12000, refundedAmount: 9000, shortfall: 3000 });
        expect(
          refundLineDisplay(12000, refund({ amount: 9000, gatewayStatus }), s),
        ).toEqual(refundLineDisplay(12000, refund({ amount: 9000 }), s));
      },
    );

    it("pending + shortfall：终态优先（#2335），已退部分按 shortfall.refundedAmount、差额进终态，不因 pending 变成处理中", () => {
      expect(
        refundLineDisplay(
          12000,
          refund({ amount: 9000, gatewayStatus: "pending" }),
          shortfall({
            entryAmount: 12000,
            refundedAmount: 9000,
            shortfall: 3000,
          }),
        ),
      ).toEqual({ refundedCents: 9000, processingCents: 0, notAutoRefundedCents: 3000 });
    });
  });
});
