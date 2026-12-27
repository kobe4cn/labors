// guaranteeRefundsOf（#3038）：详情页把本 Job 的 Guarantee 赔付分录对回
// Claim，给出金额与退款状态（refunded / offlineTransferred（#3059，线下
// 转账登记）/ processing / 存量无状态）。匹配、状态口径见
// ./guarantee-refund.ts 的头注释。写法同 refund-status.test.ts。
import { describe, expect, it } from "vitest";

import type { LedgerEntry } from "../core/ledger";
import type {
  GatewayRefundRecord,
  GatewayRefundShortfallRecord,
} from "../core/ports/ledger";
import type { WarrantyClaim } from "../core/warranty-claim";

import { GUARANTEE_PAYOUT_MEMO_PREFIX as PREFIX } from "../core/guarantee-refund";

import { guaranteeRefundsOf } from "./guarantee-refund";

describe("guaranteeRefundsOf（#3038）", () => {
  const claim = (id: string, jobId = "job-1"): WarrantyClaim =>
    ({
      id,
      assignmentId: "assignment-1",
      jobId,
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Broken", lang: "en" },
      status: "guaranteed",
      raisedAt: new Date("2027-01-01T00:00:00Z"),
      repairPhotoRefs: [],
    }) as WarrantyClaim;
  const entry = (
    overrides: Partial<LedgerEntry> & Pick<LedgerEntry, "id" | "memo">,
  ): LedgerEntry => ({
    at: new Date("2027-01-02T00:00:00Z"),
    from: "GUARANTEE",
    to: "REQUESTER:requester-1",
    amount: 10000,
    jobId: "job-1",
    ...overrides,
  });
  const refund = (
    ledgerEntryId: string,
    overrides?: Partial<Omit<GatewayRefundRecord, "ledgerEntryId">>,
  ): GatewayRefundRecord => ({
    ledgerEntryId,
    jobId: "job-1",
    paymentIntentId: "pi_1",
    amount: 10000,
    reference: "re_1",
    ...overrides,
  });
  const shortfall = (
    ledgerEntryId: string,
    overrides?: Partial<Omit<GatewayRefundShortfallRecord, "ledgerEntryId">>,
  ): GatewayRefundShortfallRecord => ({
    ledgerEntryId,
    jobId: "job-1",
    paymentIntentId: "pi_1",
    entryAmount: 10000,
    refundedAmount: 0,
    shortfall: 10000,
    ...overrides,
  });

  it("新格式 memo 精确匹配：succeeded 返回金额与 refunded", () => {
    const c = claim("claim-1");
    const view = guaranteeRefundsOf(
      [c],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      {
        refunds: [refund("e1", { gatewayStatus: "succeeded" })],
        shortfalls: [],
      },
      [],
    );
    expect(view.get("claim-1")).toEqual({ amountCents: 10000, status: "refunded" });
  });

  it("memo 只是带同前缀、claimId 不同：不对回（精确匹配，不是 startsWith claimId）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [entry({ id: "e1", memo: `${PREFIX}claim-other` })],
      { refunds: [], shortfalls: [] },
      [],
    );
    expect(view.has("claim-1")).toBe(false);
  });

  it("claim id 前缀碰撞（c1 与 c10）：各匹配各的分录", () => {
    const c1 = claim("c1");
    const c10 = claim("c10");
    const view = guaranteeRefundsOf(
      [c1, c10],
      [
        entry({ id: "e1", amount: 100, memo: `${PREFIX}c1` }),
        entry({ id: "e2", amount: 1000, memo: `${PREFIX}c10` }),
      ],
      {
        refunds: [
          refund("e1", { gatewayStatus: "succeeded" }),
          refund("e2", { gatewayStatus: "succeeded" }),
        ],
        shortfalls: [],
      },
      [],
    );
    expect(view.get("c1")).toEqual({ amountCents: 100, status: "refunded" });
    expect(view.get("c10")).toEqual({ amountCents: 1000, status: "refunded" });
  });

  it("存量「 by operator 」格式：返回金额，status 是 null（不显示退款状态）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [
        entry({
          id: "e1",
          amount: 7000,
          memo: `${PREFIX}claim-1 by operator operator-1`,
        }),
      ],
      { refunds: [], shortfalls: [] },
      [],
    );
    expect(view.get("claim-1")).toEqual({ amountCents: 7000, status: null });
  });

  it("存量分录有登记：status 仍是 null（登记只对可派发分录生效，#3059）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [
        entry({
          id: "e1",
          amount: 7000,
          memo: `${PREFIX}claim-1 by operator operator-1`,
        }),
      ],
      { refunds: [], shortfalls: [] },
      [{ ledgerEntryId: "e1" }],
    );
    expect(view.get("claim-1")).toEqual({ amountCents: 7000, status: null });
  });

  it("RECOVERY → GUARANTEE 的 Recovery 分录不算赔付：不匹配", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [
        entry({
          id: "e1",
          from: "RECOVERY:worker-1",
          to: "GUARANTEE",
          memo: `Recovery for ${PREFIX}claim-1`,
        }),
      ],
      { refunds: [], shortfalls: [] },
      [],
    );
    expect(view.has("claim-1")).toBe(false);
  });

  it("别的 Job 的分录不对回本 Job 的 Claim（access.ledger 是全表）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [entry({ id: "e1", jobId: "job-2", memo: `${PREFIX}claim-1` })],
      { refunds: [], shortfalls: [] },
      [],
    );
    expect(view.has("claim-1")).toBe(false);
  });

  it("不挂 Job 的分录（jobId 缺省）不对回", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [{ ...entry({ id: "e1", memo: `${PREFIX}claim-1` }), jobId: undefined }],
      { refunds: [], shortfalls: [] },
      [],
    );
    expect(view.has("claim-1")).toBe(false);
  });

  it("网关退款还是 pending：processing（#2946）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      {
        refunds: [refund("e1", { gatewayStatus: "pending" })],
        shortfalls: [],
      },
      [],
    );
    expect(view.get("claim-1")?.status).toBe("processing");
  });

  it("网关退款 failed：processing（#2975 方案 A）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      {
        refunds: [refund("e1", { gatewayStatus: "failed" })],
        shortfalls: [],
      },
      [],
    );
    expect(view.get("claim-1")?.status).toBe("processing");
  });

  it("网关退款 canceled：processing（#2975 方案 A）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      {
        refunds: [refund("e1", { gatewayStatus: "canceled" })],
        shortfalls: [],
      },
      [],
    );
    expect(view.get("claim-1")?.status).toBe("processing");
  });

  it("网关退款 failed 且已登记线下转账：offlineTransferred（#3059，登记优先于失败记录推出的处理中）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      {
        // 登记后 listGatewayRefundOutcomes 仍会返回原 failed 记录：
        // offlineTransferred 要盖过它。
        refunds: [refund("e1", { gatewayStatus: "failed" })],
        shortfalls: [],
      },
      [{ ledgerEntryId: "e1" }],
    );
    expect(view.get("claim-1")).toEqual({
      amountCents: 10000,
      status: "offlineTransferred",
    });
  });

  it("同一张 Claim 有两条赔付分录：金额求和，有一条没退成就按处理中", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [
        entry({ id: "e1", memo: `${PREFIX}claim-1`, amount: 10000 }),
        entry({ id: "e2", memo: `${PREFIX}claim-1`, amount: 2500 }),
      ],
      {
        refunds: [
          refund("e1", { gatewayStatus: "succeeded" }),
          refund("e2", { amount: 2500, gatewayStatus: "failed" }),
        ],
        shortfalls: [],
      },
      [],
    );
    expect(view.get("claim-1")).toEqual({ amountCents: 12500, status: "processing" });
  });

  it("同一张 Claim 两条分录，一条已登记、一条仍处理中：processing 优先（#3059）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [
        entry({ id: "e1", memo: `${PREFIX}claim-1`, amount: 10000 }),
        entry({ id: "e2", memo: `${PREFIX}claim-1`, amount: 2500 }),
      ],
      {
        refunds: [
          refund("e1", { gatewayStatus: "succeeded" }),
          refund("e2", { amount: 2500, gatewayStatus: "failed" }),
        ],
        shortfalls: [],
      },
      // 只有第一条登记了线下转账：第二条还在处理，整张 Claim 按处理中。
      [{ ledgerEntryId: "e1" }],
    );
    expect(view.get("claim-1")).toEqual({ amountCents: 12500, status: "processing" });
  });

  it("同一张 Claim 两条分录，一条已登记、一条已原路退回：offlineTransferred 优先于 refunded（#3059）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [
        entry({ id: "e1", memo: `${PREFIX}claim-1`, amount: 10000 }),
        entry({ id: "e2", memo: `${PREFIX}claim-1`, amount: 2500 }),
      ],
      {
        refunds: [
          refund("e1", { gatewayStatus: "failed" }),
          refund("e2", { amount: 2500, gatewayStatus: "succeeded" }),
        ],
        shortfalls: [],
      },
      [{ ledgerEntryId: "e1" }],
    );
    expect(view.get("claim-1")).toEqual({ amountCents: 12500, status: "offlineTransferred" });
  });

  it("还没有网关记录（派发器还没跑）：processing", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      { refunds: [], shortfalls: [] },
      [],
    );
    expect(view.get("claim-1")?.status).toBe("processing");
  });

  it("差额记录（shortfall）：processing（两态文案里按处理中显示）", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      {
        refunds: [],
        shortfalls: [shortfall("e1")],
      },
      [],
    );
    expect(view.get("claim-1")?.status).toBe("processing");
  });

  it("作废后重新派发 succeeded：读侧只有新记录（作废的读侧已过滤），返回 refunded", () => {
    const view = guaranteeRefundsOf(
      [claim("claim-1")],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      {
        refunds: [
          refund("e1", {
            reference: "re_redispatched",
            gatewayStatus: "succeeded",
          }),
        ],
        shortfalls: [],
      },
      [],
    );
    expect(view.get("claim-1")?.status).toBe("refunded");
  });

  it("status 不是 guaranteed 的 Claim 也对回（组件只对 guaranteed 行显示）", () => {
    const c = { ...claim("claim-1"), status: "closed" } as WarrantyClaim;
    const view = guaranteeRefundsOf(
      [c],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      { refunds: [], shortfalls: [] },
      [],
    );
    expect(view.get("claim-1")).toEqual({ amountCents: 10000, status: "processing" });
  });

  it("没有 Claim：返回空 Map，不读 outcomes", () => {
    const view = guaranteeRefundsOf(
      [],
      [entry({ id: "e1", memo: `${PREFIX}claim-1` })],
      { refunds: [], shortfalls: [] },
      [],
    );
    expect(view.size).toBe(0);
  });
});
