import { describe, expect, it } from "vitest";
import type {
  GatewayRefundEventRecord,
  GatewayRefundPartRecord,
  GatewayRefundRecord,
} from "./ports";
import type { SettledTopUpRefund } from "./refund-ledger";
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
// 标 refunded 前的口径——只算网关已确认的落库退款（succeeded，或状态为
// 空）与拆分（succeeded），加网关外 succeeded 的退款。两种「在途」分开
// 返回（#3981 打回）：pending / requires_action 是 hasPending；拆分状态
// 为空（＝还没有任何事件，#3981）是 hasPartWithoutEvent、金额单独给。
// 标记两种都拦；撤回只认 hasPending，没有事件的拆分按已到账计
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

  /** 两个标志都为否、两个金额都是 0，再叠上给定的字段（toEqual 比整份结果）。 */
  const outcome = (
    fields: Partial<SettledTopUpRefund> = {},
  ): SettledTopUpRefund => ({
    hasPending: false,
    hasPartWithoutEvent: false,
    settled: 0,
    partWithoutEventAmount: 0,
    ...fields,
  });

  it("没有落库记录、没有事件：合计 0，没有在途的退款", () => {
    expect(settledTopUpRefund("pi_1", [], [], [])).toEqual(outcome());
  });

  it.each([
    { gatewayStatus: undefined, why: "网关状态为空（事件还没到，照旧算已到账；#3981 起只有拆分的状态为空算在途）" },
    { gatewayStatus: "succeeded" as const, why: "succeeded" },
  ])("落库退款$why：计入合计，两种在途都不算", ({ gatewayStatus }) => {
    expect(
      settledTopUpRefund("pi_1", [refund({ gatewayStatus })], [], []),
    ).toEqual(outcome({ settled: 2_000 }));
  });

  it("拆分 succeeded：计入合计，两种在途都不算", () => {
    expect(
      settledTopUpRefund("pi_1", [], [part({ gatewayStatus: "succeeded" })], []),
    ).toEqual(outcome({ settled: 130 }));
  });

  // #3981：派发先写 part、后写 pending 事件，两步之间（或事件写入失败
  // 后）拆分的网关状态为空——分不清是同步成功、事件还没到，还是网关回
  // 了 pending。状态为空就是这笔 reference 还没有任何事件，单独报出来
  it("拆分网关状态为空（part 已写、还没有任何事件）：金额不计入 settled，hasPartWithoutEvent、金额单独返回；不算 hasPending（#3981）", () => {
    expect(settledTopUpRefund("pi_1", [], [part()], [])).toEqual(
      outcome({ hasPartWithoutEvent: true, partWithoutEventAmount: 130 }),
    );
  });

  it("同一 PI 上另一笔已够实收，但有一笔拆分状态为空：标记被 hasPartWithoutEvent 拦住；这笔的事件到 succeeded 才算退满（#3981）", () => {
    // 之前轮次的 re_a：part 落了、pending 事件没写上；本轮 re_b 同步成功
    // 并已由事件确认，两笔合计 2_130 够实收
    const a = part({ amount: 2_000, reference: "re_a" });
    const b = part({ amount: 130, reference: "re_b", gatewayStatus: "succeeded" });
    expect(settledTopUpRefund("pi_1", [], [a, b], [])).toEqual(
      outcome({ hasPartWithoutEvent: true, settled: 130, partWithoutEventAmount: 2_000 }),
    );
    // re_a 的事件到了、确认成功：两笔都算，不再有在途的
    expect(
      settledTopUpRefund("pi_1", [], [{ ...a, gatewayStatus: "succeeded" }, b], []),
    ).toEqual(outcome({ settled: 2_130 }));
  });

  // #3981 打回里的形状：旧那笔（re_a）作废后读不出来，重派的 re_e 同步
  // 成功、事件还没落库。撤回只认 hasPending、把没有事件的拆分按已到账
  // 计——报成在途的话，旧那笔 failed 事件重投时会把补付错撤回、多退
  it("作废重派后的形状（旧那笔读不出来，重派的 re_e 退满 2_130、还没有事件，旧那笔的 failed 事件重投）：hasPending 为 false、金额单独给——撤回那一侧算已到账，标记那一侧仍被拦住（#3981 打回）", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [],
        [part({ amount: 2_130, reference: "re_e" })],
        [external({ refundId: "re_a", amount: 2_130, status: "failed" })],
      ),
    ).toEqual(
      outcome({ hasPartWithoutEvent: true, partWithoutEventAmount: 2_130 }),
    );
  });

  it("没有事件的拆分和已确认的拆分各退一部分（re_a 2_000 succeeded + re_b 130 没有事件）：settled 2_000、partWithoutEventAmount 130，撤回那一侧两项相加够实收 2_130", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [],
        [
          part({ amount: 2_000, reference: "re_a", gatewayStatus: "succeeded" }),
          part({ amount: 130, reference: "re_b" }),
        ],
        [],
      ),
    ).toEqual(outcome({ hasPartWithoutEvent: true, settled: 2_000, partWithoutEventAmount: 130 }));
  });

  it.each(["pending", "requires_action"] as const)(
    "落库退款是 %s（在途）：金额不计，hasPending",
    (status) => {
      expect(settledTopUpRefund("pi_1", [refund({ gatewayStatus: status })], [], [])).toEqual(
        outcome({ hasPending: true }),
      );
    },
  );

  it.each(["pending", "requires_action"] as const)(
    "拆分是 %s（在途）：金额不计，hasPending，不算 hasPartWithoutEvent",
    (status) => {
      expect(settledTopUpRefund("pi_1", [], [part({ gatewayStatus: status })], [])).toEqual(
        outcome({ hasPending: true }),
      );
    },
  );

  it("同一 PI 上既有 pending 的拆分（re_a 2_000）、又有还没有事件的拆分（re_b 130）：两种在途分开返回，金额都不计", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [],
        [part({ amount: 2_000, reference: "re_a", gatewayStatus: "pending" }), part()],
        [],
      ),
    ).toEqual(
      outcome({ hasPending: true, hasPartWithoutEvent: true, partWithoutEventAmount: 130 }),
    );
  });

  it.each(["failed", "canceled"] as const)(
    "落库退款是 %s：金额不计，两种在途都不算",
    (status) => {
      expect(settledTopUpRefund("pi_1", [refund({ gatewayStatus: status })], [], [])).toEqual(
        outcome(),
      );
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
    ).toEqual(outcome({ hasPending: true, settled: 130 }));
    // re_a 确认之后才够
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "succeeded" })],
        [part({ gatewayStatus: "succeeded" })],
        [],
      ),
    ).toEqual(outcome({ settled: 2_130 }));
  });

  it("落库退款、拆分与网关外 succeeded 的退款按这笔 PI 累加", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "succeeded" })],
        [part({ gatewayStatus: "succeeded" })],
        [external({ amount: 500 }), external({ refundId: "re_ext_2", amount: 70 })],
      ),
    ).toEqual(outcome({ settled: 2_700 }));
  });

  it.each(["pending", "requires_action"] as const)(
    "没登记的网关外退款是 %s（在途）：金额不计，hasPending",
    (status) => {
      expect(
        settledTopUpRefund(
          "pi_1",
          [refund({ gatewayStatus: "succeeded" })],
          [],
          [external({ status })],
        ),
      ).toEqual(outcome({ hasPending: true, settled: 2_000 }));
    },
  );

  it.each(["failed", "canceled"] as const)(
    "网关外退款是 %s：金额不计，两种在途都不算",
    (status) => {
      expect(
        settledTopUpRefund("pi_1", [refund({ gatewayStatus: "succeeded" })], [], [
          external({ status }),
        ]),
      ).toEqual(outcome({ settled: 2_000 }));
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
      ).toEqual(outcome({ settled: 2_000 }));
    },
  );

  // 退款号已登记的网关外事件和落库记录是同一笔钱：记录自己说 succeeded
  // 时，同退款号的 pending 事件不再算在途（防重；干净的数据里这种形状
  // 出现不了——记录的状态就是它 JOIN 出来的同一事件）
  it("记录 succeeded、同退款号的网关外事件 pending：只按记录算，同一笔钱不再算在途", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "succeeded" })],
        [],
        [external({ refundId: "re_a", status: "pending" })],
      ),
    ).toEqual(outcome({ settled: 2_000 }));
  });

  it("别的 PI 上的落库记录与事件不计：那边有在途的、没有事件的拆分也不影响这笔 PI", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "succeeded" }), refund({ paymentIntentId: "pi_2", gatewayStatus: "pending" })],
        [
          part({ paymentIntentId: "pi_2", amount: 9_999, gatewayStatus: "succeeded" }),
          part({ paymentIntentId: "pi_2", reference: "re_p2_noevent" }),
        ],
        [external({ amount: 500 }), external({ paymentIntentId: "pi_2", refundId: "re_ext_2", amount: 9_999 })],
      ),
    ).toEqual(outcome({ settled: 2_500 }));
  });

  it("不是网关外（platform）的事件不看：钱已经在落库记录里", () => {
    expect(
      settledTopUpRefund(
        "pi_1",
        [refund({ gatewayStatus: "succeeded" })],
        [],
        [external({ origin: "platform", refundId: "re_platform_only", status: "pending" })],
      ),
    ).toEqual(outcome({ settled: 2_000 }));
  });
});
