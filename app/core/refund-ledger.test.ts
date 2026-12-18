import { describe, expect, it } from "vitest";
import type { GatewayRefundEventRecord } from "./ports";
import { refundedByIntent } from "./refund-ledger";

type Event = Pick<
  GatewayRefundEventRecord,
  "refundId" | "paymentIntentId" | "amount" | "origin" | "status"
>;

function event(overrides: Partial<Event>): Event {
  return {
    refundId: "re_x",
    paymentIntentId: "pi_1",
    amount: 300,
    origin: "external",
    status: "succeeded",
    ...overrides,
  };
}

const recorded = [
  { paymentIntentId: "pi_1", amount: 1000, reference: "re_platform" },
  { paymentIntentId: "pi_1", amount: 200, reference: "re_part" },
  { paymentIntentId: "pi_2", amount: 500, reference: "re_registered" },
];
const refs = new Set(recorded.map((record) => record.reference));
const isRecorded = (refundId: string) => refs.has(refundId);

describe("refundedByIntent（#2129 已退金额口径）", () => {
  it("没有事件时是落库记录按 PI 的合计", () => {
    expect(refundedByIntent(recorded, [], isRecorded)).toEqual(
      new Map([
        ["pi_1", 1200],
        ["pi_2", 500],
      ]),
    );
  });

  it.each(["succeeded", "pending"] as const)(
    "external、%s、没落库的事件加上",
    (status) => {
      const result = refundedByIntent(
        recorded,
        [event({ refundId: "re_ext", status }), event({ refundId: "re_new", paymentIntentId: "pi_3", amount: 70, status })],
        isRecorded,
      );
      expect(result.get("pi_1")).toBe(1500);
      expect(result.get("pi_3")).toBe(70);
    },
  );

  it.each(["failed", "canceled"] as const)(
    "external、%s、没落库的事件不计",
    (status) => {
      const result = refundedByIntent(
        recorded,
        [event({ refundId: "re_ext", status })],
        isRecorded,
      );
      expect(result.get("pi_1")).toBe(1200);
    },
  );

  it("external 但退款号已登记在落库记录里（#2093）的不重复计", () => {
    const result = refundedByIntent(
      recorded,
      [event({ refundId: "re_registered", paymentIntentId: "pi_2", amount: 500 })],
      isRecorded,
    );
    expect(result.get("pi_2")).toBe(500);
  });

  it("platform、状态正常的事件一律不计（落库与否都不计）", () => {
    const result = refundedByIntent(
      recorded,
      [
        event({ refundId: "re_platform", origin: "platform", amount: 1000 }),
        event({ refundId: "re_early", origin: "platform", amount: 400 }),
      ],
      isRecorded,
    );
    expect(result.get("pi_1")).toBe(1200);
  });

  it.each([
    ["failed", "platform", "re_platform", 200],
    ["canceled", "platform", "re_part", 1000],
    ["failed", "external", "re_platform", 200],
  ] as const)(
    "%s、%s、退款号在落库记录里的事件减去",
    (status, origin, refundId, expected) => {
      const amount = refundId === "re_part" ? 200 : 1000;
      const result = refundedByIntent(
        recorded,
        [event({ refundId, origin, status, amount })],
        isRecorded,
      );
      expect(result.get("pi_1")).toBe(expected);
    },
  );

  it("失败但没落库的 platform 事件不减", () => {
    const result = refundedByIntent(
      recorded,
      [event({ refundId: "re_early", origin: "platform", status: "failed", amount: 400 })],
      isRecorded,
    );
    expect(result.get("pi_1")).toBe(1200);
  });

  it("调整后小于 0 的按 0", () => {
    const result = refundedByIntent(
      recorded,
      [event({ refundId: "re_registered", paymentIntentId: "pi_2", amount: 900, status: "failed" })],
      isRecorded,
    );
    expect(result.get("pi_2")).toBe(0);
  });

  it("下限 0 只在全部调整完之后取：先被失败扣成负数、再加网关外退款，结果仍是 0（#2151 代理验收补充）", () => {
    const records = [
      { paymentIntentId: "pi_3", amount: 500, reference: "re_p3" },
    ];
    const recordedP3 = (refundId: string) => refundId === "re_p3";
    const events = [
      event({
        refundId: "re_p3",
        paymentIntentId: "pi_3",
        amount: 800,
        origin: "platform",
        status: "failed",
      }),
      event({ refundId: "re_ext3", paymentIntentId: "pi_3", amount: 200 }),
    ];
    // 500 − 800 + 200 = −100 → 0；每步都截断会得到 200
    expect(refundedByIntent(records, events, recordedP3)).toEqual(
      new Map([["pi_3", 0]]),
    );
  });

  it("判断落库用调用方给的 isRecordedReference，不自己从 recorded 收集", () => {
    const result = refundedByIntent(
      [],
      [event({ refundId: "re_elsewhere", status: "failed", amount: 100 }), event({ refundId: "re_other", amount: 50 })],
      (refundId) => refundId === "re_elsewhere" || refundId === "re_other",
    );
    expect(result.get("pi_1")).toBe(0);
  });
});
