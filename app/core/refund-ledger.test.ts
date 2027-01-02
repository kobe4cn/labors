import { describe, expect, it } from "vitest";
import type {
  GatewayRefundEventRecord,
  GatewayRefundPartRecord,
  GatewayRefundRecord,
} from "./ports";
import {
  refundedByIntent,
  settledTopUpRefund,
  succeededExternalByIntent,
} from "./refund-ledger";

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

describe("succeededExternalByIntent（#3717 差额可被吸收的网关外额度）", () => {
  const T1 = new Date("2026-12-10T08:00:00.000Z");
  // 这个函数收完整的 GatewayRefundEventRecord（口径同 job-ledger 的
  // externalRefundsByIntent）；recordedAt / updatedAt 不参与判断
  const record = (overrides: Partial<Event>): GatewayRefundEventRecord => ({
    recordedAt: T1,
    updatedAt: T1,
    ...event(overrides),
  });

  it("external、succeeded、退款号不在落库记录里的事件按 PI 累加", () => {
    const result = succeededExternalByIntent(
      [
        record({ refundId: "re_ext_1", paymentIntentId: "pi_1", amount: 300 }),
        record({ refundId: "re_ext_2", paymentIntentId: "pi_1", amount: 200 }),
        record({ refundId: "re_ext_3", paymentIntentId: "pi_2", amount: 70 }),
      ],
      refs,
    );
    expect(result).toEqual(
      new Map([
        ["pi_1", 500],
        ["pi_2", 70],
      ]),
    );
  });

  it.each(["pending", "requires_action", "failed", "canceled"] as const)(
    "external、%s 的事件不计（只有 succeeded 才算吸收额度）",
    (status) => {
      const result = succeededExternalByIntent(
        [record({ refundId: "re_ext", amount: 300, status })],
        refs,
      );
      expect(result.get("pi_1")).toBeUndefined();
    },
  );

  it("platform 的事件不计（含 succeeded：钱已在落库记录里）", () => {
    const result = succeededExternalByIntent(
      [
        record({ refundId: "re_new", origin: "platform", amount: 400 }),
        record({ refundId: "re_platform", origin: "platform", amount: 1000 }),
      ],
      refs,
    );
    expect(result.size).toBe(0);
  });

  it("external、succeeded 但退款号已是落库 reference（财务登记过）的不计", () => {
    const result = succeededExternalByIntent(
      [record({ refundId: "re_registered", paymentIntentId: "pi_2", amount: 500 })],
      refs,
    );
    expect(result.get("pi_2")).toBeUndefined();
  });

  it("没有符合条件的事件时返回空 Map", () => {
    expect(succeededExternalByIntent([], refs)).toEqual(new Map());
  });
});

// Top-up 的「已确认已退」合计（#3947，#3941 拆 3/3）：退款 webhook 给补付
// 标 refunded 前的口径——只算网关已确认（succeeded，或状态为空）的落库
// 退款与拆分，加网关外 succeeded 的退款；同一 PI 上还有在途的就不标。
describe("settledTopUpRefund（#3947 Top-up 已确认的已退合计）", () => {
  const T1 = new Date("2026-12-10T08:00:00.000Z");
  /** 落库退款（gateway_refunds）与拆分（gateway_refund_parts）共有的四个字段。 */
  type GatewayRecord = Pick<
    GatewayRefundRecord,
    "paymentIntentId" | "amount" | "reference" | "gatewayStatus"
  >;

  /** 第一轮发出的那笔（re_a，退 2_000）；gatewayStatus 默认是 undefined。 */
  function refund(overrides: Partial<GatewayRecord> = {}): GatewayRecord {
    return {
      paymentIntentId: "pi_1",
      amount: 2_000,
      reference: "re_a",
      gatewayStatus: undefined,
      ...overrides,
    };
  }

  /** 第二轮同步补足的那笔拆分（re_b，退 130）。 */
  function part(overrides: Partial<GatewayRecord> = {}): GatewayRecord {
    return refund({ amount: 130, reference: "re_b", ...overrides });
  }

  /** 完整形状的网关外退款事件（口径同 listExternalGatewayRefundEvents 的返回）。 */
  function external(
    overrides: Partial<GatewayRefundEventRecord> = {},
  ): GatewayRefundEventRecord {
    return {
      recordedAt: T1,
      updatedAt: T1,
      ...event({ refundId: "re_ext", amount: 130 }),
      ...overrides,
    };
  }

  it("没有落库记录、没有事件：合计 0，没有在途的退款", () => {
    expect(settledTopUpRefund("pi_1", [], [], [])).toEqual({
      hasUnsettled: false,
      settled: 0,
    });
  });

  it.each([
    { gatewayStatus: undefined, why: "网关状态为空（事件还没到，#3946 起照旧算已到账）" },
    { gatewayStatus: "succeeded" as const, why: "succeeded" },
  ])("落库退款$why：计入合计，不算在途", ({ gatewayStatus }) => {
    expect(
      settledTopUpRefund("pi_1", [refund({ gatewayStatus })], [], []),
    ).toEqual({ hasUnsettled: false, settled: 2_000 });
  });

  it.each([
    { gatewayStatus: undefined, why: "网关状态为空" },
    { gatewayStatus: "succeeded" as const, why: "succeeded" },
  ])("拆分$why：计入合计，不算在途", ({ gatewayStatus }) => {
    expect(settledTopUpRefund("pi_1", [], [part({ gatewayStatus })], [])).toEqual(
      { hasUnsettled: false, settled: 130 },
    );
  });

  it.each(["pending", "requires_action"] as const)(
    "落库退款是 %s（在途）：金额不计，hasUnsettled",
    (status) => {
      expect(settledTopUpRefund("pi_1", [refund({ gatewayStatus: status })], [], [])).toEqual({
        hasUnsettled: true,
        settled: 0,
      });
    },
  );

  it.each(["pending", "requires_action"] as const)(
    "拆分是 %s（在途）：金额不计，hasUnsettled",
    (status) => {
      expect(settledTopUpRefund("pi_1", [], [part({ gatewayStatus: status })], [])).toEqual({
        hasUnsettled: true,
        settled: 0,
      });
    },
  );

  it.each(["failed", "canceled"] as const)(
    "落库退款是 %s：金额不计，也不算在途",
    (status) => {
      expect(settledTopUpRefund("pi_1", [refund({ gatewayStatus: status })], [], [])).toEqual({
        hasUnsettled: false,
        settled: 0,
      });
    },
  );

  it("第一轮那笔还在途、第二轮同步补足（re_a pending 2_000 + re_b 130）：名义上凑满 2_130 也不算退满", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "pending" })],
        [part({ gatewayStatus: "succeeded" })],
        [],
      ),
    ).toEqual({ hasUnsettled: true, settled: 130 });
    // re_a 确认之后才够
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "succeeded" })],
        [part({ gatewayStatus: "succeeded" })],
        [],
      ),
    ).toEqual({ hasUnsettled: false, settled: 2_130 });
  });

  it("落库退款、拆分与网关外 succeeded 的退款按这笔 PI 累加", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "succeeded" })],
        [part()],
        [external({ amount: 500 }), external({ refundId: "re_ext_2", amount: 70 })],
      ),
    ).toEqual({ hasUnsettled: false, settled: 2_700 });
  });

  it.each(["pending", "requires_action"] as const)(
    "没登记的网关外退款是 %s（在途）：金额不计，hasUnsettled",
    (status) => {
      expect(
        settledTopUpRefund(
          "pi_1",
          [refund({ gatewayStatus: "succeeded" })],
          [],
          [external({ status })],
        ),
      ).toEqual({ hasUnsettled: true, settled: 2_000 });
    },
  );

  it.each(["failed", "canceled"] as const)(
    "网关外退款是 %s：金额不计，也不算在途",
    (status) => {
      expect(
        settledTopUpRefund("pi_1", [refund({ gatewayStatus: "succeeded" })], [], [
          external({ status }),
        ]),
      ).toEqual({ hasUnsettled: false, settled: 2_000 });
    },
  );

  it.each(["落库退款", "拆分"] as const)(
    "网关外 succeeded 的退款号已是%s的 reference（财务登记过）：同一笔钱只算一次",
    (table) => {
      const registered = {
        paymentIntentId: "pi_1",
        amount: 2_000,
        reference: "re_ext",
        gatewayStatus: "succeeded",
      } as const;
      const [refunds, parts] =
        table === "落库退款" ? [[registered], []] : [[], [registered]];
      expect(
        settledTopUpRefund(
          "pi_1",
          refunds,
          parts,
          [external({ refundId: "re_ext", amount: 2_000 })],
        ),
      ).toEqual({ hasUnsettled: false, settled: 2_000 });
    },
  );

  it("别的 PI 上的落库记录与事件不计：那边有在途的也不影响这笔 PI", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "succeeded" }), refund({ paymentIntentId: "pi_2", gatewayStatus: "pending" })],
        [part({ paymentIntentId: "pi_2", amount: 9_999, gatewayStatus: "succeeded" })],
        [external({ amount: 500 }), external({ paymentIntentId: "pi_2", refundId: "re_ext_2", amount: 9_999 })],
      ),
    ).toEqual({ hasUnsettled: false, settled: 2_500 });
  });

  it("不是网关外（platform）的事件不看：钱已经在落库记录里", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "succeeded" })],
        [],
        [external({ origin: "platform", refundId: "re_platform_only", status: "pending" })],
      ),
    ).toEqual({ hasUnsettled: false, settled: 2_000 });
  });
});
