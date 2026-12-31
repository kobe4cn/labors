// jobLedgerRows 的纯函数测试：一张走完 收款 → Variation → 验收 → Payout
// 已转账 的 Job、一张 Check-in 后取消（Refund + Call-out）的 Job、网关退款
// 四种状态（已退 / 待派发 / 差额 / 网关外登记）、Payout 三种状态与「待打款」、
// Dispute 四种裁决分录、未知 memo 归「其他」、时间正序与按 Job 过滤、合计
// 等于分录加总。行不下发账户原文（loader 数据里不能出现
// REQUESTER:/PAYABLE: 后面的 id），账户只留种类。
import { describe, expect, it } from "vitest";

import {
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "../core/abandonment-variation-refund";
import type { LedgerEntry } from "../core/ledger";
import type {
  GatewayRefundEventRecord,
  GatewayRefundPartRecord,
  GuaranteeOfflineTransfer,
} from "../core/ports/ledger";
import type { WorkerPayoutLine } from "../core/ports/payout";
import {
  refundLineDisplay,
  settledPartsCentsByEntry,
} from "../requester/refund-status";
import {
  externalRefundsByIntent,
  jobLedgerRowIsTopUp,
  jobLedgerRows,
  ledgerAccountKind,
  jobLedgerTypeKey,
  type JobLedgerOutcomes,
} from "./job-ledger";

const JOB = "job-1";

function entry(overrides: Partial<LedgerEntry> & { id: string }): LedgerEntry {
  return {
    at: new Date("2027-01-01T00:00:00Z"),
    from: `REQUESTER:r-1`,
    to: `SECURED:${JOB}`,
    amount: 1000,
    jobId: JOB,
    memo: "Secured Amount",
    ...overrides,
  };
}

function payoutLine(
  overrides: Partial<WorkerPayoutLine> & {
    id: string;
    payableEntryIds: string[];
  },
): WorkerPayoutLine {
  return {
    payoutId: "payout-1",
    payoutSeq: 3,
    payoutAt: new Date("2027-01-05T00:00:00Z"),
    lineNo: 1,
    workerId: "w-1",
    amount: 15000,
    recovered: 0,
    status: "paid",
    accountNumberMasked: "##-####-1234567-890",
    ...overrides,
  };
}

const NO_OUTCOMES: JobLedgerOutcomes = {
  refunds: [],
  shortfalls: [],
  parts: [],
  offlineTransfers: [],
};

/** 零费率 Job 首次付款后的账本（FEE-009：Service Fee 为 0 不写分录）。 */
function zeroFeeEntries(): LedgerEntry[] {
  return [entry({ id: "e-secure", amount: 12000 })];
}

/** 全链路 Job 的账本：收款 + 两费、Variation + 两费、验收付 Worker。
 *  同刻的分录按写入先后传入（排序稳定，同刻保持传入顺序）。 */
function fullFlowEntries(): LedgerEntry[] {
  return [
    entry({ id: "e-secure", amount: 12000 }),
    entry({
      id: "e-fee",
      memo: "Service Fee",
      to: "FEE",
      amount: 2400,
    }),
    entry({
      id: "e-variation",
      at: new Date("2027-01-02T00:00:00Z"),
      memo: "Variation",
      amount: 3000,
    }),
    entry({
      id: "e-variation-fee",
      at: new Date("2027-01-02T00:00:00Z"),
      memo: "Variation Service Fee",
      to: "FEE",
      amount: 600,
    }),
    entry({
      id: "e-acceptance",
      at: new Date("2027-01-03T00:00:00Z"),
      from: `SECURED:${JOB}`,
      to: "PAYABLE:w-1",
      amount: 15000,
      memo: "Acceptance",
    }),
  ];
}

describe("jobLedgerRows：全链路（收款 → Variation → 验收 → Payout 已转账）", () => {
  it("按时间正序返回全部五条分录，类型与账户种类齐全", () => {
    const { rows } = jobLedgerRows(
      JOB,
      fullFlowEntries(),
      NO_OUTCOMES,
      [payoutLine({ id: "line-1", payableEntryIds: ["e-acceptance"] })],
      new Set(),
    );

    expect(rows.map((row) => row.id)).toEqual([
      "e-secure",
      "e-fee",
      "e-variation",
      "e-variation-fee",
      "e-acceptance",
    ]);
    expect(rows.map((row) => row.typeKey)).toEqual([
      "securedAmount",
      "serviceFee",
      "variation",
      "variationServiceFee",
      "acceptance",
    ]);
    // 账户只有种类，不带 id。
    expect(rows[4]).toMatchObject({
      fromKind: "secured",
      toKind: "payable",
      rawMemo: null,
    });
  });

  it("零费率 Job 的资金流水只有收款一行：没有 Service fee 行，Totals 服务费为 0、收款等于托管金额（FEE-009）", () => {
    const { rows, totals } = jobLedgerRows(
      JOB,
      zeroFeeEntries(),
      NO_OUTCOMES,
      [],
      new Set(),
    );

    expect(rows.map((row) => row.typeKey)).toEqual(["securedAmount"]);
    expect(totals).toEqual({
      collectedCents: 12_000,
      refundedCents: 0,
      refundFailedCents: 0,
      refundShortfallCents: 0,
      refundedOutsidePlatformCents: 0,
      refundProcessingCents: 0,
      refundDispatchedCents: 0,
      paidToWorkerCents: 0,
      serviceFeeCents: 0,
      paymentFeeCents: 0,
    });
  });

  it("验收分录带上 Payout 批次序号与状态（已转账）", () => {
    const { rows } = jobLedgerRows(
      JOB,
      fullFlowEntries(),
      NO_OUTCOMES,
      [payoutLine({ id: "line-1", payableEntryIds: ["e-acceptance"] })],
      new Set(),
    );

    expect(rows[4]!.payout).toEqual({
      state: "inBatch",
      payoutSeq: 3,
      lineStatus: "paid",
    });
  });

  it("合计：收款、付 Worker、平台服务费与分录加总一致", () => {
    const { totals } = jobLedgerRows(
      JOB,
      fullFlowEntries(),
      NO_OUTCOMES,
      [],
      new Set(),
    );

    // 收款 = 发单方实付三项之和：Secured Amount 12000 + Service Fee 2400
    // + Variation 3000 + Variation Service Fee 600 = 18000（两笔
    // PaymentIntent 之和）。
    expect(totals.collectedCents).toBe(18000);
    expect(totals.paidToWorkerCents).toBe(15000);
    // 平台服务费 = 2400 + 600（收款里已含，分项合计照旧单列）。
    expect(totals.serviceFeeCents).toBe(3000);
    expect(totals.refundedCents).toBe(0);
  });
});

describe("jobLedgerRows：Check-in 后取消（Refund + Call-out）", () => {
  function cancelledEntries(): LedgerEntry[] {
    return [
      entry({ id: "c-secure", amount: 14400 }),
      entry({ id: "c-fee", memo: "Service Fee", to: "FEE", amount: 2400 }),
      entry({
        id: "c-callout",
        at: new Date("2027-01-02T00:00:00Z"),
        from: `SECURED:${JOB}`,
        to: "PAYABLE:w-2",
        amount: 3000,
        memo: "Call-out Fee",
      }),
      entry({
        id: "c-refund",
        at: new Date("2027-01-02T00:00:00Z"),
        from: `SECURED:${JOB}`,
        to: "REQUESTER:r-1",
        amount: 11400,
        memo: "Refund",
      }),
    ];
  }

  it("退款行没有网关记录时是待派发，Call-out 行在待转账批次里", () => {
    const { rows } = jobLedgerRows(
      JOB,
      cancelledEntries(),
      NO_OUTCOMES,
      [
        payoutLine({
          id: "line-2",
          payoutSeq: 7,
          workerId: "w-2",
          status: "pending",
          payableEntryIds: ["c-callout"],
        }),
      ],
      new Set(),
    );

    expect(rows[3]!.refund).toEqual({
      state: "awaitingDispatch",
      refundedCents: 0,
      processingCents: 11400,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
    expect(rows[2]!.payout).toEqual({
      state: "inBatch",
      payoutSeq: 7,
      lineStatus: "pending",
    });
  });

  it("合计：退款、付 Worker、平台服务费各自等于分录加总", () => {
    const { totals } = jobLedgerRows(
      JOB,
      cancelledEntries(),
      NO_OUTCOMES,
      [],
      new Set(),
    );

    // 收款 = Secured Amount 14400 + Service Fee 2400（发单方实付）。
    expect(totals.collectedCents).toBe(16800);
    // 退款没有网关记录：一分未退，全额进待派发（#3427 起不再计入已退）。
    expect(totals.refundedCents).toBe(0);
    expect(totals.refundProcessingCents).toBe(11400);
    expect(totals.refundShortfallCents).toBe(0);
    expect(totals.refundFailedCents).toBe(0);
    expect(totals.paidToWorkerCents).toBe(3000);
    // 服务费净额：进账 2400，本组没有服务费退款。
    expect(totals.serviceFeeCents).toBe(2400);
  });

  it("FEE 出资的退款（Refund Service Fee）同样算退款合计、带网关状态", () => {
    const entries = [
      ...cancelledEntries(),
      entry({
        id: "c-fee-refund",
        at: new Date("2027-01-02T01:00:00Z"),
        from: "FEE",
        to: "REQUESTER:r-1",
        amount: 2400,
        memo: "Refund Service Fee",
      }),
    ];

    const { rows, totals } = jobLedgerRows(
      JOB,
      entries,
      NO_OUTCOMES,
      [],
      new Set(),
    );

    const feeRefund = rows.find((row) => row.id === "c-fee-refund")!;
    expect(feeRefund.refund).toMatchObject({
      state: "awaitingDispatch",
      processingCents: 2400,
    });
    // 退款行（#3427）：类型键 refund、refundOf 按来源账户是 serviceFee。
    expect(feeRefund.typeKey).toBe("refund");
    expect(feeRefund.refundOf).toBe("serviceFee");
    // 退款一分未退：全额进待派发（#3427 起不计入已退）。
    expect(totals.refundedCents).toBe(0);
    expect(totals.refundProcessingCents).toBe(11400 + 2400);
    // 服务费净额（#3427）：进账 2400 − 退回 2400 = 0。
    expect(totals.serviceFeeCents).toBe(0);
  });

  it("新格式 Guarantee 赔付分录算退款合计、带网关状态（#3037）", () => {
    const entries = [
      ...cancelledEntries(),
      entry({
        id: "c-guarantee-refund",
        at: new Date("2027-01-03T01:00:00Z"),
        from: "GUARANTEE",
        to: "REQUESTER:r-1",
        amount: 2000,
        memo: "Guarantee payout for warranty claim 0c9b6c2e-1c1d-4f4a-9f6e-2b7c8d9e0f1a",
      }),
    ];

    const { rows, totals } = jobLedgerRows(
      JOB,
      entries,
      NO_OUTCOMES,
      [],
      new Set(),
    );

    // 派发器已纳入：与其它退款分录同口径，显示待派发
    const guaranteeRefund = rows.find(
      (row) => row.id === "c-guarantee-refund",
    )!;
    expect(guaranteeRefund.refund).toMatchObject({
      state: "awaitingDispatch",
      processingCents: 2000,
    });
    // Guarantee 赔付不属于三种退款项（#3427）：refundOf 为 null，类型键
    // 维持 warrantyGuarantee、不加 Refund 备注。
    expect(guaranteeRefund.refundOf).toBeNull();
    expect(guaranteeRefund.typeKey).toBe("warrantyGuarantee");
    // 退款一分未退：全额进待派发（#3427 起不计入已退）。
    expect(totals.refundedCents).toBe(0);
    expect(totals.refundProcessingCents).toBe(11400 + 2000);
  });

  it("带 by operator 的旧格式 Guarantee 赔付分录不派发：不算退款合计、不带网关状态（#3037 存量截止）", () => {
    const entries = [
      ...cancelledEntries(),
      entry({
        id: "c-guarantee-legacy",
        at: new Date("2027-01-03T01:00:00Z"),
        from: "GUARANTEE",
        to: "REQUESTER:r-1",
        amount: 2000,
        memo: "Guarantee payout for warranty claim claim-1 by operator op-1",
      }),
    ];

    const { rows, totals } = jobLedgerRows(
      JOB,
      entries,
      NO_OUTCOMES,
      [],
      new Set(),
    );

    // 存量截止：永远不会派发，显示「待派发」会误导，不算已退会虚报
    const legacy = rows.find((row) => row.id === "c-guarantee-legacy")!;
    expect(legacy.refund).toBeNull();
    expect(totals.refundedCents).toBe(0);
    expect(totals.refundProcessingCents).toBe(11400);
  });
});

describe("jobLedgerRows：支付手续费（PAYMENT_FEE，#2995）", () => {
  // 120 元 Job 在初始费率（Service Fee 5%、支付手续费 2.7% + $0.30，
  // 基数是价格 + Service Fee）下的账本：收款 12000、Service Fee 600、
  // Payment Fee 370；加价 2000 另收 Variation Service Fee 100、
  // Variation Payment Fee 87（(2000 + 100) × 2.7% + 30，四舍五入）。
  function paidEntries(): LedgerEntry[] {
    return [
      entry({ id: "p-secure", amount: 12000 }),
      entry({ id: "p-fee", memo: "Service Fee", to: "FEE", amount: 600 }),
      entry({
        id: "p-payfee",
        memo: "Payment Fee",
        to: "PAYMENT_FEE",
        amount: 370,
      }),
      entry({
        id: "p-topup",
        at: new Date("2027-01-02T00:00:00Z"),
        memo: "Variation",
        amount: 2000,
      }),
      entry({
        id: "p-topup-fee",
        at: new Date("2027-01-02T00:00:00Z"),
        memo: "Variation Service Fee",
        to: "FEE",
        amount: 100,
      }),
      entry({
        id: "p-topup-payfee",
        at: new Date("2027-01-02T00:00:00Z"),
        memo: "Variation Payment Fee",
        to: "PAYMENT_FEE",
        amount: 87,
      }),
    ];
  }

  it("首付 Payment Fee 仍是 paymentFee 类型，Variation Payment Fee 是 variationPaymentFee（#3523），都不按 memo 原文显示", () => {
    const { rows } = jobLedgerRows(
      JOB,
      paidEntries(),
      NO_OUTCOMES,
      [],
      new Set(),
    );

    const payfeeRows = rows.filter((row) => row.toKind === "paymentFee");
    expect(payfeeRows.map((row) => row.id)).toEqual([
      "p-payfee",
      "p-topup-payfee",
    ]);
    // 首付行维持原类型；Variation 行有自己的类型键（#3523）。
    expect(payfeeRows[0]!.typeKey).toBe("paymentFee");
    expect(payfeeRows[1]!.typeKey).toBe("variationPaymentFee");
    for (const row of payfeeRows) {
      expect(row.rawMemo).toBeNull();
      expect(row.fromKind).toBe("requester");
    }
  });

  it("合计：支付手续费单独合计，收款合计 = 价格 + 服务费 + 手续费 三项之和", () => {
    const { totals } = jobLedgerRows(
      JOB,
      paidEntries(),
      NO_OUTCOMES,
      [],
      new Set(),
    );

    // 支付手续费 = Payment Fee 370 + Variation Payment Fee 87。
    expect(totals.paymentFeeCents).toBe(457);
    // 收款 = 发单方实付：12000 + 2000（价格）+ 600 + 100（服务费）
    // + 370 + 87（手续费）= 15157。
    expect(totals.collectedCents).toBe(15157);
    expect(totals.serviceFeeCents).toBe(700);
    expect(totals.refundedCents).toBe(0);
    expect(totals.paidToWorkerCents).toBe(0);
  });

  it("价格 Top-up 单（memo 同首次付款）：收款合计等于两笔 PaymentIntent 之和", () => {
    const entries: LedgerEntry[] = [
      entry({ id: "t-secure", amount: 12000 }),
      entry({ id: "t-fee", memo: "Service Fee", to: "FEE", amount: 600 }),
      entry({
        id: "t-payfee",
        memo: "Payment Fee",
        to: "PAYMENT_FEE",
        amount: 370,
      }),
      entry({
        id: "t-topup-secure",
        at: new Date("2027-01-02T00:00:00Z"),
        memo: "Secured Amount",
        amount: 2000,
      }),
      entry({
        id: "t-topup-fee",
        at: new Date("2027-01-02T00:00:00Z"),
        memo: "Service Fee",
        to: "FEE",
        amount: 100,
      }),
      entry({
        id: "t-topup-payfee",
        at: new Date("2027-01-02T00:00:00Z"),
        memo: "Payment Fee",
        to: "PAYMENT_FEE",
        amount: 87,
      }),
    ];

    const { totals } = jobLedgerRows(JOB, entries, NO_OUTCOMES, [], new Set());

    // 首笔 PaymentIntent 12970（12000 + 600 + 370）、补付 2187
    // （2000 + 100 + 87），收款合计 15157 与之和相等。
    expect(totals.collectedCents).toBe(12970 + 2187);
    expect(totals.serviceFeeCents).toBe(700);
    expect(totals.paymentFeeCents).toBe(457);
  });

  it("非发单方出的进账（EXTERNAL → SECURED）不算收款合计", () => {
    const entries: LedgerEntry[] = [
      entry({ id: "x-secure", amount: 12000 }),
      entry({
        id: "x-external",
        from: "EXTERNAL",
        to: `SECURED:${JOB}`,
        amount: 5000,
        memo: "Adjustment",
      }),
    ];

    const { totals } = jobLedgerRows(JOB, entries, NO_OUTCOMES, [], new Set());

    // 收款口径限定 REQUESTER 出（发单方实付）：外部补进托管的钱不算。
    expect(totals.collectedCents).toBe(12000);
  });

  it("Grab 前取消：Refund Payment Fee 归入统一的 refund 类型、refundOf 是 paymentFee（#3427），带网关状态、待派发单列", () => {
    const entries = [
      ...paidEntries(),
      entry({
        id: "p-refund-payfee",
        at: new Date("2027-01-03T00:00:00Z"),
        from: "PAYMENT_FEE",
        to: "REQUESTER:r-1",
        amount: 457,
        memo: "Refund Payment Fee",
      }),
    ];

    const { rows, totals } = jobLedgerRows(
      JOB,
      entries,
      NO_OUTCOMES,
      [],
      new Set(),
    );

    const refundRow = rows.find((row) => row.id === "p-refund-payfee")!;
    expect(refundRow.typeKey).toBe("refund");
    expect(refundRow.refundOf).toBe("paymentFee");
    expect(refundRow.rawMemo).toBeNull();
    // 资金方向 PAYMENT_FEE → REQUESTER，读作「支付手续费的退款」。
    expect(refundRow.fromKind).toBe("paymentFee");
    expect(refundRow.toKind).toBe("requester");
    // 与其他退款行同口径：没有网关记录 → 待派发。
    expect(refundRow.refund).toEqual({
      state: "awaitingDispatch",
      refundedCents: 0,
      processingCents: 457,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
    // 退款一分未退：全额进待派发、不进已退（#3427）；支付手续费净额
    // = 进账 457 − 退回 457 = 0，收款合计不变。
    expect(totals.refundedCents).toBe(0);
    expect(totals.refundProcessingCents).toBe(457);
    expect(totals.paymentFeeCents).toBe(0);
    expect(totals.collectedCents).toBe(15157);
  });

  it("开始前放弃：Refund Variation Payment Fee (Abandonment) 归独立类型键 variationPaymentFeeRefund（#3660），退款状态格照常、合计净额与改前相同", () => {
    const entries = [
      ...paidEntries(),
      entry({
        id: "p-refund-var-payfee",
        at: new Date("2027-01-04T00:00:00Z"),
        from: "PAYMENT_FEE",
        to: "REQUESTER:r-1",
        amount: 101,
        memo: ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
      }),
    ];

    const { rows, totals } = jobLedgerRows(
      JOB,
      entries,
      NO_OUTCOMES,
      [],
      new Set(),
    );

    const refundRow = rows.find((row) => row.id === "p-refund-var-payfee")!;
    expect(refundRow.typeKey).toBe("variationPaymentFeeRefund");
    // 类型键不再是 refund，refundOf 备注不下发（类型格直接显示新文案）。
    expect(refundRow.refundOf).toBeNull();
    expect(refundRow.rawMemo).toBeNull();
    // 资金方向 PAYMENT_FEE → REQUESTER，读作「支付手续费的退款」。
    expect(refundRow.fromKind).toBe("paymentFee");
    expect(refundRow.toKind).toBe("requester");
    // 退款状态格与统一 Refund 行同口径：没有网关记录 → 待派发。
    expect(refundRow.refund).toEqual({
      state: "awaitingDispatch",
      refundedCents: 0,
      processingCents: 101,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
    // 合计按来源账户算、不看类型键：退款一分未退，全额进待派发
    // （paidEntries 基线已退为 0）；支付手续费净额 = 457 − 101 = 356
    //（#3427 按分录金额扣，不看网关进度）。
    expect(totals.refundedCents).toBe(0);
    expect(totals.refundProcessingCents).toBe(101);
    expect(totals.paymentFeeCents).toBe(356);
  });

  it("开始前放弃三条退款 memo 各得新类型键，含这三行的合计（退款合计、服务费 / 手续费净额）与归 refund 时相同（#3660）", () => {
    const entries = [
      ...paidEntries(),
      entry({
        id: "p-refund-var",
        at: new Date("2027-01-04T00:00:00Z"),
        from: `SECURED:${JOB}`,
        to: "REQUESTER:r-1",
        amount: 2000,
        memo: ABANDONMENT_VARIATION_MEMO,
      }),
      entry({
        id: "p-refund-var-fee",
        at: new Date("2027-01-04T00:00:01Z"),
        from: "FEE",
        to: "REQUESTER:r-1",
        amount: 100,
        memo: ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
      }),
      entry({
        id: "p-refund-var-payfee",
        at: new Date("2027-01-04T00:00:02Z"),
        from: "PAYMENT_FEE",
        to: "REQUESTER:r-1",
        amount: 87,
        memo: ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
      }),
    ];

    const { rows, totals } = jobLedgerRows(
      JOB,
      entries,
      NO_OUTCOMES,
      [],
      new Set(),
    );

    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("p-refund-var")?.typeKey).toBe("variationRefund");
    expect(byId.get("p-refund-var-fee")?.typeKey).toBe(
      "variationServiceFeeRefund",
    );
    expect(byId.get("p-refund-var-payfee")?.typeKey).toBe(
      "variationPaymentFeeRefund",
    );
    // 三行都没有 refundOf 备注（类型格只显示新文案）。
    expect(byId.get("p-refund-var")?.refundOf).toBeNull();
    expect(byId.get("p-refund-var-fee")?.refundOf).toBeNull();
    expect(byId.get("p-refund-var-payfee")?.refundOf).toBeNull();
    // 与旧口径（归 refund）相同的合计：全部待派发，退款合计 0、待派发
    // 2187；服务费净额 700 − 100 = 600、手续费净额 457 − 87 = 370
    //（#3427 扣减看来源账户，不看类型键）。
    expect(totals.refundedCents).toBe(0);
    expect(totals.refundProcessingCents).toBe(2000 + 100 + 87);
    expect(totals.refundFailedCents).toBe(0);
    expect(totals.refundShortfallCents).toBe(0);
    expect(totals.serviceFeeCents).toBe(600);
    expect(totals.paymentFeeCents).toBe(370);
    expect(totals.collectedCents).toBe(12000 + 600 + 370 + 2000 + 100 + 87);
    expect(totals.paidToWorkerCents).toBe(0);
  });
});

describe("jobLedgerRows / jobLedgerRowIsTopUp：价格补付行判定（#3499）", () => {
  // 价格 Top-up 到账生效（confirmTopUp）写下与首付 memo 完全相同的
  // 三笔收款分录，at = 生效时刻 appliedAt（与 Top-up 的 updatedAt 同一次
  // clock.now()，ports/job.ts 保证毫秒相等）。集合照 loader 的过滤口径
  //（kind = price_change 且 applied）给出。
  const appliedAt = new Date("2027-01-02T00:00:00Z");
  const TOP_UP_AT_MS = new Set([appliedAt.getTime()]);

  function firstPaymentEntries(): LedgerEntry[] {
    return [
      entry({ id: "f-secure", amount: 12000 }),
      entry({ id: "f-fee", memo: "Service Fee", to: "FEE", amount: 600 }),
      entry({
        id: "f-payfee",
        memo: "Payment Fee",
        to: "PAYMENT_FEE",
        amount: 370,
      }),
    ];
  }

  function topUpEntries(): LedgerEntry[] {
    return [
      entry({ id: "u-secure", at: appliedAt, amount: 2000 }),
      entry({
        id: "u-fee",
        at: appliedAt,
        memo: "Service Fee",
        to: "FEE",
        amount: 100,
      }),
      entry({
        id: "u-payfee",
        at: appliedAt,
        memo: "Payment Fee",
        to: "PAYMENT_FEE",
        amount: 87,
      }),
    ];
  }

  it("价格 Top-up 单：首付三行 topUp=false，补付三行 topUp=true", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [...firstPaymentEntries(), ...topUpEntries()],
      NO_OUTCOMES,
      [],
      new Set(),
      TOP_UP_AT_MS,
    );

    expect(rows.map((row) => row.id)).toEqual([
      "f-secure",
      "f-fee",
      "f-payfee",
      "u-secure",
      "u-fee",
      "u-payfee",
    ]);
    expect(rows.map((row) => row.topUp)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
  });

  it("两次价格 Top-up：各自三行都标补付，首付不标；合计与不传集合时完全相同", () => {
    const secondAt = new Date("2027-01-03T00:00:00Z");
    const second = topUpEntries().map((e) => ({
      ...e,
      id: `${e.id}-2`,
      at: secondAt,
    }));
    const all = [...firstPaymentEntries(), ...topUpEntries(), ...second];
    const labelled = jobLedgerRows(
      JOB,
      all,
      NO_OUTCOMES,
      [],
      new Set(),
      new Set([appliedAt.getTime(), secondAt.getTime()]),
    );
    const plain = jobLedgerRows(JOB, all, NO_OUTCOMES, [], new Set());

    expect(labelled.rows.map((row) => row.topUp)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(labelled.totals).toEqual(plain.totals);
    expect(labelled.rows.map((row) => ({ ...row, topUp: false }))).toEqual(
      plain.rows,
    );
  });

  it("时刻集合不含分录 at（时间戳不匹配）：补付分录也是 false", () => {
    const { rows } = jobLedgerRows(
      JOB,
      topUpEntries(),
      NO_OUTCOMES,
      [],
      new Set(),
      new Set(),
    );

    expect(rows.map((row) => row.topUp)).toEqual([false, false, false]);
  });

  it("Top-up 非 applied 或 kind=variation（时刻被 loader 过滤掉，集合对不上）：false", () => {
    // 与上面同一批补付分录，但集合里只有别的时刻——loader 只把
    // price_change 且 applied 的 updatedAt 收进集合，pending / void /
    // refunded 与 variation Top-up 的时刻都不收，这里按集合为空验证。
    const wrongAt = new Date("2027-01-03T00:00:00Z");
    const { rows } = jobLedgerRows(
      JOB,
      topUpEntries(),
      NO_OUTCOMES,
      [],
      new Set(),
      new Set([wrongAt.getTime()]),
    );

    expect(rows.map((row) => row.topUp)).toEqual([false, false, false]);
  });

  it("非 REQUESTER 来源的分录（EXTERNAL → SECURED）即使 at 在集合里也是 false", () => {
    const external = entry({
      id: "x-secure",
      at: appliedAt,
      from: "EXTERNAL",
      to: `SECURED:${JOB}`,
      amount: 5000,
      memo: "Adjustment",
    });
    const { rows } = jobLedgerRows(
      JOB,
      [external],
      NO_OUTCOMES,
      [],
      new Set(),
      TOP_UP_AT_MS,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]!.topUp).toBe(false);
  });

  it("非首付三件类型（Variation 分录、生产不写的 Top-up 前缀 memo）即使 at 在集合里也是 false", () => {
    const rows = [
      entry({
        id: "v-amount",
        at: appliedAt,
        memo: "Variation",
        amount: 3000,
      }),
      entry({
        id: "v-topup-memo",
        at: appliedAt,
        memo: "Top-up for price change",
        amount: 3000,
      }),
    ];
    const { rows: mapped } = jobLedgerRows(
      JOB,
      rows,
      NO_OUTCOMES,
      [],
      new Set(),
      TOP_UP_AT_MS,
    );

    expect(mapped.map((row) => row.topUp)).toEqual([false, false]);
  });

  it("jobLedgerRowIsTopUp 直测：三个条件缺一不可", () => {
    const secured = topUpEntries()[0]!;
    expect(jobLedgerRowIsTopUp(secured, "securedAmount", TOP_UP_AT_MS)).toBe(
      true,
    );
    expect(jobLedgerRowIsTopUp(secured, "securedAmount", new Set())).toBe(
      false,
    );
    expect(jobLedgerRowIsTopUp(secured, "other", TOP_UP_AT_MS)).toBe(false);
    expect(
      jobLedgerRowIsTopUp(
        { ...secured, from: "EXTERNAL" },
        "securedAmount",
        TOP_UP_AT_MS,
      ),
    ).toBe(false);
  });
});

describe("jobLedgerRows：网关退款状态", () => {
  const REFUND_ENTRY = entry({
    id: "r-entry",
    from: `SECURED:${JOB}`,
    to: "REQUESTER:r-1",
    amount: 12000,
    memo: "Refund Secured Amount",
  });

  it("有网关退款记录且全额：已退", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_1",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "refunded",
      refundedCents: 12000,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  // REF-050：已派发到网关、等网关确认（pending）的退款不再是待派发，
  // 单独成「已派发」态。
  it("原路径网关退款 pending：已派发等待 Stripe，不再是待派发（REF-050）", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_d1",
            gatewayStatus: "pending",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "dispatched",
      refundedCents: 0,
      processingCents: 12000,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 12000,
    });
  });

  it("原路径网关退款 requires_action：同样算已派发等待 Stripe", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_d2",
            gatewayStatus: "requires_action",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toMatchObject({
      state: "dispatched",
      dispatchedCents: 12000,
    });
  });

  it("原路径网关退款 pending 不满额：仍有未派发余额，是待派发、已派发金额单列", () => {
    const { rows, totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 5000,
            reference: "re_d3",
            gatewayStatus: "pending",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "awaitingDispatch",
      refundedCents: 0,
      processingCents: 12000,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 5000,
    });
    // 合计拆分（拍板口径）：待派发合计只计未派发余额，已派发的进
    // 「已派发等待 Stripe」合计。
    expect(totals.refundProcessingCents).toBe(7000);
    expect(totals.refundDispatchedCents).toBe(5000);
  });

  it("拆分路径 pending 分笔加未派发余额：仍是待派发，已派发金额单列", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 5000,
        reference: "re_d4",
        createdAt: new Date("2027-01-02T00:00:00Z"),
        gatewayStatus: "pending",
      },
    ];
    const { rows, totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "awaitingDispatch",
      refundedCents: 0,
      processingCents: 12000,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 5000,
    });
    expect(totals.refundProcessingCents).toBe(7000);
    expect(totals.refundDispatchedCents).toBe(5000);
  });

  it("部分退款、剩余待派发：已退金额与待派发金额分开", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 5000,
            reference: "re_2",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "awaitingDispatch",
      refundedCents: 5000,
      processingCents: 7000,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  it("有差额记录：差额是终态，已退部分按差额记录口径", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 8000,
            reference: "re_3",
          },
        ],
        shortfalls: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            entryAmount: 12000,
            refundedAmount: 8000,
            shortfall: 4000,
          },
        ],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "shortfall",
      refundedCents: 8000,
      processingCents: 0,
      notAutoRefundedCents: 4000,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  // 金额沿用 Requester 退款状态口径（refundLineDisplay）：差额 = 分录 −
  // 已退，不读 shortfall 字段；两者不一致时以共用函数为准。
  it("差额记录的 shortfall 字段与 entry − refundedAmount 不一致：金额与 refundLineDisplay 一致", () => {
    const refund = {
      ledgerEntryId: "r-entry",
      jobId: JOB,
      paymentIntentId: "pi_1",
      amount: 8000,
      reference: "re_6",
    };
    const shortfall = {
      ledgerEntryId: "r-entry",
      jobId: JOB,
      paymentIntentId: "pi_1",
      entryAmount: 12000,
      refundedAmount: 7000,
      shortfall: 1000,
    };
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [refund],
        shortfalls: [shortfall],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "shortfall",
      ...refundLineDisplay(12000, refund, shortfall, undefined),
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
    expect(rows[0]!.refund).toMatchObject({
      refundedCents: 7000,
      notAutoRefundedCents: 5000,
    });
  });

  it("拆分路径只有 parts：按合计算已退，满额即已退", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 7000,
        reference: "re_4",
        createdAt: new Date("2027-01-02T00:00:00Z"),
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_2",
        amount: 5000,
        reference: "re_5",
        createdAt: new Date("2027-01-02T01:00:00Z"),
      },
    ];
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "refunded",
      refundedCents: 12000,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  // 运营侧口径（#2999）：failed / canceled 的网关退款（未作废）单独成
  // 「退款失败」态，不沿用发单方的「处理中」，金额不计入已退 / 待派发。
  it("原路径网关退款 failed：退款失败，金额不计入已退 / 待派发", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_f1",
            gatewayStatus: "failed",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "failed",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 12000,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  it("原路径网关退款 canceled：同样退款失败", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_f2",
            gatewayStatus: "canceled",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "failed",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 12000,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  it("Refund Payment Fee 的网关退款 failed：同样退款失败", () => {
    const payFeeRefund = entry({
      id: "pf-entry",
      from: "PAYMENT_FEE",
      to: "REQUESTER:r-1",
      amount: 440,
      memo: "Refund Payment Fee",
    });
    const { rows } = jobLedgerRows(
      JOB,
      [payFeeRefund],
      {
        refunds: [
          {
            ledgerEntryId: "pf-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 440,
            reference: "re_pf",
            gatewayStatus: "failed",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "failed",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 440,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  it("拆分路径 parts 全部 failed / canceled：退款失败，金额全部进退款失败格", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 7000,
        reference: "re_f3",
        createdAt: new Date("2027-01-02T00:00:00Z"),
        gatewayStatus: "failed",
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_2",
        amount: 5000,
        reference: "re_f4",
        createdAt: new Date("2027-01-02T01:00:00Z"),
        gatewayStatus: "canceled",
      },
    ];
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "failed",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 12000,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  it("拆分路径一成一败：已退与退款失败分开，状态是退款失败", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 7000,
        reference: "re_s1",
        createdAt: new Date("2027-01-02T00:00:00Z"),
        gatewayStatus: "succeeded",
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_2",
        amount: 5000,
        reference: "re_s2",
        createdAt: new Date("2027-01-02T01:00:00Z"),
        gatewayStatus: "failed",
      },
    ];
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "failed",
      refundedCents: 7000,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 5000,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  // #3498：pending / requires_action 的分笔还没退到账，不再计入已退
  // （旧口径只剔 failed / canceled），金额由 refundLineDisplay 落到待派发。
  it("拆分路径一成一 pending：pending 不计入已退，已全部派发是已派发态（REF-050）；四段之和等于分录金额（#3498）", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 7000,
        reference: "re_p1",
        createdAt: new Date("2027-01-02T00:00:00Z"),
        gatewayStatus: "succeeded",
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_2",
        amount: 5000,
        reference: "re_p2",
        createdAt: new Date("2027-01-02T01:00:00Z"),
        gatewayStatus: "pending",
      },
    ];
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "dispatched",
      refundedCents: 7000,
      processingCents: 5000,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 5000,
    });
    const refund = rows[0]!.refund!;
    expect(
      refund.refundedCents +
        refund.processingCents +
        refund.notAutoRefundedCents +
        refund.failedCents,
    ).toBe(REFUND_ENTRY.amount);
  });

  it("拆分路径 requires_action：同样不计入已退、已全部派发是已派发态（#3498、REF-050）", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 7000,
        reference: "re_ra1",
        createdAt: new Date("2027-01-02T00:00:00Z"),
        gatewayStatus: "succeeded",
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_2",
        amount: 5000,
        reference: "re_ra2",
        createdAt: new Date("2027-01-02T01:00:00Z"),
        gatewayStatus: "requires_action",
      },
    ];
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "dispatched",
      refundedCents: 7000,
      processingCents: 5000,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 5000,
    });
  });

  it("拆分路径一成一败一 pending：状态退款失败，失败金额封顶在待派发段内；四段之和等于分录金额（#3498）", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 7000,
        reference: "re_mix1",
        createdAt: new Date("2027-01-02T00:00:00Z"),
        gatewayStatus: "succeeded",
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_2",
        amount: 3000,
        reference: "re_mix2",
        createdAt: new Date("2027-01-02T01:00:00Z"),
        gatewayStatus: "failed",
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_3",
        amount: 2000,
        reference: "re_mix3",
        createdAt: new Date("2027-01-02T02:00:00Z"),
        gatewayStatus: "pending",
      },
    ];
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    // 已结 7000 → 待派发 12000 − 7000 = 5000 → 失败 3000 封顶在其中，
    // 剩余处理中 2000 全是 pending 分笔：算已派发，状态仍是退款失败、
    // 失败金额与已派发金额在状态格分开显示（REF-050）。
    expect(rows[0]!.refund).toEqual({
      state: "failed",
      refundedCents: 7000,
      processingCents: 2000,
      notAutoRefundedCents: 0,
      failedCents: 3000,
      offlineTransferCents: 0,
      dispatchedCents: 2000,
    });
    const refund = rows[0]!.refund!;
    expect(
      refund.refundedCents +
        refund.processingCents +
        refund.notAutoRefundedCents +
        refund.failedCents,
    ).toBe(REFUND_ENTRY.amount);
  });

  // 验收标准 2：同一组分笔数据，运营行的已退与发单方详情页（共用
  // refundLineDisplay + settledPartsCentsByEntry）相等。
  it("拆分路径：运营行三格金额与发单方详情页算法（refundLineDisplay + settledPartsCentsByEntry）一致（#3498）", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 7000,
        reference: "re_eq1",
        createdAt: new Date("2027-01-02T00:00:00Z"),
        gatewayStatus: "succeeded",
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_2",
        amount: 5000,
        reference: "re_eq2",
        createdAt: new Date("2027-01-02T01:00:00Z"),
        gatewayStatus: "pending",
      },
    ];
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    const requesterDisplay = refundLineDisplay(
      REFUND_ENTRY.amount,
      undefined,
      undefined,
      settledPartsCentsByEntry(parts).get(REFUND_ENTRY.id),
    );
    const refund = rows[0]!.refund!;
    expect(refund.refundedCents).toBe(requesterDisplay.refundedCents);
    expect(refund.processingCents).toBe(requesterDisplay.processingCents);
    expect(refund.notAutoRefundedCents).toBe(
      requesterDisplay.notAutoRefundedCents,
    );
  });

  it("有差额记录且网关退款 failed：差额终态优先，不另计退款失败", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 8000,
            reference: "re_sf",
            gatewayStatus: "failed",
          },
        ],
        shortfalls: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            entryAmount: 12000,
            refundedAmount: 8000,
            shortfall: 4000,
          },
        ],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "shortfall",
      refundedCents: 8000,
      processingCents: 0,
      notAutoRefundedCents: 4000,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  it("退款号在网关外事件集合里：网关外登记（覆盖已退状态）", () => {
    const { rows, totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_ext",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(["re_ext"]),
    );

    expect(rows[0]!.refund).toMatchObject({ state: "external" });
    // 网关外 succeeded 退款计入已退、不进失败合计（LEDG-005）。
    expect(totals.refundedCents).toBe(12000);
    expect(totals.refundFailedCents).toBe(0);
  });

  it("别条分录的网关外事件不串到这条上", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_platform",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(["re_other_entry"]),
    );

    expect(rows[0]!.refund).toMatchObject({ state: "refunded" });
  });

  // Totals 口径（LEDG-005）：「Refunded to requester」只含到账金额，
  // 失败 / 取消的网关退款金额单列「Refund failed」，与行内
  // 「金额不计入已退」同一份 failedCents。
  it("合计：原路径网关退款 failed 时已退不含失败金额，失败合计等于失败金额", () => {
    const { totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_f1",
            gatewayStatus: "failed",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(totals.refundedCents).toBe(0);
    expect(totals.refundFailedCents).toBe(12000);
  });

  it("合计：拆分路径一成一败时已退只含 succeeded，失败合计等于 failed", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 7000,
        reference: "re_s1",
        createdAt: new Date("2027-01-02T00:00:00Z"),
        gatewayStatus: "succeeded",
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_2",
        amount: 5000,
        reference: "re_s2",
        createdAt: new Date("2027-01-02T01:00:00Z"),
        gatewayStatus: "failed",
      },
    ];
    const { totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    expect(totals.refundedCents).toBe(7000);
    expect(totals.refundFailedCents).toBe(5000);
  });

  it("合计：作废后重新派发成功（仓储层只回 succeeded 记录）失败合计为 0、金额回到已退", () => {
    // 仓储层 listGatewayRefundOutcomes / parts 按 voided_at IS NULL 过滤：
    // 已作废的 failed 记录不会出现在 outcomes 里，重新派发的 succeeded
    // 记录照常对到分录上。这里按过滤后的形状构造。
    const { totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_r1",
            gatewayStatus: "succeeded",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    expect(totals.refundFailedCents).toBe(0);
    expect(totals.refundedCents).toBe(12000);
  });

  it("合计：网关退款 pending 时进已派发等待 Stripe 合计，不进已退 / 待派发 / 失败合计（#3427、REF-050）", () => {
    const { totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        refunds: [
          {
            ledgerEntryId: "r-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 12000,
            reference: "re_p1",
            gatewayStatus: "pending",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [],
      },
      [],
      new Set(),
    );

    // pending 还没退到账（refundLineDisplay 口径）：#3427 起不再计入
    // 已退；已派发的部分单列为「已派发等待 Stripe」，没有未派发余额时
    // 待派发合计为 0（REF-050 拍板口径）。
    expect(totals.refundedCents).toBe(0);
    expect(totals.refundDispatchedCents).toBe(12000);
    expect(totals.refundProcessingCents).toBe(0);
    expect(totals.refundFailedCents).toBe(0);
  });

  it("合计：拆分退款有 pending 分笔时已退只算 succeeded，pending 进已派发等待 Stripe 合计（#3498、REF-050）", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 7000,
        reference: "re_tp1",
        createdAt: new Date("2027-01-02T00:00:00Z"),
        gatewayStatus: "succeeded",
      },
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_2",
        amount: 5000,
        reference: "re_tp2",
        createdAt: new Date("2027-01-02T01:00:00Z"),
        gatewayStatus: "pending",
      },
    ];
    const { totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      { refunds: [], shortfalls: [], parts, offlineTransfers: [] },
      [],
      new Set(),
    );

    expect(totals.refundedCents).toBe(7000);
    expect(totals.refundDispatchedCents).toBe(5000);
    expect(totals.refundProcessingCents).toBe(0);
    expect(totals.refundShortfallCents).toBe(0);
    expect(totals.refundFailedCents).toBe(0);
    expect(
      totals.refundedCents +
        totals.refundProcessingCents +
        totals.refundDispatchedCents +
        totals.refundShortfallCents +
        totals.refundFailedCents,
    ).toBe(REFUND_ENTRY.amount);
  });
});

// NZ$120 单（#3427 验收场景）：价格 12000 + 服务费 600 + 手续费 370，
// 取消后三条退款分录（#2967）齐全，正好覆盖三种 refundOf。
function refundedJobEntries(): LedgerEntry[] {
  return [
    entry({ id: "f-secure", amount: 12000 }),
    entry({ id: "f-fee", memo: "Service Fee", to: "FEE", amount: 600 }),
    entry({
      id: "f-payfee",
      memo: "Payment Fee",
      to: "PAYMENT_FEE",
      amount: 370,
    }),
    entry({
      id: "f-r-price",
      at: new Date("2027-01-02T00:00:00Z"),
      from: `SECURED:${JOB}`,
      to: "REQUESTER:r-1",
      amount: 12000,
      memo: "Refund Secured Amount",
    }),
    entry({
      id: "f-r-fee",
      at: new Date("2027-01-02T00:00:01Z"),
      from: "FEE",
      to: "REQUESTER:r-1",
      amount: 600,
      memo: "Refund Service Fee",
    }),
    entry({
      id: "f-r-payfee",
      at: new Date("2027-01-02T00:00:02Z"),
      from: "PAYMENT_FEE",
      to: "REQUESTER:r-1",
      amount: 370,
      memo: "Refund Payment Fee",
    }),
  ];
}

describe("jobLedgerRows：Totals 与分录一致（#3427）", () => {
  it("三种退款行都是 refund 类型，refundOf 按来源账户分别是 jobPrice / serviceFee / paymentFee", () => {
    const { rows } = jobLedgerRows(
      JOB,
      refundedJobEntries(),
      NO_OUTCOMES,
      [],
      new Set(),
    );

    const price = rows.find((row) => row.id === "f-r-price")!;
    expect(price.typeKey).toBe("refund");
    expect(price.refundOf).toBe("jobPrice");
    const fee = rows.find((row) => row.id === "f-r-fee")!;
    expect(fee.typeKey).toBe("refund");
    expect(fee.refundOf).toBe("serviceFee");
    const payfee = rows.find((row) => row.id === "f-r-payfee")!;
    expect(payfee.typeKey).toBe("refund");
    expect(payfee.refundOf).toBe("paymentFee");
  });

  it("全额退款 + shortfall：Refunded 只含实际退成功，已退 + 待派发 + 差额 + 失败 = 退款分录总额", () => {
    // 价格退 11900、差额 100（终态）；服务费 / 手续费全额退成功。
    const outcomes: JobLedgerOutcomes = {
      refunds: [
        {
          ledgerEntryId: "f-r-price",
          jobId: JOB,
          paymentIntentId: "pi_1",
          amount: 11900,
          reference: "re_price",
          gatewayStatus: "succeeded",
        },
        {
          ledgerEntryId: "f-r-fee",
          jobId: JOB,
          paymentIntentId: "pi_2",
          amount: 600,
          reference: "re_fee",
          gatewayStatus: "succeeded",
        },
        {
          ledgerEntryId: "f-r-payfee",
          jobId: JOB,
          paymentIntentId: "pi_3",
          amount: 370,
          reference: "re_payfee",
          gatewayStatus: "succeeded",
        },
      ],
      shortfalls: [
        {
          ledgerEntryId: "f-r-price",
          jobId: JOB,
          paymentIntentId: "pi_1",
          entryAmount: 12000,
          refundedAmount: 11900,
          shortfall: 100,
        },
      ],
      parts: [],
      offlineTransfers: [],
    };
    const { totals } = jobLedgerRows(
      JOB,
      refundedJobEntries(),
      outcomes,
      [],
      new Set(),
    );

    expect(totals.collectedCents).toBe(12970);
    // Refunded 不含差额（#3427 验收标准 1）。
    expect(totals.refundedCents).toBe(11900 + 600 + 370);
    expect(totals.refundShortfallCents).toBe(100);
    expect(totals.refundProcessingCents).toBe(0);
    expect(totals.refundFailedCents).toBe(0);
    // 等式（Watch out）：四段之和 = 退款分录总额 12970。
    expect(
      totals.refundedCents +
        totals.refundProcessingCents +
        totals.refundShortfallCents +
        totals.refundFailedCents,
    ).toBe(12970);
  });

  it("混合状态（一差额一待派发一失败）：四段之和仍等于退款分录总额", () => {
    const outcomes: JobLedgerOutcomes = {
      refunds: [
        {
          ledgerEntryId: "f-r-price",
          jobId: JOB,
          paymentIntentId: "pi_1",
          amount: 8000,
          reference: "re_price",
          gatewayStatus: "succeeded",
        },
        {
          ledgerEntryId: "f-r-fee",
          jobId: JOB,
          paymentIntentId: "pi_2",
          amount: 600,
          reference: "re_fee",
          gatewayStatus: "pending",
        },
        {
          ledgerEntryId: "f-r-payfee",
          jobId: JOB,
          paymentIntentId: "pi_3",
          amount: 370,
          reference: "re_payfee",
          gatewayStatus: "failed",
        },
      ],
      shortfalls: [
        {
          ledgerEntryId: "f-r-price",
          jobId: JOB,
          paymentIntentId: "pi_1",
          entryAmount: 12000,
          refundedAmount: 8000,
          shortfall: 4000,
        },
      ],
      parts: [],
      offlineTransfers: [],
    };
    const { totals } = jobLedgerRows(
      JOB,
      refundedJobEntries(),
      outcomes,
      [],
      new Set(),
    );

    expect(totals.refundedCents).toBe(8000);
    expect(totals.refundShortfallCents).toBe(4000);
    // pending 的服务费退款（REF-050）：全格是已派发，进「已派发等待
    // Stripe」合计、待派发合计为 0。
    expect(totals.refundDispatchedCents).toBe(600);
    expect(totals.refundProcessingCents).toBe(0);
    expect(totals.refundFailedCents).toBe(370);
    expect(
      totals.refundedCents +
        totals.refundProcessingCents +
        totals.refundDispatchedCents +
        totals.refundShortfallCents +
        totals.refundFailedCents,
    ).toBe(12970);
    // 服务费 / 手续费净额按分录金额扣（#3427，不看网关进度）：
    // 600 − 600 = 0、370 − 370 = 0，两行都不再显示。
    expect(totals.serviceFeeCents).toBe(0);
    expect(totals.paymentFeeCents).toBe(0);
  });

  it("服务费 / 手续费全额退回后净额为 0；收款合计仍按发单方实付", () => {
    const { totals } = jobLedgerRows(
      JOB,
      refundedJobEntries(),
      NO_OUTCOMES,
      [],
      new Set(),
    );

    expect(totals.serviceFeeCents).toBe(0);
    expect(totals.paymentFeeCents).toBe(0);
    expect(totals.collectedCents).toBe(12970);
  });
});

describe("jobLedgerRows：线下转账登记（#3058）", () => {
  // Guarantee 赔付分录造法照 #3037（memo Guarantee payout for warranty
  // claim <claim id>、from GUARANTEE）：登记命令（2/6）只收这类分录。
  const GUARANTEE_ENTRY = entry({
    id: "g-entry",
    from: "GUARANTEE",
    to: "REQUESTER:r-1",
    amount: 2000,
    memo: "Guarantee payout for warranty claim 0c9b6c2e-1c1d-4f4a-9f6e-2b7c8d9e0f1a",
  });

  /** 登记记录：金额默认等于分录的 failed / canceled 合计（登记命令
   *  口径，app/core/marketplace/guarantee-offline-transfer.ts）。 */
  function transfer(
    overrides: Partial<GuaranteeOfflineTransfer> = {},
  ): GuaranteeOfflineTransfer {
    return {
      ledgerEntryId: "g-entry",
      jobId: JOB,
      amount: 2000,
      transferDate: "2027-01-06",
      bankReference: "BK-NO-1",
      note: "已线下转账",
      operatorId: "op-1",
      at: new Date("2027-01-06T01:00:00Z"),
      ...overrides,
    };
  }

  function failedRefund(amount: number, reference: string) {
    return {
      ledgerEntryId: "g-entry",
      jobId: JOB,
      paymentIntentId: "pi_g1",
      amount,
      reference,
      gatewayStatus: "failed" as const,
    };
  }

  it("原路径 failed 登记后：状态 offlineTransfer，失败金额进 offlineTransferCents、failedCents 归 0", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [GUARANTEE_ENTRY],
      {
        refunds: [failedRefund(2000, "re_g1")],
        shortfalls: [],
        parts: [],
        offlineTransfers: [transfer()],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "offlineTransfer",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 2000,
      dispatchedCents: 0,
    });
  });

  it("canceled 登记后同样 offlineTransfer", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [GUARANTEE_ENTRY],
      {
        refunds: [
          { ...failedRefund(2000, "re_g2"), gatewayStatus: "canceled" },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [transfer()],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "offlineTransfer",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 2000,
      dispatchedCents: 0,
    });
  });

  it("拆分路径一成一败登记后：已退与线下转账分开，没有失败格", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "g-entry",
        jobId: JOB,
        paymentIntentId: "pi_g1",
        amount: 1200,
        reference: "re_g_ok",
        createdAt: new Date("2027-01-04T00:00:00Z"),
        gatewayStatus: "succeeded",
      },
      {
        ledgerEntryId: "g-entry",
        jobId: JOB,
        paymentIntentId: "pi_g2",
        amount: 800,
        reference: "re_g_bad",
        createdAt: new Date("2027-01-04T01:00:00Z"),
        gatewayStatus: "failed",
      },
    ];
    const { rows } = jobLedgerRows(
      JOB,
      [GUARANTEE_ENTRY],
      {
        refunds: [],
        shortfalls: [],
        parts,
        offlineTransfers: [transfer({ amount: 800 })],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "offlineTransfer",
      refundedCents: 1200,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 800,
      dispatchedCents: 0,
    });
  });

  it("别条分录的登记不串到这条上：仍是退款失败、offlineTransferCents 为 0", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [GUARANTEE_ENTRY],
      {
        refunds: [failedRefund(2000, "re_g3")],
        shortfalls: [],
        parts: [],
        offlineTransfers: [transfer({ ledgerEntryId: "other-entry" })],
      },
      [],
      new Set(),
    );

    expect(rows[0]!.refund).toEqual({
      state: "failed",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 2000,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  // 合计（LEDG-005 + #3189）：登记那笔从失败合计移到退款合计，与行内
  // 状态同一份 failedCents，不两边算。
  it("合计：一成一败登记后 refundedCents 等于分录金额、refundFailedCents 为 0，不重复计", () => {
    const parts: GatewayRefundPartRecord[] = [
      {
        ledgerEntryId: "g-entry",
        jobId: JOB,
        paymentIntentId: "pi_g1",
        amount: 1200,
        reference: "re_g_ok2",
        createdAt: new Date("2027-01-04T00:00:00Z"),
        gatewayStatus: "succeeded",
      },
      {
        ledgerEntryId: "g-entry",
        jobId: JOB,
        paymentIntentId: "pi_g2",
        amount: 800,
        reference: "re_g_bad2",
        createdAt: new Date("2027-01-04T01:00:00Z"),
        gatewayStatus: "failed",
      },
    ];
    const { totals } = jobLedgerRows(
      JOB,
      [GUARANTEE_ENTRY],
      {
        refunds: [],
        shortfalls: [],
        parts,
        offlineTransfers: [transfer({ amount: 800 })],
      },
      [],
      new Set(),
    );

    expect(totals.refundedCents).toBe(2000);
    expect(totals.refundFailedCents).toBe(0);
  });

  it("合计：登记与未登记并存时只有未登记的进失败合计", () => {
    const registered = entry({
      id: "g-registered",
      at: new Date("2027-01-05T00:00:00Z"),
      from: "GUARANTEE",
      to: "REQUESTER:r-1",
      amount: 2000,
      memo: "Guarantee payout for warranty claim claim-a",
    });
    const unregistered = entry({
      id: "g-unregistered",
      at: new Date("2027-01-05T01:00:00Z"),
      from: "GUARANTEE",
      to: "REQUESTER:r-1",
      amount: 3000,
      memo: "Guarantee payout for warranty claim claim-b",
    });
    const { totals } = jobLedgerRows(
      JOB,
      [registered, unregistered],
      {
        refunds: [
          {
            ledgerEntryId: "g-registered",
            jobId: JOB,
            paymentIntentId: "pi_a",
            amount: 2000,
            reference: "re_a",
            gatewayStatus: "failed",
          },
          {
            ledgerEntryId: "g-unregistered",
            jobId: JOB,
            paymentIntentId: "pi_b",
            amount: 3000,
            reference: "re_b",
            gatewayStatus: "failed",
          },
        ],
        shortfalls: [],
        parts: [],
        offlineTransfers: [transfer({ ledgerEntryId: "g-registered" })],
      },
      [],
      new Set(),
    );

    expect(totals.refundedCents).toBe(2000);
    expect(totals.refundFailedCents).toBe(3000);
  });
});

describe("jobLedgerRows：Payout 状态", () => {
  const ACCEPTANCE = entry({
    id: "p-entry",
    at: new Date("2027-01-03T00:00:00Z"),
    from: `SECURED:${JOB}`,
    to: "PAYABLE:w-1",
    amount: 15000,
    memo: "Acceptance",
  });

  it("还没进任何批次：待打款", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [ACCEPTANCE],
      NO_OUTCOMES,
      [],
      new Set(),
    );

    expect(rows[0]!.payout).toEqual({ state: "awaitingBatch" });
  });

  it("批次行失败：显示失败（钱已退回待打款，但批次事实要可见）", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [ACCEPTANCE],
      NO_OUTCOMES,
      [
        payoutLine({
          id: "line-f",
          payoutSeq: 2,
          status: "failed",
          payableEntryIds: ["p-entry"],
        }),
      ],
      new Set(),
    );

    expect(rows[0]!.payout).toEqual({
      state: "inBatch",
      payoutSeq: 2,
      lineStatus: "failed",
    });
  });

  it("失败后又进了新批次：按最新批次的状态显示（pending 盖过 failed）", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [ACCEPTANCE],
      NO_OUTCOMES,
      [
        payoutLine({
          id: "line-f",
          payoutSeq: 2,
          status: "failed",
          payableEntryIds: ["p-entry"],
        }),
        payoutLine({
          id: "line-p",
          payoutSeq: 4,
          status: "pending",
          payableEntryIds: ["p-entry"],
        }),
      ],
      new Set(),
    );

    expect(rows[0]!.payout).toEqual({
      state: "inBatch",
      payoutSeq: 4,
      lineStatus: "pending",
    });
  });

  it("别的 Worker 的批次行不对到这条分录", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [ACCEPTANCE],
      NO_OUTCOMES,
      [
        payoutLine({
          id: "line-x",
          workerId: "w-other",
          payableEntryIds: ["p-entry"],
        }),
      ],
      new Set(),
    );

    expect(rows[0]!.payout).toEqual({ state: "awaitingBatch" });
  });

  it("同一 Worker 别的分录的批次行不对到这条分录（按 payableEntryIds 对回）", () => {
    const { rows } = jobLedgerRows(
      JOB,
      [ACCEPTANCE],
      NO_OUTCOMES,
      [
        payoutLine({
          id: "line-other",
          workerId: "w-1",
          status: "paid",
          payableEntryIds: ["p-other-job-entry"],
        }),
      ],
      new Set(),
    );

    expect(rows[0]!.payout).toEqual({ state: "awaitingBatch" });
  });

  it("同一 Job 两条 PAYABLE 分录分属不同批次：各显示自己的批次序号和状态", () => {
    const CALL_OUT = entry({
      id: "p-callout",
      at: new Date("2027-01-02T00:00:00Z"),
      from: `SECURED:${JOB}`,
      to: "PAYABLE:w-1",
      amount: 3000,
      memo: "Call-out Fee",
    });

    const { rows } = jobLedgerRows(
      JOB,
      [CALL_OUT, ACCEPTANCE],
      NO_OUTCOMES,
      [
        payoutLine({
          id: "line-callout",
          payoutSeq: 2,
          status: "paid",
          amount: 3000,
          payableEntryIds: ["p-callout"],
        }),
        payoutLine({
          id: "line-acceptance",
          payoutSeq: 5,
          status: "pending",
          payableEntryIds: ["p-entry"],
        }),
      ],
      new Set(),
    );

    const callOutRow = rows.find((r) => r.id === "p-callout");
    const acceptanceRow = rows.find((r) => r.id === "p-entry");
    expect(callOutRow!.payout).toEqual({
      state: "inBatch",
      payoutSeq: 2,
      lineStatus: "paid",
    });
    expect(acceptanceRow!.payout).toEqual({
      state: "inBatch",
      payoutSeq: 5,
      lineStatus: "pending",
    });
  });
});

describe("jobLedgerRows：Dispute 与未知 memo", () => {
  it("四种 Dispute 裁决分录：付 Worker 与退 Requester 各进对应合计", () => {
    const entries: LedgerEntry[] = [
      entry({
        id: "d-pay",
        from: `SECURED:${JOB}`,
        to: "PAYABLE:w-1",
        amount: 8000,
        memo: "Dispute: Pay Worker",
      }),
      entry({
        id: "d-refund",
        from: `SECURED:${JOB}`,
        to: "REQUESTER:r-1",
        amount: 4000,
        memo: "Dispute: Refund Requester",
      }),
      entry({
        id: "d-split-worker",
        from: `SECURED:${JOB}`,
        to: "PAYABLE:w-1",
        amount: 6000,
        memo: "Dispute: Split Worker Share",
      }),
      entry({
        id: "d-split-requester",
        from: `SECURED:${JOB}`,
        to: "REQUESTER:r-1",
        amount: 6000,
        memo: "Dispute: Split Requester Share",
      }),
    ];

    const { rows, totals } = jobLedgerRows(
      JOB,
      entries,
      NO_OUTCOMES,
      [],
      new Set(),
    );

    expect(rows.every((row) => row.typeKey === "dispute")).toBe(true);
    // 退 Requester 的 Dispute 行不是退款行：refundOf 为 null，类型列仍显示
    // Dispute（#3427 只统一三种 Refund 前缀的退款行）。
    for (const id of ["d-refund", "d-split-requester"]) {
      const row = rows.find((r) => r.id === id)!;
      expect(row.typeKey).toBe("dispute");
      expect(row.refundOf).toBeNull();
    }
    // 退 Requester 的 Dispute 分录也是退款分录，带网关状态（派发规则纳入）。
    expect(rows.find((row) => row.id === "d-refund")!.refund).toMatchObject({
      state: "awaitingDispatch",
    });
    expect(totals.paidToWorkerCents).toBe(14000);
    // 退 Requester 的两笔没有网关记录：一分未退，全额进待派发（#3427）。
    expect(totals.refundedCents).toBe(0);
    expect(totals.refundProcessingCents).toBe(10000);
  });

  it("未知 memo 归「其他」、原样保留 memo，不进任何合计", () => {
    const entries: LedgerEntry[] = [
      entry({
        id: "u-1",
        from: "PAYOUT_PENDING:w-1",
        to: "PAIDOUT:w-1",
        amount: 5000,
        memo: "Mystery adjustment",
      }),
      entry({
        id: "u-2",
        from: "GUARANTEE",
        to: "REQUESTER:r-1",
        amount: 1234,
        memo: "Guarantee refund",
      }),
    ];

    const { rows, totals } = jobLedgerRows(
      JOB,
      entries,
      NO_OUTCOMES,
      [],
      new Set(),
    );

    expect(rows.map((row) => row.typeKey)).toEqual(["other", "other"]);
    expect(rows[0]!.rawMemo).toBe("Mystery adjustment");
    expect(rows[1]!.rawMemo).toBe("Guarantee refund");
    // 合计按资金方向算：这两条的方向不在五个合计的口径里；GUARANTEE
    // 出资的退款不是托管资金的退款。
    expect(totals).toEqual({
      collectedCents: 0,
      refundedCents: 0,
      refundFailedCents: 0,
      refundShortfallCents: 0,
      refundedOutsidePlatformCents: 0,
      refundProcessingCents: 0,
      refundDispatchedCents: 0,
      paidToWorkerCents: 0,
      serviceFeeCents: 0,
      paymentFeeCents: 0,
    });
  });
});

describe("jobLedgerRows：质保（warranty claim）分录", () => {
  // 生产 memo 拼了 claim id / workerId / operatorId（app/core/warranty-claim.ts），
  // 归「其他」会把原文连同 id 下发（验收标准 2）：各归各的类型键、不留原文。
  it("质保维修费 / Guarantee 赔付 / Recovery 各得类型键，rawMemo 为 null", () => {
    const entries: LedgerEntry[] = [
      entry({
        id: "w-repair",
        from: "GUARANTEE",
        to: "PAYABLE:worker-9",
        amount: 8000,
        memo: "Repair fee payout for warranty claim claim-1 to worker worker-9",
      }),
      entry({
        id: "w-guarantee",
        from: "GUARANTEE",
        to: "REQUESTER:r-1",
        amount: 5000,
        // R5-19 起的新格式：不带「 by operator 」（#3037 派发票靠它区分存量）
        memo: "Guarantee payout for warranty claim claim-1",
      }),
      entry({
        id: "w-guarantee-legacy",
        from: "GUARANTEE",
        to: "REQUESTER:r-1",
        amount: 5000,
        memo: "Guarantee payout for warranty claim claim-1 by operator op-7",
      }),
      entry({
        id: "w-recovery",
        from: "RECOVERY:worker-9",
        to: "GUARANTEE",
        amount: 5000,
        memo: "Recovery for warranty claim claim-1",
      }),
      entry({
        id: "w-recovery-reassigned",
        from: "RECOVERY:worker-9",
        to: "GUARANTEE",
        amount: 8000,
        memo: "Recovery for reassigned repair on warranty claim claim-1",
      }),
    ];

    const { rows } = jobLedgerRows(JOB, entries, NO_OUTCOMES, [], new Set());

    expect(rows.map((row) => row.typeKey)).toEqual([
      "warrantyRepairFee",
      "warrantyGuarantee",
      "warrantyGuarantee",
      "warrantyRecovery",
      "warrantyRecovery",
    ]);
    expect(rows.map((row) => row.rawMemo)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain("worker-9");
    expect(serialized).not.toContain("op-7");
    expect(serialized).not.toContain("claim-1");
  });
});

describe("jobLedgerRows：过滤与排序", () => {
  it("别的 Job 的分录不出现；传入乱序时按时间正序、同一时刻保持传入顺序", () => {
    const entries: LedgerEntry[] = [
      entry({
        id: "other-job",
        jobId: "job-2",
        memo: "Service Fee",
        to: "FEE",
      }),
      entry({ id: "b-later", at: new Date("2027-01-02T00:00:00Z") }),
      entry({ id: "a-early", at: new Date("2027-01-01T00:00:00Z") }),
      entry({
        id: "c-same-time",
        at: new Date("2027-01-02T00:00:00Z"),
        memo: "Service Fee",
        to: "FEE",
      }),
    ];

    const { rows } = jobLedgerRows(JOB, entries, NO_OUTCOMES, [], new Set());

    expect(rows.map((row) => row.id)).toEqual([
      "a-early",
      "b-later",
      "c-same-time",
    ]);
  });

  it("jobId 为空的分录（Payout 批次等按 Worker 记的账）不出现", () => {
    const entries: LedgerEntry[] = [
      entry({ id: "no-job", jobId: undefined, memo: "Payout" }),
      entry({ id: "has-job" }),
    ];

    const { rows } = jobLedgerRows(JOB, entries, NO_OUTCOMES, [], new Set());

    expect(rows.map((row) => row.id)).toEqual(["has-job"]);
  });
});

describe("ledgerAccountKind / jobLedgerTypeKey：映射表", () => {
  it("账户种类只看前缀，不带 id；未知前缀归 other", () => {
    expect(ledgerAccountKind("EXTERNAL")).toBe("external");
    expect(ledgerAccountKind("FEE")).toBe("fee");
    expect(ledgerAccountKind("PAYMENT_FEE")).toBe("paymentFee");
    expect(ledgerAccountKind("GUARANTEE")).toBe("guarantee");
    expect(ledgerAccountKind("WRITEOFF")).toBe("writeoff");
    expect(ledgerAccountKind("REQUESTER:r-9")).toBe("requester");
    expect(ledgerAccountKind("SECURED:job-9")).toBe("secured");
    expect(ledgerAccountKind("PAYABLE:w-9")).toBe("payable");
    expect(ledgerAccountKind("PAIDOUT:w-9")).toBe("paidout");
    expect(ledgerAccountKind("PAYOUT_PENDING:w-9")).toBe("payoutPending");
    expect(ledgerAccountKind("RECOVERY:w-9")).toBe("recovery");
    expect(ledgerAccountKind("BONUS")).toBe("other");
    expect(ledgerAccountKind("MYSTERY:x")).toBe("other");
    expect(ledgerAccountKind("NOTANACCOUNT")).toBe("other");
  });

  it("memo 到类型键：Refund 前缀、Dispute 前缀、Top-up 前缀，未知归 other", () => {
    expect(jobLedgerTypeKey("Secured Amount")).toBe("securedAmount");
    expect(jobLedgerTypeKey("Service Fee")).toBe("serviceFee");
    expect(jobLedgerTypeKey("Variation")).toBe("variation");
    expect(jobLedgerTypeKey("Variation Service Fee")).toBe(
      "variationServiceFee",
    );
    expect(jobLedgerTypeKey("Payment Fee")).toBe("paymentFee");
    // Variation 的支付手续费（#3523）走自己的类型键，和首付区分开。
    expect(jobLedgerTypeKey("Variation Payment Fee")).toBe(
      "variationPaymentFee",
    );
    // Refund Payment Fee 也归统一的 refund（#3427），退的是哪一项由
    // refundOf（按来源账户）区分，不再走支付手续费类型。
    expect(jobLedgerTypeKey("Refund Payment Fee")).toBe("refund");
    expect(jobLedgerTypeKey("Refund")).toBe("refund");
    expect(jobLedgerTypeKey("Refund Secured Amount")).toBe("refund");
    expect(jobLedgerTypeKey("Refund Secured Amount (Abandonment)")).toBe(
      "refund",
    );
    expect(jobLedgerTypeKey("Refund Service Fee")).toBe("refund");
    expect(jobLedgerTypeKey("Call-out Fee")).toBe("callOutFee");
    expect(jobLedgerTypeKey("Acceptance")).toBe("acceptance");
    expect(jobLedgerTypeKey("Dispute: Pay Worker")).toBe("dispute");
    expect(jobLedgerTypeKey("Top-up Secured Amount")).toBe("topUp");
    // 新格式（R5-19）不带「 by operator 」仍归 warrantyGuarantee；带它的
    // 存量分录同样按前缀归（#3037 派发票只认新格式）
    expect(
      jobLedgerTypeKey("Guarantee payout for warranty claim claim-1"),
    ).toBe("warrantyGuarantee");
    expect(
      jobLedgerTypeKey(
        "Guarantee payout for warranty claim claim-1 by operator op-7",
      ),
    ).toBe("warrantyGuarantee");
    expect(jobLedgerTypeKey("Guarantee payout")).toBe("other");
    expect(jobLedgerTypeKey("Payout")).toBe("other");
    expect(jobLedgerTypeKey("")).toBe("other");
  });

  it("开始前放弃退已付 Variation 的三条退款 memo 各得独立类型键（#3660），按常量精确匹配、其余 Refund 前缀映射不变", () => {
    expect(jobLedgerTypeKey(ABANDONMENT_VARIATION_MEMO)).toBe(
      "variationRefund",
    );
    expect(jobLedgerTypeKey(ABANDONMENT_VARIATION_SERVICE_FEE_MEMO)).toBe(
      "variationServiceFeeRefund",
    );
    expect(jobLedgerTypeKey(ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO)).toBe(
      "variationPaymentFeeRefund",
    );
    // 近似 memo 仍走 Refund 前缀：少后缀、不带 (Abandonment) 的变体
    // 不吃掉新键（精确匹配，不是 startsWith）。
    expect(jobLedgerTypeKey("Refund Variation")).toBe("refund");
    expect(jobLedgerTypeKey("Refund Variation Service Fee")).toBe("refund");
    expect(jobLedgerTypeKey("Refund Variation Payment Fee")).toBe("refund");
    expect(jobLedgerTypeKey("Refund Secured Amount (Abandonment)")).toBe(
      "refund",
    );
    // 原有映射不变（#3523、#3427）。
    expect(jobLedgerTypeKey("Variation")).toBe("variation");
    expect(jobLedgerTypeKey("Variation Payment Fee")).toBe(
      "variationPaymentFee",
    );
    expect(jobLedgerTypeKey("Refund Payment Fee")).toBe("refund");
  });
});

describe("externalRefundsByIntent：网关外退回抵扣额度（LEDG-022，#3661）", () => {
  const REFUND_ENTRY = entry({
    id: "r-entry",
    from: `SECURED:${JOB}`,
    to: "REQUESTER:r-1",
    amount: 12000,
    memo: "Refund Secured Amount",
  });

  /** 网关退了 8000、差额 4000（终态），差额分录配对 pi_1。 */
  const SHORTFALL_OUTCOMES: JobLedgerOutcomes = {
    refunds: [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        amount: 8000,
        reference: "re_platform",
      },
    ],
    shortfalls: [
      {
        ledgerEntryId: "r-entry",
        jobId: JOB,
        paymentIntentId: "pi_1",
        entryAmount: 12000,
        refundedAmount: 8000,
        shortfall: 4000,
      },
    ],
    parts: [],
    offlineTransfers: [],
  };

  function externalEvent(
    overrides: Partial<GatewayRefundEventRecord> & { refundId: string },
  ): GatewayRefundEventRecord {
    return {
      paymentIntentId: "pi_1",
      amount: 4000,
      origin: "external",
      status: "succeeded",
      recordedAt: new Date("2027-01-02T00:00:00Z"),
      updatedAt: new Date("2027-01-02T00:00:00Z"),
      ...overrides,
    };
  }

  it("差额分录 PI 上的 external succeeded 事件按 PI 汇总成额度", () => {
    const byIntent = externalRefundsByIntent(
      [
        externalEvent({ refundId: "re_ext_1", amount: 2500 }),
        externalEvent({ refundId: "re_ext_2", amount: 1500 }),
      ],
      SHORTFALL_OUTCOMES,
    );
    expect(byIntent.get("pi_1")).toBe(4000);
  });

  it("status 非 succeeded、platform 来源、不在本单差额 PI 上的事件都不进额度", () => {
    const byIntent = externalRefundsByIntent(
      [
        externalEvent({ refundId: "re_pending", status: "pending" }),
        externalEvent({ refundId: "re_failed", status: "failed" }),
        externalEvent({ refundId: "re_platform", origin: "platform" }),
        externalEvent({ refundId: "re_other_pi", paymentIntentId: "pi_9" }),
      ],
      SHORTFALL_OUTCOMES,
    );
    expect(byIntent.size).toBe(0);
  });

  it("退款号已出现在 outcomes.refunds / parts 里的事件不进额度（已是网关外登记，不重复抵扣）", () => {
    const withRegistrations: JobLedgerOutcomes = {
      ...SHORTFALL_OUTCOMES,
      refunds: [
        ...SHORTFALL_OUTCOMES.refunds,
        {
          ledgerEntryId: "reg-entry",
          jobId: JOB,
          paymentIntentId: "pi_1",
          amount: 2000,
          reference: "re_registered",
        },
      ],
      parts: [
        {
          ledgerEntryId: "part-entry",
          jobId: JOB,
          paymentIntentId: "pi_1",
          amount: 2000,
          reference: "re_part_ref",
          createdAt: new Date("2027-01-02T00:00:00Z"),
        },
      ],
    };
    const byIntent = externalRefundsByIntent(
      [
        externalEvent({ refundId: "re_registered" }),
        externalEvent({ refundId: "re_part_ref" }),
        // 之外的一笔照常进额度。
        externalEvent({ refundId: "re_ext_free", amount: 1000 }),
      ],
      withRegistrations,
    );
    expect(byIntent.get("pi_1")).toBe(1000);
  });

  it("jobLedgerRows：差额全部被网关外退回事件抵扣时行带 refundedOutsideGatewayCents，合计里这笔从 Refund shortfall 移进 refundedOutsidePlatformCents（#3716）", () => {
    const externalByIntent = externalRefundsByIntent(
      [externalEvent({ refundId: "re_ext_full" })],
      SHORTFALL_OUTCOMES,
    );
    const { rows, totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      SHORTFALL_OUTCOMES,
      [],
      new Set(),
      new Set(),
      externalByIntent,
    );

    expect(rows[0]!.refund).toEqual({
      state: "shortfall",
      refundedCents: 8000,
      processingCents: 0,
      notAutoRefundedCents: 4000,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
      refundedOutsideGatewayCents: 4000,
    });
    // 合计（#3716）：抵扣部分单列「Refunded outside platform」，
    // Refund shortfall 只剩抵扣后的余额；refunded 仍只算平台实退。
    expect(totals.refundedCents).toBe(8000);
    expect(totals.refundedOutsidePlatformCents).toBe(4000);
    expect(totals.refundShortfallCents).toBe(0);
    expect(totals.refundProcessingCents).toBe(0);
    expect(totals.refundFailedCents).toBe(0);
  });

  it("jobLedgerRows：网关外退款超过差额时只抵到差额为止，网关外已退封顶、Refund shortfall 不为负（#3716）", () => {
    const externalByIntent = externalRefundsByIntent(
      [externalEvent({ refundId: "re_ext_over", amount: 6000 })],
      SHORTFALL_OUTCOMES,
    );
    const { totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      SHORTFALL_OUTCOMES,
      [],
      new Set(),
      new Set(),
      externalByIntent,
    );

    // 超出差额的 20.00 不计入任何合计项（退款分录总额 12000 不变）。
    expect(totals.refundedCents).toBe(8000);
    expect(totals.refundedOutsidePlatformCents).toBe(4000);
    expect(totals.refundShortfallCents).toBe(0);
  });

  it("jobLedgerRows：差额只被部分抵扣时 refundedOutsideGatewayCents 是抵扣额，notAutoRefundedCents 仍是原差额，合计只移抵扣部分", () => {
    const externalByIntent = externalRefundsByIntent(
      [externalEvent({ refundId: "re_ext_partial", amount: 1500 })],
      SHORTFALL_OUTCOMES,
    );
    const { rows, totals } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      SHORTFALL_OUTCOMES,
      [],
      new Set(),
      new Set(),
      externalByIntent,
    );

    expect(rows[0]!.refund).toEqual({
      state: "shortfall",
      refundedCents: 8000,
      processingCents: 0,
      notAutoRefundedCents: 4000,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
      refundedOutsideGatewayCents: 1500,
    });
    // 合计只移被抵扣的部分（#3716）：Refund shortfall 保留剩余差额。
    expect(totals.refundedOutsidePlatformCents).toBe(1500);
    expect(totals.refundShortfallCents).toBe(2500);
  });

  it("jobLedgerRows：同一 PI 有多条差额行时额度按行序（Job 价格 → 服务费 → 支付手续费）递减，抵扣完的行不带字段", () => {
    // 三条退款分录各退一半：差额 6000 / 1200 / 300，全在 pi_x 上；
    // 网关外退回合计 6500 → 价格行吃满 6000、服务费行吃剩 500、
    // 手续费行没有剩余可抵。
    const refunds = [
      entry({
        id: "r-price",
        from: `SECURED:${JOB}`,
        to: "REQUESTER:r-1",
        amount: 12000,
        memo: "Refund Secured Amount",
      }),
      entry({
        id: "r-fee",
        from: "FEE",
        to: "REQUESTER:r-1",
        amount: 2400,
        memo: "Refund Service Fee",
      }),
      entry({
        id: "r-payfee",
        from: "PAYMENT_FEE",
        to: "REQUESTER:r-1",
        amount: 600,
        memo: "Refund Payment Fee",
      }),
    ];
    const outcomes: JobLedgerOutcomes = {
      refunds: refunds.map((e, i) => ({
        ledgerEntryId: e.id,
        jobId: JOB,
        paymentIntentId: "pi_x",
        amount: e.amount / 2,
        reference: `re_half_${i}`,
      })),
      shortfalls: refunds.map((e) => ({
        ledgerEntryId: e.id,
        jobId: JOB,
        paymentIntentId: "pi_x",
        entryAmount: e.amount,
        refundedAmount: e.amount / 2,
        shortfall: e.amount / 2,
      })),
      parts: [],
      offlineTransfers: [],
    };
    const externalByIntent = externalRefundsByIntent(
      [
        externalEvent({ refundId: "re_ext_a", amount: 6000, paymentIntentId: "pi_x" }),
        externalEvent({ refundId: "re_ext_b", amount: 500, paymentIntentId: "pi_x" }),
      ],
      outcomes,
    );
    const { rows, totals } = jobLedgerRows(
      JOB,
      refunds,
      outcomes,
      [],
      new Set(),
      new Set(),
      externalByIntent,
    );

    expect(rows.map((row) => row.refund?.refundedOutsideGatewayCents)).toEqual([
      6000,
      500,
      undefined,
    ]);
    // 合计（#3716）：抵扣额合计进 refundedOutsidePlatformCents，差额合计
    // 只剩抵扣后的余额。
    expect(totals.refundedOutsidePlatformCents).toBe(6000 + 500);
    expect(totals.refundShortfallCents).toBe(6000 + 1200 + 300 - 6500);
  });

  it("jobLedgerRows：退款号本身已出现在 outcomes 里（已算作网关外登记）时行不抵扣", () => {
    const externalByIntent = externalRefundsByIntent(
      [externalEvent({ refundId: "re_registered" })],
      {
        ...SHORTFALL_OUTCOMES,
        refunds: [
          ...SHORTFALL_OUTCOMES.refunds,
          {
            ledgerEntryId: "reg-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 4000,
            reference: "re_registered",
          },
        ],
      },
    );
    expect(externalByIntent.size).toBe(0);
    const { rows } = jobLedgerRows(
      JOB,
      [REFUND_ENTRY],
      {
        ...SHORTFALL_OUTCOMES,
        refunds: [
          ...SHORTFALL_OUTCOMES.refunds,
          {
            ledgerEntryId: "reg-entry",
            jobId: JOB,
            paymentIntentId: "pi_1",
            amount: 4000,
            reference: "re_registered",
          },
        ],
      },
      [],
      // 事件在 externalRefundIds 里：本行自己的退款号不在集合中，行仍是
      // shortfall（登记走的是另一条分录），且没有额度可抵。
      new Set(["re_registered"]),
      new Set(),
      externalByIntent,
    );

    expect(rows[0]!.refund).toEqual({
      state: "shortfall",
      refundedCents: 8000,
      processingCents: 0,
      notAutoRefundedCents: 4000,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  // AC1（#3716）：订单 120.00 / 6.00 / 3.70，取消后平台只退回价格里的
  // 79.70，三条退款分录的差额 40.30 / 6.00 / 3.70 全在 pi_ac 上。
  const AC_ENTRIES = [
    entry({
      id: "ac-price",
      from: `SECURED:${JOB}`,
      to: "REQUESTER:r-1",
      amount: 12000,
      memo: "Refund Secured Amount",
    }),
    entry({
      id: "ac-fee",
      from: "FEE",
      to: "REQUESTER:r-1",
      amount: 600,
      memo: "Refund Service Fee",
    }),
    entry({
      id: "ac-payfee",
      from: "PAYMENT_FEE",
      to: "REQUESTER:r-1",
      amount: 370,
      memo: "Refund Payment Fee",
    }),
  ];
  const AC_OUTCOMES: JobLedgerOutcomes = {
    refunds: [
      {
        ledgerEntryId: "ac-price",
        jobId: JOB,
        paymentIntentId: "pi_ac",
        amount: 7970,
        reference: "re_ac_price",
      },
    ],
    shortfalls: [
      {
        ledgerEntryId: "ac-price",
        jobId: JOB,
        paymentIntentId: "pi_ac",
        entryAmount: 12000,
        refundedAmount: 7970,
        shortfall: 4030,
      },
      {
        ledgerEntryId: "ac-fee",
        jobId: JOB,
        paymentIntentId: "pi_ac",
        entryAmount: 600,
        refundedAmount: 0,
        shortfall: 600,
      },
      {
        ledgerEntryId: "ac-payfee",
        jobId: JOB,
        paymentIntentId: "pi_ac",
        entryAmount: 370,
        refundedAmount: 0,
        shortfall: 370,
      },
    ],
    parts: [],
    offlineTransfers: [],
  };

  it("jobLedgerRows（AC1，#3716）：网关外退 50.00 抵完三条差额，Totals refunded 7970、网关外已退 5000、Refund shortfall 0", () => {
    const externalByIntent = externalRefundsByIntent(
      [
        externalEvent({
          refundId: "re_ext_ac_full",
          amount: 5000,
          paymentIntentId: "pi_ac",
        }),
      ],
      AC_OUTCOMES,
    );
    const { rows, totals } = jobLedgerRows(
      JOB,
      AC_ENTRIES,
      AC_OUTCOMES,
      [],
      new Set(),
      new Set(),
      externalByIntent,
    );

    // 按行序 Job 价格 → 服务费 → 支付手续费依次抵扣，三行全被抵完。
    expect(
      rows.map((row) => row.refund?.refundedOutsideGatewayCents),
    ).toEqual([4030, 600, 370]);
    expect(totals.refundedCents).toBe(7970);
    expect(totals.refundedOutsidePlatformCents).toBe(5000);
    expect(totals.refundShortfallCents).toBe(0);
  });

  it("jobLedgerRows（AC1，#3716）：网关外只有 30.00 时 Totals 网关外已退 3000、Refund shortfall 2000，refunded 不含网关外部分", () => {
    const externalByIntent = externalRefundsByIntent(
      [
        externalEvent({
          refundId: "re_ext_ac_partial",
          amount: 3000,
          paymentIntentId: "pi_ac",
        }),
      ],
      AC_OUTCOMES,
    );
    const { rows, totals } = jobLedgerRows(
      JOB,
      AC_ENTRIES,
      AC_OUTCOMES,
      [],
      new Set(),
      new Set(),
      externalByIntent,
    );

    // 额度只够抵价格行的差额，服务费 / 手续费行不抵。
    expect(
      rows.map((row) => row.refund?.refundedOutsideGatewayCents),
    ).toEqual([3000, undefined, undefined]);
    expect(totals.refundedCents).toBe(7970);
    expect(totals.refundedOutsidePlatformCents).toBe(3000);
    expect(totals.refundShortfallCents).toBe(2000);
  });

  it("jobLedgerRows（AC1，#3716）：非 succeeded 与 reference 已登记的事件不进 Totals 的网关外已退，Refund shortfall 照旧", () => {
    const withRegistrations: JobLedgerOutcomes = {
      ...AC_OUTCOMES,
      refunds: [
        ...AC_OUTCOMES.refunds,
        {
          ledgerEntryId: "ac-reg",
          jobId: JOB,
          paymentIntentId: "pi_ac",
          amount: 1000,
          reference: "re_ac_registered",
        },
      ],
    };
    const externalByIntent = externalRefundsByIntent(
      [
        externalEvent({
          refundId: "re_ac_pending",
          amount: 5000,
          status: "pending",
        }),
        externalEvent({ refundId: "re_ac_registered" }),
      ],
      withRegistrations,
    );
    expect(externalByIntent.size).toBe(0);
    const { totals } = jobLedgerRows(
      JOB,
      AC_ENTRIES,
      withRegistrations,
      [],
      new Set(["re_ac_registered"]),
      new Set(),
      externalByIntent,
    );

    expect(totals.refundedOutsidePlatformCents).toBe(0);
    expect(totals.refundShortfallCents).toBe(4030 + 600 + 370);
    expect(totals.refundedCents).toBe(7970);
  });
});
