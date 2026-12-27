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
import type { Lang } from "../i18n";
import type {
  JobLedgerRefundStatus,
  JobLedgerRow,
  JobLedgerTotals,
} from "../operator/job-ledger";

const ROUTE_ID = "routes/operator.jobs.$jobId.ledger";

type RowData = Omit<JobLedgerRow, "at"> & { atText: string };

function renderPage(
  lang: Lang,
  data: { rows: RowData[]; totals: JobLedgerTotals },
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
      refund: null,
      payout: null,
      atText: "2027-01-01 10:00",
    },
  ];
}

const ZERO_TOTALS: JobLedgerTotals = {
  collectedCents: 0,
  refundedCents: 0,
  refundFailedCents: 0,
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
      refund,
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
  };
  const mixedFailed: JobLedgerRefundStatus = {
    state: "failed",
    refundedCents: 7000,
    processingCents: 0,
    notAutoRefundedCents: 0,
    failedCents: 5000,
    offlineTransferCents: 0,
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
      refund: null,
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
      refund: null,
      payout: null,
      atText: "2027-01-01 10:01",
    },
    {
      id: "pf-refund",
      typeKey: "paymentFee",
      rawMemo: null,
      amountCents: 440,
      fromKind: "paymentFee",
      toKind: "requester",
      refund: {
        state: "awaitingDispatch",
        refundedCents: 0,
        processingCents: 440,
        notAutoRefundedCents: 0,
        failedCents: 0,
        offlineTransferCents: 0,
      },
      payout: null,
      atText: "2027-01-02 10:00",
    },
  ];
  const totals: JobLedgerTotals = {
    // 收款合计 = 发单方实付三项之和（#3003）：价格 12000 + Variation 2000
    // + 服务费 600 + 手续费 440 = 15040。
    collectedCents: 15040,
    refundedCents: 440,
    refundFailedCents: 0,
    paidToWorkerCents: 0,
    serviceFeeCents: 600,
    paymentFeeCents: 440,
  };

  it("zh-CN：类型列显示 支付手续费，合计区有 支付手续费合计 与金额", () => {
    const html = renderPage("zh-CN", { rows, totals });

    // 类型列按元素断言：三行（两笔收款 + 一笔退款）都是「支付手续费」，
    // 方向列的「支付手续费 → 发单方」不算类型列。
    const typeCells = html.match(/<td[^>]*>支付手续费<\/td>/g) ?? [];
    expect(typeCells).toHaveLength(3);
    // 退款行的方向：支付手续费 → 发单方（读作支付手续费的退款）。
    expect(html).toContain("支付手续费 → 发单方");
    // 合计区：dt 是「支付手续费合计」，同一格里金额 NZ$4.40（370 + 70）。
    expect(html).toMatch(/<dt[^>]*>支付手续费合计<\/dt>/);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/支付手续费合计[\s\S]*?NZ\$4\.40/);
    // 已收款合计是发单方实付三项之和（夹具合计 15040 分 = NZ$150.40，
    // 其中含两笔支付手续费 440 与服务费 600）。
    expect(dl).toMatch(/收款合计[\s\S]*?NZ\$150\.40/);
    // 退款合计包含 Refund Payment Fee 这一笔。
    expect(dl).toMatch(/退款合计[\s\S]*?NZ\$4\.40/);
  });

  it("en：类型列显示 Payment fee，合计区有 Payment fee 与金额", () => {
    const html = renderPage("en", { rows, totals });

    const typeCells = html.match(/<td[^>]*>Payment fee<\/td>/g) ?? [];
    expect(typeCells).toHaveLength(3);
    expect(html).toContain("Payment fee → Requester");
    expect(html).toMatch(/<dt[^>]*>Payment fee<\/dt>/);
    const dl = html.match(/<dl[\s\S]*?<\/dl>/)?.[0] ?? "";
    expect(dl).toMatch(/Payment fee[\s\S]*?NZ\$4\.40/);
    expect(dl).toMatch(/Collected[\s\S]*?NZ\$150\.40/);
    expect(dl).toMatch(/Refunded to requester[\s\S]*?NZ\$4\.40/);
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
    },
    "lf-1",
  );
  const failedTotals: JobLedgerTotals = {
    collectedCents: 14400,
    refundedCents: 0,
    refundFailedCents: 12000,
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
  };
  // 拆分一成一败后登记：网关已退的 7000 与登记的 5000 分开。
  const mixedTransferred: JobLedgerRefundStatus = {
    state: "offlineTransfer",
    refundedCents: 7000,
    processingCents: 0,
    notAutoRefundedCents: 0,
    failedCents: 0,
    offlineTransferCents: 5000,
  };
  // 登记后失败合计归 0、金额计入退款合计（LEDG-005 + #3189）。
  const transferredTotals: JobLedgerTotals = {
    collectedCents: 14400,
    refundedCents: 12000,
    refundFailedCents: 0,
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
