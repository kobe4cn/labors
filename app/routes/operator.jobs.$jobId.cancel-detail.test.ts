// /operator/jobs/:jobId 事件记录取消行的详情文字（#3422，#3327 的补全）：
// 「已退 + 处理中」「退款失败 + 处理中」「已退 + 退款失败 + 处理中」三种
// 组合都要把所有非零金额列出来，不再只显示其中一个。金额段由 cancel 的
// 网关退款状态决定（refundStatusFor 同一口径，逻辑在 job-event-timeline），
// 这里只锁文案拼接：组合与边界（没有另一段时保持原文案）。
import { describe, expect, it } from "vitest";

import type { OperatorJobEvent } from "../operator/job-event-timeline";
import { cancelDetailText } from "./operator.jobs.$jobId";

const T_CANCEL = new Date("2027-01-09T10:00:00Z");

type CancelEvent = Extract<OperatorJobEvent, { kind: "cancel" }>;

/** 只变金额段（cancelRefundState 的产出），不变事件形态：by 固定
 * requester，worker 形态单独构造（Call-out 用例）。 */
function cancelEvent(
  overrides: Partial<
    Pick<
      CancelEvent,
      | "refundState"
      | "refundedCents"
      | "failedCents"
      | "processingCents"
      | "refundCents"
      | "callOutCents"
    >
  > = {},
): CancelEvent {
  return {
    at: T_CANCEL,
    kind: "cancel",
    by: "requester",
    refundState: "refunded",
    refundedCents: 0,
    failedCents: 0,
    processingCents: 0,
    refundCents: 0,
    callOutCents: 0,
    fullRefund: false,
    ...overrides,
  };
}

describe("cancelDetailText：退款组合显示全部金额（#3422）", () => {
  it("已退 + 处理中：两段都显示，不再只写「退款处理中」（中英）", () => {
    const event = cancelEvent({
      refundState: "processing",
      refundedCents: 5_000,
      processingCents: 4_000,
      refundCents: 9_000,
    });
    expect(cancelDetailText("zh-CN", event)).toBe(
      "已退 NZ$50.00 · 处理中 NZ$40.00",
    );
    expect(cancelDetailText("en", event)).toBe(
      "NZ$50.00 refunded · NZ$40.00 processing",
    );
  });

  it("退款失败 + 处理中：两段都显示，不再只写「退款失败」（中英）", () => {
    const event = cancelEvent({
      refundState: "failed",
      failedCents: 3_000,
      processingCents: 4_000,
      refundCents: 7_000,
    });
    expect(cancelDetailText("zh-CN", event)).toBe(
      "退款失败 NZ$30.00 · 处理中 NZ$40.00",
    );
    expect(cancelDetailText("en", event)).toBe(
      "Refund failed NZ$30.00 · NZ$40.00 processing",
    );
  });

  it("已退 + 退款失败 + 处理中三种并存：三段都列（中英）", () => {
    const event = cancelEvent({
      refundState: "partialFailed",
      refundedCents: 5_000,
      failedCents: 3_000,
      processingCents: 4_000,
      refundCents: 12_000,
    });
    expect(cancelDetailText("zh-CN", event)).toBe(
      "已退 NZ$50.00 · 退款失败 NZ$30.00 · 处理中 NZ$40.00",
    );
    expect(cancelDetailText("en", event)).toBe(
      "NZ$50.00 refunded · NZ$30.00 refund failed · NZ$40.00 processing",
    );
  });

  it("边界：处理中且没有已退时仍是「退款处理中 {amount}」一段", () => {
    const event = cancelEvent({
      refundState: "processing",
      processingCents: 9_000,
      refundCents: 9_000,
    });
    expect(cancelDetailText("zh-CN", event)).toBe("退款处理中 NZ$90.00");
    expect(cancelDetailText("en", event)).toBe("Refund processing NZ$90.00");
  });

  it("边界：退款失败且没有处理中时仍是「退款失败 {amount}」一段", () => {
    const event = cancelEvent({
      refundState: "failed",
      failedCents: 9_000,
      refundCents: 9_000,
    });
    expect(cancelDetailText("zh-CN", event)).toBe("退款失败 NZ$90.00");
    expect(cancelDetailText("en", event)).toBe("Refund failed NZ$90.00");
  });

  it("Call-out 段照常接在组合后面（已退 + 处理中 + Call-out）", () => {
    const event: CancelEvent = {
      at: T_CANCEL,
      kind: "cancel",
      by: "worker",
      workerId: "worker-1",
      refundState: "processing",
      refundedCents: 5_000,
      failedCents: 0,
      processingCents: 4_000,
      refundCents: 9_000,
      callOutCents: 3_000,
      fullRefund: false,
    };
    expect(cancelDetailText("zh-CN", event)).toBe(
      "工人退出 · 已退 NZ$50.00 · 处理中 NZ$40.00 · Call-out NZ$30.00",
    );
  });
});
