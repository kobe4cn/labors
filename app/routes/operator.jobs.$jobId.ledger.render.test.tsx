// 财务工单资金流水页渲染测试（#2822）：「其他」类型带 memo 的格式走字典
// 模板（operator.jobLedger.type.otherWithMemo），en 用半角括号、zh 用全角
// 括号；PAYMENT_FEE 分录（#2995）的类型列与合计区文案按元素断言（td /
// dt，不整段搜字）。写法照 app/routes/operator.credentials.render.test.tsx
// （createRoutesStub + hydrationData + renderToStaticMarkup）；组件渲染不碰
// 库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorJobLedgerPage from "./operator.jobs.$jobId.ledger";
import {
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "../core/abandonment-variation-refund";
import type { LedgerEntry } from "../core/ledger";
import type { Lang } from "../i18n";
import {
  externalRefundsByIntent,
  jobLedgerRows,
  type JobLedgerRefundStatus,
  type JobLedgerRow,
  type JobLedgerTotals,
} from "../operator/job-ledger";

const ROUTE_ID = "routes/operator.jobs.$jobId.ledger";

type RowData = Omit<JobLedgerRow, "at"> & { atText: string };

function renderPage(
  lang: Lang,
  data: {
    rows: RowData[];
    totals: JobLedgerTotals;
    // 企业单才有（LEDG-013，#3799）：loader 只在 Job 记了发布 Member 时
    // 查企业名，个人单没有该键。
    organizationName?: string;
  },
): string {
  const Stub = createRoutesStub([
    {
      id: ROUTE_ID,
      path: "/operator/jobs/:jobId/ledger",
      Component: OperatorJobLedgerPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/jobs/job-1/ledger"]}
      hydrationData={{
        loaderData: {
          [ROUTE_ID]: {
            lang,
            jobId: "job-1",
            jobTitle: "Garden tidy-up",
            rows: data.rows,
            totals: data.totals,
            ...(data.organizationName === undefined
              ? {}
              : { organizationName: data.organizationName }),
          },
        },
      }}
    />,
  );
}

function otherMemoRows(): RowData[] {
  return [
    {
      id: "e-1",
      typeKey: "other",
      rawMemo: "Mystery adjustment",
      amountCents: 1234,
      fromKind: "guarantee",
      toKind: "other",
      refundOf: null,
      refund: null,
      topUp: false,
      payout: null,
      atText: "2027-01-01 10:00",
    },
  ];
}

const ZERO_TOTALS: JobLedgerTotals = {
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
};

/** 状态单元格是每行最后一列；行用唯一的 atText 定位（表头没有 atText）。 */
function statusCellOf(html: string, atText: string): string {
  const tr = html.split("<tr").find((chunk) => chunk.includes(atText));
  if (tr === undefined) return "";
  const tds = [...tr.matchAll(/<td[^>]*>[\s\S]*?<\/td>/g)].map((m) => m[0]);
  return tds[tds.length - 1] ?? "";
}

/** Direction 列是每行第 4 格（time / type / amount / direction / status）；
 *  行用唯一的 atText 定位（表头没有 atText）。返回去标签后的可见文本，
 *  断言不依赖 className。 */
function directionCellOf(html: string, atText: string): string {
  const chunks = html
    .split("<tr")
    .filter((chunk) => chunk.includes(atText));
  // atText 每行唯一：定位不到或多行命中都按定位失败红掉。
  if (chunks.length !== 1) return "";
  const tds = [...chunks[0]!.matchAll(/<td[^>]*>[\s\S]*?<\/td>/g)].map(
    (m) => m[0],
  );
  return (tds[3] ?? "").replace(/<[^>]*>/g, "");
}

/** failed / canceled / 已线下转账退回的网关退款行（#2999、#3058）：一条
 *  退款行，状态由参数给出。 */
function failedRefundRows(
  refund: JobLedgerRefundStatus,
  id: string,
): RowData[] {
  return [
    {
      id,
      typeKey: "refund",
      rawMemo: null,
      amountCents:
        refund.refundedCents +
        refund.failedCents +
        refund.processingCents +
        refund.offlineTransferCents,
      fromKind: "secured",
      toKind: "requester",
      refundOf: "jobPrice",
      refund,
      topUp: false,
      payout: null,
      atText: "2027-01-02 10:00",
    },
  ];
}

describe("/operator/jobs/:jobId/ledger 渲染：退款失败（#2999）", () => {
  const pureFailed: JobLedgerRefundStatus = {
    state: "failed",
    refundedCents: 0,
    processingCents: 0,
    notAutoRefundedCents: 0,
    failedCents: 12000,
    offlineTransferCents: 0,
    dispatchedCents: 0,
  };
  const mixedFailed: JobLedgerRefundStatus = {
    state: "failed",
    refundedCents: 7000,
    processingCents: 0,
    notAutoRefundedCents: 0,
    failedCents: 5000,
    offlineTransferCents: 0,
    dispatchedCents: 0,
  };

  it("zh-CN 纯失败：状态单元格是 退款失败，不含 待派发 / 已退", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(pureFailed, "fr-1"),
      totals: ZERO_TOTALS,
    });

    // 单元格存在且唯一：整页只有这一处「退款失败」，且在状态列里。
    const texts = html.match(/退款失败/g) ?? [];
    expect(texts).toHaveLength(1);
    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("退款失败");
    expect(cell).not.toContain("待派发");
    expect(cell).not.toContain("已退");
  });

  it("en 纯失败：状态单元格是 Refund failed，不含 Awaiting dispatch / Refunded", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(pureFailed, "fr-2"),
      totals: ZERO_TOTALS,
    });

    const texts = html.match(/Refund failed/g) ?? [];
    expect(texts).toHaveLength(1);
    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("Refund failed");
    expect(cell).not.toContain("Awaiting dispatch");
    expect(cell).not.toContain("Refunded");
  });

  it("zh-CN 一成一败：同一单元格 已退金额 · 退款失败金额，不含 待派发", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(mixedFailed, "fr-3"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("已退 NZ$70.00 · 退款失败 NZ$50.00");
    expect(cell).not.toContain("待派发");
  });

  it("en 一成一败：同一单元格 {refunded} refunded · {failed} refund failed", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(mixedFailed, "fr-4"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("NZ$70.00 refunded · NZ$50.00 refund failed");
    expect(cell).not.toContain("Awaiting dispatch");
  });

  // 拆分路径一成一败、剩余还没派发（#3003 连带）：三段金额都要出现，
  // 待派发余额不能丢。
  const mixedWithProcessing: JobLedgerRefundStatus = {
    state: "failed",
    refundedCents: 4000,
    processingCents: 5000,
    notAutoRefundedCents: 0,
    failedCents: 3000,
    offlineTransferCents: 0,
    dispatchedCents: 0,
  };

  it("zh-CN 一成一败一待派发：已退 · 退款失败 · 待派发 三段齐全", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(mixedWithProcessing, "fr-5"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain(
      "已退 NZ$40.00 · 退款失败 NZ$30.00 · 待派发 NZ$50.00",
    );
  });

  it("en 一成一败一待派发：refunded · refund failed · awaiting dispatch 三段齐全", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(mixedWithProcessing, "fr-6"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain(
      "NZ$40.00 refunded · NZ$30.00 refund failed · NZ$50.00 awaiting dispatch",
    );
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：已派发等待 Stripe（REF-050）", () => {
  // 已派发到网关、等网关确认（pending / requires_action）：不再是
  // 「待派发 / Awaiting dispatch」。
  const dispatchedRefund: JobLedgerRefundStatus = {
    state: "dispatched",
    refundedCents: 0,
    processingCents: 5000,
    notAutoRefundedCents: 0,
    failedCents: 0,
    offlineTransferCents: 0,
    dispatchedCents: 5000,
  };
  // 拆分路径一成一 pending（#3498、REF-050）：已退部分照旧给，处理中
  // 余额全部已派发，用新文案。
  const partialDispatchedRefund: JobLedgerRefundStatus = {
    state: "dispatched",
    refundedCents: 7000,
    processingCents: 5000,
    notAutoRefundedCents: 0,
    failedCents: 0,
    offlineTransferCents: 0,
    dispatchedCents: 5000,
  };

  it("zh-CN 纯已派发：状态单元格是 已派发，等待 Stripe，不含 待派发", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(dispatchedRefund, "dr-1"),
      totals: ZERO_TOTALS,
    });

    // 单元格存在且唯一：整页只有这一处「已派发，等待 Stripe」，且在
    // 状态列里（合计传 0，避免合计标签撞词）。
    const texts = html.match(/已派发，等待 Stripe/g) ?? [];
    expect(texts).toHaveLength(1);
    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("已派发，等待 Stripe");
    expect(cell).not.toContain("待派发");
  });

  it("en 部分已派发（一成一 pending）：已退 · 已派发等待 Stripe 两段，不含 Awaiting dispatch", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(partialDispatchedRefund, "dr-2"),
      totals: ZERO_TOTALS,
    });

    // 单元格存在且唯一：整页只有这一处 "dispatched, awaiting Stripe"，
    // 且在状态列里（合计传 0）。
    expect(html.match(/dispatched, awaiting Stripe/g) ?? []).toHaveLength(1);
    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("NZ$70.00 refunded");
    expect(cell).toContain("NZ$50.00 dispatched, awaiting Stripe");
    // 不区分大小写：partial 模板里是小写的 "awaiting dispatch"。
    expect(cell).not.toMatch(/awaiting dispatch/i);
  });

  // failed 优先于 pending（REF-050 Watch out）：failed 行里的处理中余额
  // 可能是已派发的钱，要和未派发余额分开显示。
  const failedAllDispatched: JobLedgerRefundStatus = {
    state: "failed",
    refundedCents: 7000,
    processingCents: 2000,
    notAutoRefundedCents: 0,
    failedCents: 3000,
    offlineTransferCents: 0,
    dispatchedCents: 2000,
  };
  const failedPartlyDispatched: JobLedgerRefundStatus = {
    ...failedAllDispatched,
    dispatchedCents: 1000,
  };
  // 混合行（部分已派发、部分未派发）仍是 awaitingDispatch，已派发金额单列。
  const mixedWithRefunded: JobLedgerRefundStatus = {
    state: "awaitingDispatch",
    refundedCents: 7000,
    processingCents: 5000,
    notAutoRefundedCents: 0,
    failedCents: 0,
    offlineTransferCents: 0,
    dispatchedCents: 2000,
  };
  const mixedNoRefunded: JobLedgerRefundStatus = {
    ...mixedWithRefunded,
    refundedCents: 0,
  };

  it("zh-CN 一成一败、处理中余额全部已派发：已退 · 退款失败 · 已派发，等待 Stripe，不含 待派发", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(failedAllDispatched, "dr-3"),
      totals: ZERO_TOTALS,
    });

    expect(html.match(/已派发，等待 Stripe/g) ?? []).toHaveLength(1);
    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain(
      "已退 NZ$70.00 · 退款失败 NZ$30.00 · 已派发，等待 Stripe NZ$20.00",
    );
    expect(cell).not.toContain("待派发");
  });

  it("en 一成一败、处理中余额全部已派发：refunded · refund failed · dispatched, awaiting Stripe，不含 awaiting dispatch", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(failedAllDispatched, "dr-4"),
      totals: ZERO_TOTALS,
    });

    expect(html.match(/dispatched, awaiting Stripe/g) ?? []).toHaveLength(1);
    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain(
      "NZ$70.00 refunded · NZ$30.00 refund failed · NZ$20.00 dispatched, awaiting Stripe",
    );
    expect(cell).not.toMatch(/awaiting dispatch/i);
  });

  it("zh-CN 一成一败、部分已派发：已退 · 退款失败 · 已派发 · 待派发 四段齐全", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(failedPartlyDispatched, "dr-5"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain(
      "已退 NZ$70.00 · 退款失败 NZ$30.00 · 已派发，等待 Stripe NZ$10.00 · 待派发 NZ$10.00",
    );
  });

  it("en 一成一败、部分已派发：refunded · refund failed · dispatched · awaiting dispatch 四段齐全", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(failedPartlyDispatched, "dr-6"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain(
      "NZ$70.00 refunded · NZ$30.00 refund failed · NZ$10.00 dispatched, awaiting Stripe · NZ$10.00 awaiting dispatch",
    );
  });

  it("en 混合行（有已退）：refunded · dispatched, awaiting Stripe · awaiting dispatch", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(mixedWithRefunded, "dr-7"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain(
      "NZ$70.00 refunded · NZ$20.00 dispatched, awaiting Stripe · NZ$30.00 awaiting dispatch",
    );
  });

  it("zh-CN 混合行（有已退）：已退 · 已派发，等待 Stripe · 待派发", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(mixedWithRefunded, "dr-8"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain(
      "已退 NZ$70.00 · 已派发，等待 Stripe NZ$20.00 · 待派发 NZ$30.00",
    );
  });

  it("zh-CN 混合行（无已退）：已派发，等待 Stripe · 待派发", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(mixedNoRefunded, "dr-9"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("已派发，等待 Stripe NZ$20.00 · 待派发 NZ$30.00");
    expect(cell).not.toContain("已退");
  });

  it("en 混合行（无已退）：dispatched, awaiting Stripe · awaiting dispatch", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(mixedNoRefunded, "dr-10"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain(
      "NZ$20.00 dispatched, awaiting Stripe · NZ$30.00 awaiting dispatch",
    );
    expect(cell).not.toContain("refunded");
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：「其他」类型带 memo", () => {
  it("en：半角括号 Other (memo)，没有全角括号", () => {
    const html = renderPage("en", {
      rows: otherMemoRows(),
      totals: ZERO_TOTALS,
    });

    expect(html).toContain("Other (Mystery adjustment)");
    expect(html).not.toContain("（");
  });

  it("zh-CN：全角括号 其他（memo）", () => {
    const html = renderPage("zh-CN", {
      rows: otherMemoRows(),
      totals: ZERO_TOTALS,
    });

    expect(html).toContain("其他（Mystery adjustment）");
  });
});

/** 企业单 Direction（LEDG-013，#3799）的两行：首付（Requester → Secured）
 *  与退款（Secured → Requester），atText 互不相同便于按行定位。 */
function orgDirectionRows(): RowData[] {
  return [
    {
      id: "e-org-1",
      typeKey: "securedAmount",
      rawMemo: null,
      amountCents: 14400,
      fromKind: "requester",
      toKind: "secured",
      refundOf: null,
      refund: null,
      topUp: false,
      payout: null,
      atText: "2027-02-01 10:00",
    },
    {
      id: "e-org-2",
      typeKey: "refund",
      rawMemo: null,
      amountCents: 5400,
      fromKind: "secured",
      toKind: "requester",
      refundOf: "jobPrice",
      refund: null,
      topUp: false,
      payout: null,
      atText: "2027-02-04 10:00",
    },
  ];
}

describe("/operator/jobs/:jobId/ledger 渲染：企业单 Direction 标明企业付款方（LEDG-013）", () => {
  const PAYMENT_AT = "2027-02-01 10:00";
  const REFUND_AT = "2027-02-04 10:00";

  it("en：企业单首付行与退款行的 Requester 一侧都是 Organization (企业名)，不是 Requester", () => {
    const html = renderPage("en", {
      rows: orgDirectionRows(),
      totals: ZERO_TOTALS,
      organizationName: "Demo Organization Ltd",
    });

    const payment = directionCellOf(html, PAYMENT_AT);
    const refund = directionCellOf(html, REFUND_AT);
    // 按单元格断言：企业名出现在 Direction 列两侧，账户种类原文照旧。
    expect(payment).toContain("Organization (Demo Organization Ltd)");
    expect(payment).toContain("Secured (escrow)");
    expect(payment).not.toContain("Requester");
    expect(refund).toContain("Organization (Demo Organization Ltd)");
    expect(refund).toContain("Secured (escrow)");
    expect(refund).not.toContain("Requester");
    // 半角括号，不用全角。
    expect(payment).not.toContain("Organization（");
    expect(refund).not.toContain("Organization（");
  });

  it("zh-CN：企业单首付行与退款行的 Requester 一侧都是 企业（企业名），不是 发单方", () => {
    const html = renderPage("zh-CN", {
      rows: orgDirectionRows(),
      totals: ZERO_TOTALS,
      organizationName: "Demo Organization Ltd",
    });

    const payment = directionCellOf(html, PAYMENT_AT);
    const refund = directionCellOf(html, REFUND_AT);
    expect(payment).toContain("企业（Demo Organization Ltd）");
    expect(payment).toContain("托管");
    expect(payment).not.toContain("发单方");
    expect(refund).toContain("企业（Demo Organization Ltd）");
    expect(refund).toContain("托管");
    expect(refund).not.toContain("发单方");
    // 全角括号，不用半角。
    expect(payment).not.toContain("企业 (");
    expect(refund).not.toContain("企业 (");
  });

  it("en：个人单（没有 organizationName）Direction 仍是 Requester → Secured (escrow)", () => {
    const html = renderPage("en", {
      rows: orgDirectionRows(),
      totals: ZERO_TOTALS,
    });

    expect(directionCellOf(html, PAYMENT_AT)).toBe(
      "Requester → Secured (escrow)",
    );
    expect(directionCellOf(html, REFUND_AT)).toBe(
      "Secured (escrow) → Requester",
    );
    expect(html).not.toContain("Organization (");
  });

  it("zh-CN：个人单（没有 organizationName）Direction 仍是 发单方 → 托管", () => {
    const html = renderPage("zh-CN", {
      rows: orgDirectionRows(),
      totals: ZERO_TOTALS,
    });

    expect(directionCellOf(html, PAYMENT_AT)).toBe("发单方 → 托管");
    expect(directionCellOf(html, REFUND_AT)).toBe("托管 → 发单方");
    expect(html).not.toContain("企业（");
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：支付手续费（#2995）", () => {
  // 120 元 Job 初始费率下：Payment Fee 370、加价补付的 Variation
  // Payment Fee 70，Grab 前取消再退 440。
  const rows: RowData[] = [
    {
      id: "pf-1",
      typeKey: "paymentFee",
      rawMemo: null,
      amountCents: 370,
      fromKind: "requester",
      toKind: "paymentFee",
      refundOf: null,
      refund: null,
      topUp: false,
      payout: null,
      atText: "2027-01-01 10:00",
    },
    {
      id: "pf-2",
      typeKey: "paymentFee",
      rawMemo: null,
      amountCents: 70,
      fromKind: "requester",
      toKind: "paymentFee",
      refundOf: null,
      refund: null,
      topUp: false,
      payout: null,
      atText: "2027-01-01 10:01",
    },
    {
      // Refund Payment Fee 退款行（#3427）：类型键归入统一的 refund，
      // 类型列显示「Refund · Payment Fee」备注；金额只退一部分（降价
      // 场景），净额不为 0、合计行仍显示。
      id: "pf-refund",
      typeKey: "refund",
      rawMemo: null,
      amountCents: 200,
      fromKind: "paymentFee",
      toKind: "requester",
      refundOf: "paymentFee",
      refund: {
        state: "awaitingDispatch",
        refundedCents: 0,
        processingCents: 200,
        notAutoRefundedCents: 0,
        failedCents: 0,
        offlineTransferCents: 0,
        dispatchedCents: 0,
      },
      topUp: false,
      payout: null,
      atText: "2027-01-02 10:00",
    },
  ];
  const totals: JobLedgerTotals = {
    // 收款合计 = 发单方实付三项之和（#3003）：价格 12000 + Variation 2000
    // + 服务费 600 + 手续费 440 = 15040。
    collectedCents: 15040,
    refundedCents: 0,
    refundFailedCents: 0,
    refundShortfallCents: 0,
    refundedOutsidePlatformCents: 0,
    refundProcessingCents: 200,
    refundDispatchedCents: 0,
    paidToWorkerCents: 0,
    // 支付手续费净额（#3427）：进账 440 − 退回 200 = 240。
    serviceFeeCents: 600,
    paymentFeeCents: 240,
  };

  it("zh-CN：收款行类型列显示 支付手续费，退款行显示 退款 · 支付手续费，合计区有 支付手续费合计", () => {
    const html = renderPage("zh-CN", { rows, totals });

    // 类型列按元素断言：两笔收款仍是「支付手续费」（方向列的
    // 「支付手续费 → 发单方」不算类型列）。
    const typeCells = html.match(/<td[^>]*>支付手续费<\/td>/g) ?? [];
    expect(typeCells).toHaveLength(2);
    // 退款行（#3427）：类型列统一为「退款」，备注区分退的是哪一项。
    const refundTypeCell = html.match(
      /<td[^>]*>退款 · 支付手续费<\/td>/g,
    ) ?? [];
    expect(refundTypeCell).toHaveLength(1);
    // 退款行的方向：支付手续费 → 发单方（读作支付手续费的退款）。
    expect(html).toContain("支付手续费 → 发单方");
    // 合计区：dt 是「支付手续费合计」，净额 NZ$2.40（进账 440 − 退回 200）。
    expect(html).toMatch(/<dt[^>]*>支付手续费合计<\/dt>/);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/支付手续费合计[\s\S]*?NZ\$2\.40/);
    // 已收款合计是发单方实付三项之和（夹具合计 15040 分 = NZ$150.40，
    // 其中含两笔支付手续费 440 与服务费 600）。
    expect(dl).toMatch(/收款合计[\s\S]*?NZ\$150\.40/);
    // 退款合计只计实际退成功（#3427）：这笔退款还没派发，进待派发分项。
    expect(dl).toMatch(/退款合计[\s\S]*?NZ\$0\.00/);
    expect(dl).toMatch(/待派发[\s\S]*?NZ\$2\.00/);
  });

  it("en：收款行类型列显示 Payment Fee，退款行显示 Refund · Payment Fee，合计区有 Payment Fee", () => {
    const html = renderPage("en", { rows, totals });

    const typeCells = html.match(/<td[^>]*>Payment Fee<\/td>/g) ?? [];
    expect(typeCells).toHaveLength(2);
    expect(html.match(/<td[^>]*>Refund · Payment Fee<\/td>/g) ?? []).toHaveLength(1);
    expect(html).toContain("Payment Fee → Requester");
    expect(html).toMatch(/<dt[^>]*>Payment Fee<\/dt>/);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/Payment Fee[\s\S]*?NZ\$2\.40/);
    expect(dl).toMatch(/Collected[\s\S]*?NZ\$150\.40/);
    expect(dl).toMatch(/Refunded to requester[\s\S]*?NZ\$0\.00/);
    expect(dl).toMatch(/Refund awaiting dispatch[\s\S]*?NZ\$2\.00/);
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：合计区的已派发等待 Stripe 行（REF-050）", () => {
  // 合计按元素断言：dt 文案后紧跟的 dd 里是该金额（不跨到下一行）。
  function totalsRowAmount(dl: string, label: string): string | null {
    const re = new RegExp(
      `<dt[^>]*>${label}</dt>\\s*<dd[^>]*>((?:(?!</dd>)[\\s\\S])*)</dd>`,
    );
    return dl.match(re)?.[1] ?? null;
  }
  const dispatchedTotals: JobLedgerTotals = {
    ...ZERO_TOTALS,
    refundDispatchedCents: 4321,
  };

  it("zh-CN：已派发合计 > 0 时有 已派发等待 Stripe 行与金额", () => {
    const html = renderPage("zh-CN", { rows: otherMemoRows(), totals: dispatchedTotals });

    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl.match(/已派发等待 Stripe/g) ?? []).toHaveLength(1);
    expect(totalsRowAmount(dl, "已派发等待 Stripe")).toContain("NZ$43.21");
  });

  it("en：已派发合计 > 0 时有 Refund dispatched, awaiting Stripe 行与金额", () => {
    const html = renderPage("en", { rows: otherMemoRows(), totals: dispatchedTotals });

    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl.match(/Refund dispatched, awaiting Stripe/g) ?? []).toHaveLength(1);
    expect(
      totalsRowAmount(dl, "Refund dispatched, awaiting Stripe"),
    ).toContain("NZ$43.21");
  });

  it("zh-CN：已派发合计为 0 时不渲染该行（合计卡本身存在）", () => {
    const html = renderPage("zh-CN", { rows: otherMemoRows(), totals: ZERO_TOTALS });

    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/<dt[^>]*>退款合计<\/dt>/);
    expect(dl).not.toContain("已派发等待 Stripe");
  });

  it("en：已派发合计为 0 时不渲染该行（合计卡本身存在）", () => {
    const html = renderPage("en", { rows: otherMemoRows(), totals: ZERO_TOTALS });

    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/<dt[^>]*>Refunded to requester<\/dt>/);
    expect(dl).not.toMatch(/dispatched, awaiting Stripe/i);
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：合计区的退款失败行（LEDG-005）", () => {
  // J6 场景的缩减版：一条网关退款 failed 的退款行，金额全额进失败合计、
  // 已退合计不含它。
  const failedRows = failedRefundRows(
    {
      state: "failed",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 12000,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    },
    "lf-1",
  );
  const failedTotals: JobLedgerTotals = {
    collectedCents: 14400,
    refundedCents: 0,
    refundFailedCents: 12000,
    refundShortfallCents: 0,
    refundedOutsidePlatformCents: 0,
    refundProcessingCents: 0,
    refundDispatchedCents: 0,
    paidToWorkerCents: 3000,
    serviceFeeCents: 2400,
    paymentFeeCents: 0,
  };

  it("zh-CN：失败合计 > 0 时有 退款失败合计 行与金额", () => {
    const html = renderPage("zh-CN", { rows: failedRows, totals: failedTotals });

    // 合计卡存在（dl 全页唯一），失败合计行按元素断言。
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).not.toBe("");
    expect(dl).toMatch(/<dt[^>]*>退款失败合计<\/dt>/);
    expect(dl).toMatch(/退款失败合计[\s\S]*?NZ\$120\.00/);
    // 已退合计不含失败金额：同一张卡里退款合计是 NZ$0.00。
    expect(dl).toMatch(/退款合计[\s\S]*?NZ\$0\.00/);
  });

  it("en：失败合计 > 0 时有 Refund failed 行与金额", () => {
    const html = renderPage("en", { rows: failedRows, totals: failedTotals });

    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).not.toBe("");
    expect(dl).toMatch(/<dt[^>]*>Refund failed<\/dt>/);
    expect(dl).toMatch(/Refund failed[\s\S]*?NZ\$120\.00/);
    expect(dl).toMatch(/Refunded to requester[\s\S]*?NZ\$0\.00/);
  });

  it("zh-CN：失败合计为 0 时不渲染该行（合计卡本身存在）", () => {
    const html = renderPage("zh-CN", { rows: failedRows, totals: { ...failedTotals, refundedCents: 12000, refundFailedCents: 0 } });

    // 否定断言前先确认合计卡存在且唯一：dl 一处、退款合计行在。
    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/<dt[^>]*>退款合计<\/dt>/);
    expect(dl).not.toContain("退款失败合计");
  });

  it("en：失败合计为 0 时不渲染该行（合计卡本身存在）", () => {
    const html = renderPage("en", { rows: failedRows, totals: { ...failedTotals, refundedCents: 12000, refundFailedCents: 0 } });

    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/<dt[^>]*>Refunded to requester<\/dt>/);
    expect(dl).not.toContain("Refund failed");
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：线下转账登记（#3058）", () => {
  // 纯登记（原路径 failed 后登记）：金额整段进 offlineTransferCents。
  const transferred: JobLedgerRefundStatus = {
    state: "offlineTransfer",
    refundedCents: 0,
    processingCents: 0,
    notAutoRefundedCents: 0,
    failedCents: 0,
    offlineTransferCents: 12000,
    dispatchedCents: 0,
  };
  // 拆分一成一败后登记：网关已退的 7000 与登记的 5000 分开。
  const mixedTransferred: JobLedgerRefundStatus = {
    state: "offlineTransfer",
    refundedCents: 7000,
    processingCents: 0,
    notAutoRefundedCents: 0,
    failedCents: 0,
    offlineTransferCents: 5000,
    dispatchedCents: 0,
  };
  // 登记后失败合计归 0、金额计入退款合计（LEDG-005 + #3189）。
  const transferredTotals: JobLedgerTotals = {
    collectedCents: 14400,
    refundedCents: 12000,
    refundFailedCents: 0,
    refundShortfallCents: 0,
    refundedOutsidePlatformCents: 0,
    refundProcessingCents: 0,
    refundDispatchedCents: 0,
    paidToWorkerCents: 3000,
    serviceFeeCents: 2400,
    paymentFeeCents: 0,
  };

  it("zh-CN：状态单元格是 已线下转账退回，合计退款合计 NZ$120.00、无 退款失败合计", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(transferred, "ot-1"),
      totals: transferredTotals,
    });

    // 状态按单元格断言，且整页唯一（合计卡里没有「退款失败合计」行，
    // 「已线下转账退回」只出现在这一格）。
    const cell = statusCellOf(html, "2027-01-02 10:00");
    // 纯登记行也在状态格带登记金额（浏览器验收 #3058）。
    expect(cell).toContain("已线下转账退回 NZ$120.00");
    expect(html.match(/已线下转账退回/g) ?? []).toHaveLength(1);
    expect(cell).not.toContain("退款失败");
    expect(cell).not.toContain("待派发");
    // 合计：退款合计计入登记金额，失败合计为 0 不渲染该行。
    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/<dt[^>]*>退款合计<\/dt>/);
    expect(dl).toMatch(/退款合计[\s\S]*?NZ\$120\.00/);
    expect(dl).not.toContain("退款失败合计");
  });

  it("en：状态单元格是 Refunded by offline transfer，totals include NZ$120.00 refunded、no Refund failed", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(transferred, "ot-2"),
      totals: transferredTotals,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("Refunded by offline transfer NZ$120.00");
    expect(html.match(/Refunded by offline transfer/g) ?? []).toHaveLength(1);
    expect(cell).not.toContain("Refund failed");
    expect(cell).not.toContain("Awaiting dispatch");
    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/<dt[^>]*>Refunded to requester<\/dt>/);
    expect(dl).toMatch(/Refunded to requester[\s\S]*?NZ\$120\.00/);
    expect(dl).not.toContain("Refund failed");
  });

  it("zh-CN 一成一败登记：已退 NZ$70.00 · 线下转账退回 NZ$50.00，失败金额不再显示为 退款失败", () => {
    const html = renderPage("zh-CN", {
      rows: failedRefundRows(mixedTransferred, "ot-3"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("已退 NZ$70.00 · 线下转账退回 NZ$50.00");
    expect(cell).not.toContain("退款失败");
    expect(cell).not.toContain("待派发");
  });

  it("en 一成一败登记：NZ$70.00 refunded · NZ$50.00 refunded by offline transfer", () => {
    const html = renderPage("en", {
      rows: failedRefundRows(mixedTransferred, "ot-4"),
      totals: ZERO_TOTALS,
    });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("NZ$70.00 refunded · NZ$50.00 refunded by offline transfer");
    expect(cell).not.toContain("Refund failed");
    expect(cell).not.toContain("Awaiting dispatch");
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：Totals 与分录一致、退款行备注（#3427）", () => {
  // NZ$120 单全额退款 + shortfall 的缩减版：价格行退 11900、差额 100
  //（终态），服务费 / 手续费行全额退成功——合计卡里 Refunded 不含差额、
  // 未自动退回单列、服务费 / 手续费净额为 0 不渲染。
  const shortfallRow: RowData[] = [
    {
      id: "sf-price",
      typeKey: "refund",
      rawMemo: null,
      amountCents: 12000,
      fromKind: "secured",
      toKind: "requester",
      refundOf: "jobPrice",
      refund: {
        state: "shortfall",
        refundedCents: 11900,
        processingCents: 0,
        notAutoRefundedCents: 100,
        failedCents: 0,
        offlineTransferCents: 0,
        dispatchedCents: 0,
      },
      topUp: false,
      payout: null,
      atText: "2027-01-02 10:00",
    },
    {
      id: "sf-fee",
      typeKey: "refund",
      rawMemo: null,
      amountCents: 600,
      fromKind: "fee",
      toKind: "requester",
      refundOf: "serviceFee",
      refund: {
        state: "refunded",
        refundedCents: 600,
        processingCents: 0,
        notAutoRefundedCents: 0,
        failedCents: 0,
        offlineTransferCents: 0,
        dispatchedCents: 0,
      },
      topUp: false,
      payout: null,
      atText: "2027-01-02 10:01",
    },
    {
      id: "sf-payfee",
      typeKey: "refund",
      rawMemo: null,
      amountCents: 370,
      fromKind: "paymentFee",
      toKind: "requester",
      refundOf: "paymentFee",
      refund: {
        state: "refunded",
        refundedCents: 370,
        processingCents: 0,
        notAutoRefundedCents: 0,
        failedCents: 0,
        offlineTransferCents: 0,
        dispatchedCents: 0,
      },
      topUp: false,
      payout: null,
      atText: "2027-01-02 10:02",
    },
  ];
  const shortfallTotals: JobLedgerTotals = {
    collectedCents: 12970,
    refundedCents: 11900 + 600 + 370,
    refundFailedCents: 0,
    refundShortfallCents: 100,
    refundedOutsidePlatformCents: 0,
    refundProcessingCents: 0,
    refundDispatchedCents: 0,
    paidToWorkerCents: 0,
    // 全额退回：净额为 0，两行都不渲染。
    serviceFeeCents: 0,
    paymentFeeCents: 0,
  };

  /** 合计卡（dl 全页唯一）。 */
  function dlOf(html: string): string {
    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).not.toBe("");
    return dl;
  }

  it("zh-CN：合计有 未自动退回 行、无服务费 / 手续费行，三条退款行备注各不相同", () => {
    const html = renderPage("zh-CN", { rows: shortfallRow, totals: shortfallTotals });

    const dl = dlOf(html);
    // Refunded 不含差额：退款合计 NZ$128.70（11900 + 600 + 370）。
    expect(dl).toMatch(/退款合计[\s\S]*?NZ\$128\.70/);
    // 差额单列（>0 才渲染）。
    expect(dl).toMatch(/<dt[^>]*>未自动退回<\/dt>/);
    expect(dl).toMatch(/未自动退回[\s\S]*?NZ\$1\.00/);
    // 净额为 0：服务费 / 手续费两行都不渲染（合计卡里连标签都没有）。
    expect(dl).not.toContain("平台服务费合计");
    expect(dl).not.toContain("支付手续费合计");
    // 三条退款行的类型列都是「退款」+ 各自的备注（按元素各出现一次）。
    expect(html.match(/<td[^>]*>退款 · 工单价格<\/td>/g) ?? []).toHaveLength(1);
    expect(html.match(/<td[^>]*>退款 · 平台服务费<\/td>/g) ?? []).toHaveLength(1);
    expect(html.match(/<td[^>]*>退款 · 支付手续费<\/td>/g) ?? []).toHaveLength(1);
  });

  it("en：totals have Refund shortfall, no service-fee / payment-fee rows, three distinct refund remarks", () => {
    const html = renderPage("en", { rows: shortfallRow, totals: shortfallTotals });

    const dl = dlOf(html);
    expect(dl).toMatch(/Refunded to requester[\s\S]*?NZ\$128\.70/);
    expect(dl).toMatch(/<dt[^>]*>Refund shortfall<\/dt>/);
    expect(dl).toMatch(/Refund shortfall[\s\S]*?NZ\$1\.00/);
    expect(dl).not.toContain("Platform Service Fee");
    expect(dl).not.toContain("Payment Fee");
    // 类型列的三条备注互不相同（合计卡里已无 Payment Fee，这里的
    // Refund · Payment Fee 只能来自类型列）。
    expect(html.match(/<td[^>]*>Refund · Job Price<\/td>/g) ?? []).toHaveLength(1);
    expect(html.match(/<td[^>]*>Refund · Service Fee<\/td>/g) ?? []).toHaveLength(1);
    expect(html.match(/<td[^>]*>Refund · Payment Fee<\/td>/g) ?? []).toHaveLength(1);
  });

  it("zh-CN：差额为 0 时不渲染 未自动退回 行（合计卡本身存在）", () => {
    const html = renderPage("zh-CN", {
      rows: shortfallRow,
      totals: { ...shortfallTotals, refundedCents: 12970, refundShortfallCents: 0 },
    });

    const dl = dlOf(html);
    expect(dl).toMatch(/<dt[^>]*>退款合计<\/dt>/);
    expect(dl).not.toContain("未自动退回");
    expect(dl).not.toContain("待派发");
  });

  it("zh-CN：净额不为 0 时服务费行渲染、手续费行仍隐藏（各自独立判断）", () => {
    const html = renderPage("zh-CN", {
      rows: shortfallRow,
      totals: { ...shortfallTotals, serviceFeeCents: 240 },
    });

    const dl = dlOf(html);
    expect(dl).toMatch(/平台服务费合计[\s\S]*?NZ\$2\.40/);
    expect(dl).not.toContain("支付手续费合计");
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：Dispute 退 Requester 的行仍显示 Dispute（#3427 review）", () => {
  // 行数据直接取 jobLedgerRows 的输出（不手写 refundOf），这样 refundOf
  // 的计算口径回退时这里也会变红。
  function disputeRefundRows(): RowData[] {
    const entries: LedgerEntry[] = [
      {
        id: "d-refund",
        at: new Date("2027-01-03T10:00:00Z"),
        from: "SECURED:job-1",
        to: "REQUESTER:r-1",
        amount: 4000,
        jobId: "job-1",
        memo: "Dispute: Refund Requester",
      },
      {
        id: "d-split-requester",
        at: new Date("2027-01-03T10:01:00Z"),
        from: "SECURED:job-1",
        to: "REQUESTER:r-1",
        amount: 6000,
        jobId: "job-1",
        memo: "Dispute: Split Requester Share",
      },
    ];
    const { rows } = jobLedgerRows(
      "job-1",
      entries,
      { refunds: [], shortfalls: [], parts: [], offlineTransfers: [] },
      [],
      new Set(),
    );
    return rows.map(({ at: _at, ...row }, i) => ({
      ...row,
      atText: `2027-01-03 10:0${i}`,
    }));
  }

  function typeCellsOf(html: string): string[] {
    return ["2027-01-03 10:00", "2027-01-03 10:01"].map((atText) => {
      const tr = html.split("<tr").find((chunk) => chunk.includes(atText));
      expect(tr).toBeDefined();
      const tds = [...tr!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
      return tds[1] ?? "";
    });
  }

  it("zh-CN：两行类型列都是 Dispute 裁决，不是 退款 · 工单价格", () => {
    const html = renderPage("zh-CN", { rows: disputeRefundRows(), totals: ZERO_TOTALS });

    expect(typeCellsOf(html)).toEqual(["Dispute 裁决", "Dispute 裁决"]);
    expect(html).not.toMatch(/<td[^>]*>退款 · 工单价格<\/td>/);
  });

  it("en：两行类型列都是 Dispute，不是 Refund · Job Price", () => {
    const html = renderPage("en", { rows: disputeRefundRows(), totals: ZERO_TOTALS });

    expect(typeCellsOf(html)).toEqual(["Dispute", "Dispute"]);
    expect(html).not.toMatch(/<td[^>]*>Refund · Job Price<\/td>/);
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：价格补付三行（#3499）", () => {
  // 首付三笔 + 价格补付三笔（memo 与首付完全相同，at = 生效时刻），行
  // 数据直接取 jobLedgerRows 的输出（同 Dispute describe：识别口径回退
  // 时这里也会变红）。
  function topUpLedgerRows(): RowData[] {
    const first = new Date("2027-01-01T10:00:00Z");
    const appliedAt = new Date("2027-01-02T10:00:00Z");
    const entries: LedgerEntry[] = [
      {
        id: "f-secure",
        at: first,
        from: "REQUESTER:r-1",
        to: "SECURED:job-1",
        amount: 12000,
        jobId: "job-1",
        memo: "Secured Amount",
      },
      {
        id: "f-fee",
        at: first,
        from: "REQUESTER:r-1",
        to: "FEE",
        amount: 600,
        jobId: "job-1",
        memo: "Service Fee",
      },
      {
        id: "f-payfee",
        at: first,
        from: "REQUESTER:r-1",
        to: "PAYMENT_FEE",
        amount: 370,
        jobId: "job-1",
        memo: "Payment Fee",
      },
      {
        id: "u-secure",
        at: appliedAt,
        from: "REQUESTER:r-1",
        to: "SECURED:job-1",
        amount: 2000,
        jobId: "job-1",
        memo: "Secured Amount",
      },
      {
        id: "u-fee",
        at: appliedAt,
        from: "REQUESTER:r-1",
        to: "FEE",
        amount: 100,
        jobId: "job-1",
        memo: "Service Fee",
      },
      {
        id: "u-payfee",
        at: appliedAt,
        from: "REQUESTER:r-1",
        to: "PAYMENT_FEE",
        amount: 87,
        jobId: "job-1",
        memo: "Payment Fee",
      },
    ];
    const { rows } = jobLedgerRows(
      "job-1",
      entries,
      { refunds: [], shortfalls: [], parts: [], offlineTransfers: [] },
      [],
      new Set(),
      new Set([appliedAt.getTime()]),
    );
    const atTexts = [
      "2027-01-01 10:00",
      "2027-01-01 10:01",
      "2027-01-01 10:02",
      "2027-01-02 10:00",
      "2027-01-02 10:01",
      "2027-01-02 10:02",
    ];
    return rows.map(({ at: _at, ...row }, i) => ({
      ...row,
      atText: atTexts[i]!,
    }));
  }

  /** 类型列（第 2 格）按行定位（每行 atText 唯一）。 */
  function typeCellOf(html: string, atText: string): string {
    const tr = html.split("<tr").find((chunk) => chunk.includes(atText));
    expect(tr).toBeDefined();
    const tds = [...tr!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(
      (m) => m[1],
    );
    return tds[1] ?? "";
  }

  it("zh-CN：首付三行仍是原类型，补付三行显示 补付 · 工单价格 / 平台服务费 / 支付手续费", () => {
    const html = renderPage("zh-CN", {
      rows: topUpLedgerRows(),
      totals: ZERO_TOTALS,
    });

    expect(typeCellOf(html, "2027-01-01 10:00")).toBe("收款");
    expect(typeCellOf(html, "2027-01-01 10:01")).toBe("平台服务费");
    expect(typeCellOf(html, "2027-01-01 10:02")).toBe("支付手续费");
    expect(typeCellOf(html, "2027-01-02 10:00")).toBe("补付 · 工单价格");
    expect(typeCellOf(html, "2027-01-02 10:01")).toBe("补付 · 平台服务费");
    expect(typeCellOf(html, "2027-01-02 10:02")).toBe("补付 · 支付手续费");
  });

  it("en：首付三行 Secured Amount / Service Fee / Payment Fee，补付三行 Top-up · 同三项", () => {
    const html = renderPage("en", {
      rows: topUpLedgerRows(),
      totals: ZERO_TOTALS,
    });

    expect(typeCellOf(html, "2027-01-01 10:00")).toBe("Secured Amount");
    expect(typeCellOf(html, "2027-01-01 10:01")).toBe("Service Fee");
    expect(typeCellOf(html, "2027-01-01 10:02")).toBe("Payment Fee");
    expect(typeCellOf(html, "2027-01-02 10:00")).toBe("Top-up · Job Price");
    expect(typeCellOf(html, "2027-01-02 10:01")).toBe("Top-up · Service Fee");
    expect(typeCellOf(html, "2027-01-02 10:02")).toBe("Top-up · Payment Fee");
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：Variation Payment Fee 与首付区分（#3523）", () => {
  // 首付三笔 + Variation Top-up 三笔（memo 各不相同、at 任意），行数据
  // 直接取 jobLedgerRows 的输出：识别口径或类型键改动时这里也会变红。
  function variationLedgerRows(): RowData[] {
    const first = new Date("2027-01-01T10:00:00Z");
    const variationAt = new Date("2027-01-02T10:00:00Z");
    const entries: LedgerEntry[] = [
      {
        id: "f-secure",
        at: first,
        from: "REQUESTER:r-1",
        to: "SECURED:job-1",
        amount: 12000,
        jobId: "job-1",
        memo: "Secured Amount",
      },
      {
        id: "f-fee",
        at: first,
        from: "REQUESTER:r-1",
        to: "FEE",
        amount: 600,
        jobId: "job-1",
        memo: "Service Fee",
      },
      {
        id: "f-payfee",
        at: first,
        from: "REQUESTER:r-1",
        to: "PAYMENT_FEE",
        amount: 370,
        jobId: "job-1",
        memo: "Payment Fee",
      },
      {
        id: "v-secured",
        at: variationAt,
        from: "REQUESTER:r-1",
        to: "SECURED:job-1",
        amount: 3000,
        jobId: "job-1",
        memo: "Variation",
      },
      {
        id: "v-fee",
        at: variationAt,
        from: "REQUESTER:r-1",
        to: "FEE",
        amount: 150,
        jobId: "job-1",
        memo: "Variation Service Fee",
      },
      {
        id: "v-payfee",
        at: variationAt,
        from: "REQUESTER:r-1",
        to: "PAYMENT_FEE",
        amount: 115,
        jobId: "job-1",
        memo: "Variation Payment Fee",
      },
    ];
    // Variation Top-up 不收进 topUpAtMs（只有 price_change 收，#3499）。
    const { rows } = jobLedgerRows(
      "job-1",
      entries,
      { refunds: [], shortfalls: [], parts: [], offlineTransfers: [] },
      [],
      new Set(),
      new Set(),
    );
    const atTexts = [
      "2027-01-01 10:00",
      "2027-01-01 10:01",
      "2027-01-01 10:02",
      "2027-01-02 10:00",
      "2027-01-02 10:01",
      "2027-01-02 10:02",
    ];
    return rows.map(({ at: _at, ...row }, i) => ({
      ...row,
      atText: atTexts[i]!,
    }));
  }

  /** 类型列（第 2 格）按行定位（每行 atText 唯一）。 */
  function typeCellOf(html: string, atText: string): string {
    const tr = html.split("<tr").find((chunk) => chunk.includes(atText));
    expect(tr).toBeDefined();
    const tds = [...tr!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(
      (m) => m[1],
    );
    return tds[1] ?? "";
  }

  it("zh-CN：首付 Payment Fee 行仍是「支付手续费」，Variation 行是「Variation 支付手续费」", () => {
    const html = renderPage("zh-CN", {
      rows: variationLedgerRows(),
      totals: ZERO_TOTALS,
    });

    // 两行都定位到（各一个）再比内容。
    expect(
      html.split("<tr").filter((c) => c.includes("2027-01-01 10:02")),
    ).toHaveLength(1);
    expect(
      html.split("<tr").filter((c) => c.includes("2027-01-02 10:02")),
    ).toHaveLength(1);
    expect(typeCellOf(html, "2027-01-01 10:02")).toBe("支付手续费");
    expect(typeCellOf(html, "2027-01-02 10:02")).toBe("Variation 支付手续费");
  });

  it("en：首付 Payment Fee 行仍是「Payment Fee」，Variation 行是「Variation Payment Fee」", () => {
    const html = renderPage("en", {
      rows: variationLedgerRows(),
      totals: ZERO_TOTALS,
    });

    expect(
      html.split("<tr").filter((c) => c.includes("2027-01-01 10:02")),
    ).toHaveLength(1);
    expect(
      html.split("<tr").filter((c) => c.includes("2027-01-02 10:02")),
    ).toHaveLength(1);
    expect(typeCellOf(html, "2027-01-01 10:02")).toBe("Payment Fee");
    expect(typeCellOf(html, "2027-01-02 10:02")).toBe(
      "Variation Payment Fee",
    );
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：Abandonment Variation 退款单列类型（#3660）", () => {
  // 首付三笔 + Variation 三笔 + 三条开始前放弃的退款（memo 用核心常量）：
  // 行数据直接取 jobLedgerRows 的输出，类型键或退款状态口径改动时这里
  // 也会变红。
  // withNormalJobPriceRefund：再加一条普通 Job 价格退款（来源 SECURED、
  // 通用 Refund memo，字面量见 app/core/job-refund.ts「Refund Secured
  // Amount」），只给回归用例用，原用例的行数据不变。
  function abandonmentRefundRows(withNormalJobPriceRefund = false): RowData[] {
    const paidAt = new Date("2027-01-01T10:00:00Z");
    const variationAt = new Date("2027-01-02T10:00:00Z");
    const refundAt = new Date("2027-01-03T10:00:00Z");
    const entries: LedgerEntry[] = [
      {
        id: "a-secure",
        at: paidAt,
        from: "REQUESTER:r-1",
        to: "SECURED:job-1",
        amount: 12000,
        jobId: "job-1",
        memo: "Secured Amount",
      },
      {
        id: "a-fee",
        at: paidAt,
        from: "REQUESTER:r-1",
        to: "FEE",
        amount: 600,
        jobId: "job-1",
        memo: "Service Fee",
      },
      {
        id: "a-payfee",
        at: paidAt,
        from: "REQUESTER:r-1",
        to: "PAYMENT_FEE",
        amount: 370,
        jobId: "job-1",
        memo: "Payment Fee",
      },
      {
        id: "a-v-secure",
        at: variationAt,
        from: "REQUESTER:r-1",
        to: "SECURED:job-1",
        amount: 3000,
        jobId: "job-1",
        memo: "Variation",
      },
      {
        id: "a-v-fee",
        at: variationAt,
        from: "REQUESTER:r-1",
        to: "FEE",
        amount: 150,
        jobId: "job-1",
        memo: "Variation Service Fee",
      },
      {
        id: "a-v-payfee",
        at: variationAt,
        from: "REQUESTER:r-1",
        to: "PAYMENT_FEE",
        amount: 115,
        jobId: "job-1",
        memo: "Variation Payment Fee",
      },
      {
        id: "a-r-secure",
        at: refundAt,
        from: "SECURED:job-1",
        to: "REQUESTER:r-1",
        amount: 3000,
        jobId: "job-1",
        memo: ABANDONMENT_VARIATION_MEMO,
      },
      {
        id: "a-r-fee",
        at: refundAt,
        from: "FEE",
        to: "REQUESTER:r-1",
        amount: 150,
        jobId: "job-1",
        memo: ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
      },
      {
        id: "a-r-payfee",
        at: refundAt,
        from: "PAYMENT_FEE",
        to: "REQUESTER:r-1",
        amount: 115,
        jobId: "job-1",
        memo: ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
      },
      ...(withNormalJobPriceRefund
        ? [
            {
              id: "a-r-jobprice",
              at: new Date("2027-01-03T10:03:00Z"),
              from: "SECURED:job-1",
              to: "REQUESTER:r-1",
              amount: 12000,
              jobId: "job-1",
              memo: "Refund Secured Amount",
            },
          ]
        : []),
    ];
    const { rows } = jobLedgerRows(
      "job-1",
      entries,
      { refunds: [], shortfalls: [], parts: [], offlineTransfers: [] },
      [],
      new Set(),
      new Set(),
    );
    const atTexts = [
      "2027-01-01 10:00",
      "2027-01-01 10:01",
      "2027-01-01 10:02",
      "2027-01-02 10:00",
      "2027-01-02 10:01",
      "2027-01-02 10:02",
      "2027-01-03 10:00",
      "2027-01-03 10:01",
      "2027-01-03 10:02",
      ...(withNormalJobPriceRefund ? ["2027-01-03 10:03"] : []),
    ];
    return rows.map(({ at: _at, ...row }, i) => ({
      ...row,
      atText: atTexts[i]!,
    }));
  }

  /** 类型列（第 2 格）按行定位（每行 atText 唯一）。 */
  function typeCellOf(html: string, atText: string): string {
    const tr = html.split("<tr").find((chunk) => chunk.includes(atText));
    expect(tr).toBeDefined();
    const tds = [...tr!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(
      (m) => m[1],
    );
    return tds[1] ?? "";
  }

  it("zh-CN：三条退款行类型格各显示新文案，退款状态格照常显示 待派发", () => {
    const html = renderPage("zh-CN", {
      rows: abandonmentRefundRows(),
      totals: ZERO_TOTALS,
    });

    // 三行都定位到（各一个）再比内容。
    for (const atText of [
      "2027-01-03 10:00",
      "2027-01-03 10:01",
      "2027-01-03 10:02",
    ]) {
      expect(
        html.split("<tr").filter((c) => c.includes(atText)),
      ).toHaveLength(1);
    }
    expect(typeCellOf(html, "2027-01-03 10:00")).toBe("Variation 退款");
    // REF-016：类型格显式不再是旧的「工单价格」文案（逐格断言）。
    expect(typeCellOf(html, "2027-01-03 10:00")).not.toContain("工单价格");
    expect(typeCellOf(html, "2027-01-03 10:01")).toBe(
      "Variation 平台服务费退款",
    );
    expect(typeCellOf(html, "2027-01-03 10:01")).not.toContain("工单价格");
    expect(typeCellOf(html, "2027-01-03 10:02")).toBe(
      "Variation 支付手续费退款",
    );
    expect(typeCellOf(html, "2027-01-03 10:02")).not.toContain("工单价格");
    // 通用「退款」只出现在既有 Refund 前缀的文案里：这一页没有别的
    // 退款行，通用类型格不再出现（新键不吃掉 Refund 前缀的对照）。
    expect(html).not.toMatch(/<td[^>]*>退款<\/td>/);
    // 退款状态格照常（没有网关记录 → 待派发），状态列不看类型键。
    const statusCell = html
      .split("<tr")
      .find((chunk) => chunk.includes("2027-01-03 10:01"));
    expect(statusCell).toContain("待派发");
  });

  it("en：三条退款行类型格各显示新文案，退款状态格照常显示 Awaiting dispatch", () => {
    const html = renderPage("en", {
      rows: abandonmentRefundRows(),
      totals: ZERO_TOTALS,
    });

    // 三行都定位到（各一个）再比内容（与 zh-CN 用例同一口径）。
    for (const atText of [
      "2027-01-03 10:00",
      "2027-01-03 10:01",
      "2027-01-03 10:02",
    ]) {
      expect(
        html.split("<tr").filter((c) => c.includes(atText)),
      ).toHaveLength(1);
    }
    expect(typeCellOf(html, "2027-01-03 10:00")).toBe("Variation refund");
    // REF-016：类型格显式不再是旧的「Job Price」文案（逐格断言）。
    expect(typeCellOf(html, "2027-01-03 10:00")).not.toContain("Job Price");
    expect(typeCellOf(html, "2027-01-03 10:01")).toBe(
      "Variation Service Fee refund",
    );
    expect(typeCellOf(html, "2027-01-03 10:01")).not.toContain("Job Price");
    expect(typeCellOf(html, "2027-01-03 10:02")).toBe(
      "Variation Payment Fee refund",
    );
    expect(typeCellOf(html, "2027-01-03 10:02")).not.toContain("Job Price");
    expect(html).not.toMatch(/<td[^>]*>Refund<\/td>/);
    const statusCell = html
      .split("<tr")
      .find((chunk) => chunk.includes("2027-01-03 10:01"));
    expect(statusCell).toContain("Awaiting dispatch");
  });

  it("zh-CN：同页普通 Job 价格退款行仍是 退款 · 工单价格，Variation 三行不受影响（回归）", () => {
    const html = renderPage("zh-CN", {
      rows: abandonmentRefundRows(true),
      totals: ZERO_TOTALS,
    });

    // 普通退款行（来源 SECURED、通用 Refund memo）先定位到且唯一。
    expect(
      html.split("<tr").filter((c) => c.includes("2027-01-03 10:03")),
    ).toHaveLength(1);
    // 它的类型格走统一的 Refund 键，不吃掉 Variation 独立键。
    expect(typeCellOf(html, "2027-01-03 10:03")).toBe("退款 · 工单价格");
    // Variation 三行仍是独立文案。
    expect(typeCellOf(html, "2027-01-03 10:00")).toBe("Variation 退款");
    expect(typeCellOf(html, "2027-01-03 10:01")).toBe(
      "Variation 平台服务费退款",
    );
    expect(typeCellOf(html, "2027-01-03 10:02")).toBe(
      "Variation 支付手续费退款",
    );
  });

  it("en：same-page normal Job Price refund row still shows Refund · Job Price, Variation rows unchanged (regression)", () => {
    const html = renderPage("en", {
      rows: abandonmentRefundRows(true),
      totals: ZERO_TOTALS,
    });

    expect(
      html.split("<tr").filter((c) => c.includes("2027-01-03 10:03")),
    ).toHaveLength(1);
    expect(typeCellOf(html, "2027-01-03 10:03")).toBe("Refund · Job Price");
    expect(typeCellOf(html, "2027-01-03 10:00")).toBe("Variation refund");
    expect(typeCellOf(html, "2027-01-03 10:01")).toBe(
      "Variation Service Fee refund",
    );
    expect(typeCellOf(html, "2027-01-03 10:02")).toBe(
      "Variation Payment Fee refund",
    );
  });

  it("zh-CN：合计 heading 旁有 净额 标注（heading 外面），heading 可访问名仍是 合计", () => {
    const html = renderPage("zh-CN", {
      rows: abandonmentRefundRows(),
      totals: ZERO_TOTALS,
    });

    // 标注紧挨 heading 之后、heading 元素外面（7 处 e2e 按
    // getByRole("heading", { name: "合计", exact: true }) 定位）。
    expect(html).toMatch(/<h2[^>]*>合计<\/h2><span[^>]*>净额<\/span>/);
    // heading 本身不含「净额」：可访问名不变。
    expect(html).not.toMatch(/<h2[^>]*>[^<]*净额/);
  });

  it("en：Net label next to the Totals heading (outside it), heading name unchanged", () => {
    const html = renderPage("en", {
      rows: abandonmentRefundRows(),
      totals: ZERO_TOTALS,
    });

    expect(html).toMatch(/<h2[^>]*>Totals<\/h2><span[^>]*>Net<\/span>/);
    expect(html).not.toMatch(/<h2[^>]*>[^<]*Net/);
  });
});

describe("/operator/jobs/:jobId/ledger 渲染：差额已在网关外退回（LEDG-022，#3661）", () => {
  // 行数据与合计直接取 jobLedgerRows 的输出（同 #3660 describe）：抵扣
  // 口径或状态格分支改动时这里也会变红；合计按 #3716 的口径（抵扣部分
  // 从 Refund shortfall 移进 Refunded outside platform）。一条 NZ$120 单
  // 的价格退款行：网关退了 119、差额 1，网关外退回事件抵扣（参数给事件
  // 金额）。
  function offsetShortfallFixtures(externalCents: number): {
    rows: RowData[];
    totals: JobLedgerTotals;
  } {
    const entries: LedgerEntry[] = [
      {
        id: "x-price",
        at: new Date("2027-01-02T10:00:00Z"),
        from: "SECURED:job-1",
        to: "REQUESTER:r-1",
        amount: 12000,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      },
    ];
    const outcomes = {
      refunds: [
        {
          ledgerEntryId: "x-price",
          jobId: "job-1",
          paymentIntentId: "pi_e",
          amount: 11900,
          reference: "re_pf_render",
        },
      ],
      shortfalls: [
        {
          ledgerEntryId: "x-price",
          jobId: "job-1",
          paymentIntentId: "pi_e",
          entryAmount: 12000,
          refundedAmount: 11900,
          shortfall: 100,
        },
      ],
      parts: [],
      offlineTransfers: [],
    };
    const externalByIntent = externalRefundsByIntent(
      [
        {
          refundId: "re_ext_render",
          paymentIntentId: "pi_e",
          amount: externalCents,
          origin: "external",
          status: "succeeded",
          recordedAt: new Date("2027-01-03T10:00:00Z"),
          updatedAt: new Date("2027-01-03T10:00:00Z"),
        },
      ],
      outcomes,
    );
    const { rows, totals } = jobLedgerRows(
      "job-1",
      entries,
      outcomes,
      [],
      new Set(),
      new Set(),
      externalByIntent,
    );
    return {
      rows: rows.map(({ at: _at, ...row }) => ({
        ...row,
        atText: "2027-01-02 10:00",
      })),
      totals,
    };
  }

  it("zh-CN 全额抵扣：状态格是 已在网关外退回，不出现 差额 / 未自动退回", () => {
    const { rows, totals } = offsetShortfallFixtures(100);
    const html = renderPage("zh-CN", { rows, totals });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("已在网关外退回");
    // 全额抵扣后不再显示差额文案（Browser check：不出现「差额」）。
    expect(cell).not.toContain("差额");
    expect(cell).not.toContain("未自动退回");
  });

  it("en 全额抵扣：status cell is Refunded outside the gateway, no shortfall wording", () => {
    const { rows, totals } = offsetShortfallFixtures(100);
    const html = renderPage("en", { rows, totals });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("Refunded outside the gateway");
    expect(cell).not.toContain("shortfall");
    expect(cell).not.toContain("Refunded ·");
  });

  it("zh-CN 部分抵扣：状态格三段 已退 · 已在网关外退回 · 差额，金额各段可对上", () => {
    const { rows, totals } = offsetShortfallFixtures(40);
    const html = renderPage("zh-CN", { rows, totals });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("已退 NZ$119.00");
    expect(cell).toContain("已在网关外退回 NZ$0.40");
    expect(cell).toContain("差额 NZ$0.60");
  });

  it("en 部分抵扣：three segments refunded · refunded outside the gateway · shortfall", () => {
    const { rows, totals } = offsetShortfallFixtures(40);
    const html = renderPage("en", { rows, totals });

    const cell = statusCellOf(html, "2027-01-02 10:00");
    expect(cell).toContain("NZ$119.00 refunded");
    expect(cell).toContain("NZ$0.40 refunded outside the gateway");
    expect(cell).toContain("shortfall NZ$0.60");
  });

  // AC2（#3716）：订单 120.00 / 6.00 / 3.70、网关外退 50.00 抵完三条
  // 差额的 Totals 卡：网关外已退单列一行，Refund shortfall 不出现。行与
  // 合计同出 jobLedgerRows（差额 4030 / 600 / 370，平台实退 7970），按
  // 行序抵扣完。
  function acOffsetFixtures(externalCents: number): {
    rows: RowData[];
    totals: JobLedgerTotals;
  } {
    const entries: LedgerEntry[] = [
      {
        id: "ac-price",
        at: new Date("2027-01-02T10:00:00Z"),
        from: "SECURED:job-1",
        to: "REQUESTER:r-1",
        amount: 12000,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      },
      {
        id: "ac-fee",
        at: new Date("2027-01-02T10:01:00Z"),
        from: "FEE",
        to: "REQUESTER:r-1",
        amount: 600,
        jobId: "job-1",
        memo: "Refund Service Fee",
      },
      {
        id: "ac-payfee",
        at: new Date("2027-01-02T10:02:00Z"),
        from: "PAYMENT_FEE",
        to: "REQUESTER:r-1",
        amount: 370,
        jobId: "job-1",
        memo: "Refund Payment Fee",
      },
    ];
    const outcomes = {
      refunds: [
        {
          ledgerEntryId: "ac-price",
          jobId: "job-1",
          paymentIntentId: "pi_ac",
          amount: 7970,
          reference: "re_pf_ac",
        },
      ],
      shortfalls: [
        {
          ledgerEntryId: "ac-price",
          jobId: "job-1",
          paymentIntentId: "pi_ac",
          entryAmount: 12000,
          refundedAmount: 7970,
          shortfall: 4030,
        },
        {
          ledgerEntryId: "ac-fee",
          jobId: "job-1",
          paymentIntentId: "pi_ac",
          entryAmount: 600,
          refundedAmount: 0,
          shortfall: 600,
        },
        {
          ledgerEntryId: "ac-payfee",
          jobId: "job-1",
          paymentIntentId: "pi_ac",
          entryAmount: 370,
          refundedAmount: 0,
          shortfall: 370,
        },
      ],
      parts: [],
      offlineTransfers: [],
    };
    const externalByIntent = externalRefundsByIntent(
      [
        {
          refundId: "re_ext_ac",
          paymentIntentId: "pi_ac",
          amount: externalCents,
          origin: "external",
          status: "succeeded",
          recordedAt: new Date("2027-01-03T10:00:00Z"),
          updatedAt: new Date("2027-01-03T10:00:00Z"),
        },
      ],
      outcomes,
    );
    const { rows, totals } = jobLedgerRows(
      "job-1",
      entries,
      outcomes,
      [],
      new Set(),
      new Set(),
      externalByIntent,
    );
    const atTexts: Record<string, string> = {
      "ac-price": "2027-01-02 10:00",
      "ac-fee": "2027-01-02 10:01",
      "ac-payfee": "2027-01-02 10:02",
    };
    return {
      rows: rows.map(({ at: _at, ...row }) => ({
        ...row,
        atText: atTexts[row.id] ?? "2027-01-02 10:00",
      })),
      totals,
    };
  }

  /** 合计卡（dl 全页唯一）。 */
  function totalsDl(html: string): string {
    expect(html.match(/<dl/g) ?? []).toHaveLength(1);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).not.toBe("");
    return dl;
  }

  it("zh-CN 全额抵扣：合计有 网关外已退 50.00 一行，未自动退回 行不出现", () => {
    const { rows, totals } = acOffsetFixtures(5000);
    // 夹具先自证：totals 是 #3716 口径（抵扣部分已移出 shortfall）。
    expect(totals.refundedOutsidePlatformCents).toBe(5000);
    expect(totals.refundShortfallCents).toBe(0);
    expect(totals.refundedCents).toBe(7970);
    const html = renderPage("zh-CN", { rows, totals });

    const dl = totalsDl(html);
    // 按元素断言：该行存在且唯一，金额 50.00 跟在同一行里。
    expect(dl.match(/<dt[^>]*>网关外已退<\/dt>/g) ?? []).toHaveLength(1);
    expect(dl).toMatch(/网关外已退[\s\S]*?NZ\$50\.00/);
    expect(dl).not.toContain("未自动退回");
    // Refunded 仍只算平台实退 79.70（不含网关外部分）。
    expect(dl).toMatch(/退款合计[\s\S]*?NZ\$79\.70/);
  });

  it("en 全额抵扣：totals have one Refunded outside platform row of 50.00, no Refund shortfall row", () => {
    const { rows, totals } = acOffsetFixtures(5000);
    const html = renderPage("en", { rows, totals });

    const dl = totalsDl(html);
    expect(
      dl.match(/<dt[^>]*>Refunded outside platform<\/dt>/g) ?? [],
    ).toHaveLength(1);
    expect(dl).toMatch(/Refunded outside platform[\s\S]*?NZ\$50\.00/);
    expect(dl).not.toMatch(/<dt[^>]*>Refund shortfall<\/dt>/);
    expect(dl).toMatch(/Refunded to requester[\s\S]*?NZ\$79\.70/);
  });

  it("zh-CN 网关外只有 30.00：网关外已退 30.00 与未自动退回 20.00 两行都在", () => {
    const { rows, totals } = acOffsetFixtures(3000);
    expect(totals.refundedOutsidePlatformCents).toBe(3000);
    expect(totals.refundShortfallCents).toBe(2000);
    const html = renderPage("zh-CN", { rows, totals });

    const dl = totalsDl(html);
    expect(dl.match(/<dt[^>]*>网关外已退<\/dt>/g) ?? []).toHaveLength(1);
    expect(dl).toMatch(/网关外已退[\s\S]*?NZ\$30\.00/);
    expect(dl.match(/<dt[^>]*>未自动退回<\/dt>/g) ?? []).toHaveLength(1);
    expect(dl).toMatch(/未自动退回[\s\S]*?NZ\$20\.00/);
  });
});
