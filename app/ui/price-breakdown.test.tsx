// PriceBreakdown 渲染测试（ADR 0004 价格透明）：Job 价格与 Service Fee 分行展示，
// Requester 有加粗合计行、Worker 只看到 Job 价格（他的到手金额）。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { formatNzd } from "../i18n/money";
import { PriceBreakdown } from "./price-breakdown";

const LABELS = {
  jobPrice: "Job price",
  serviceFee: "Service Fee",
  total: "Total due",
};

const JOB_PRICE_CENTS = 85000;
const SERVICE_FEE_CENTS = 8500;
// 支付手续费（#2993）：取一个与价格、Service Fee 都不同的值，行金额、
// 行顺序与三项合计都断言得出来。
const PAYMENT_FEE_CENTS = 2345;

describe("PriceBreakdown requester 版", () => {
  it("Job 价格、Service Fee、合计三行都在，金额走 formatNzd", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="requester"
        jobPriceCents={JOB_PRICE_CENTS}
        serviceFeeCents={SERVICE_FEE_CENTS}
        labels={LABELS}
        lang="en"
      />,
    );

    expect(html).toContain(LABELS.jobPrice);
    expect(html).toContain(formatNzd(JOB_PRICE_CENTS, "en"));
    expect(html).toContain(LABELS.serviceFee);
    expect(html).toContain(formatNzd(SERVICE_FEE_CENTS, "en"));
    expect(html).toContain(LABELS.total);
  });

  it("合计 = Job 价格 + Service Fee（组件内不计算 Service Fee，只做加总）", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="requester"
        jobPriceCents={JOB_PRICE_CENTS}
        serviceFeeCents={SERVICE_FEE_CENTS}
        labels={LABELS}
        lang="en"
      />,
    );

    expect(html).toContain(
      formatNzd(JOB_PRICE_CENTS + SERVICE_FEE_CENTS, "en"),
    );
  });

  it("合计行加粗，上方有 border-t-2 border-foreground 分隔", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="requester"
        jobPriceCents={JOB_PRICE_CENTS}
        serviceFeeCents={SERVICE_FEE_CENTS}
        labels={LABELS}
        lang="en"
      />,
    );

    expect(html).toContain("border-t-2");
    expect(html).toContain("border-foreground");
    expect(html).toContain("font-semibold");
  });
});

// 支付手续费行（#2993，ADR 0033 §6）：paymentFeeCents > 0 时在 Service Fee
// 行之后显示一行并计入合计；不传或为 0（旧快照、平台承担）不显示、合计
// 仍是两项之和。labels.paymentFee 是可选键，只有显示这一行的调用方传。
describe("PriceBreakdown requester 版支付手续费行（#2993）", () => {
  const LABELS_WITH_FEE = { ...LABELS, paymentFee: "Payment Fee" };

  it("paymentFeeCents > 0：Service Fee 行之后多一行 Payment Fee，合计是三项之和", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="requester"
        jobPriceCents={JOB_PRICE_CENTS}
        serviceFeeCents={SERVICE_FEE_CENTS}
        paymentFeeCents={PAYMENT_FEE_CENTS}
        labels={LABELS_WITH_FEE}
        lang="en"
      />,
    );

    // 行存在（label 与金额都在输出里），且金额行在 Service Fee 金额行之后。
    expect(html).toContain("Payment Fee");
    expect(html).toContain(formatNzd(PAYMENT_FEE_CENTS, "en"));
    expect(html.indexOf(formatNzd(SERVICE_FEE_CENTS, "en"))).toBeLessThan(
      html.indexOf(formatNzd(PAYMENT_FEE_CENTS, "en")),
    );
    // 合计 = Job 价格 + Service Fee + 支付手续费（#2958 的三项合计）。
    expect(html).toContain(
      formatNzd(JOB_PRICE_CENTS + SERVICE_FEE_CENTS + PAYMENT_FEE_CENTS, "en"),
    );
  });

  it("不传 paymentFeeCents：没有 Payment Fee 行，合计仍是两项之和", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="requester"
        jobPriceCents={JOB_PRICE_CENTS}
        serviceFeeCents={SERVICE_FEE_CENTS}
        labels={LABELS_WITH_FEE}
        lang="en"
      />,
    );

    expect(html).not.toContain("Payment Fee");
    expect(html).not.toContain(formatNzd(PAYMENT_FEE_CENTS, "en"));
    expect(html).toContain(
      formatNzd(JOB_PRICE_CENTS + SERVICE_FEE_CENTS, "en"),
    );
  });

  it("paymentFeeCents = 0（旧快照、平台承担）：同样没有 Payment Fee 行，合计两项之和", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="requester"
        jobPriceCents={JOB_PRICE_CENTS}
        serviceFeeCents={SERVICE_FEE_CENTS}
        paymentFeeCents={0}
        labels={LABELS_WITH_FEE}
        lang="en"
      />,
    );

    expect(html).not.toContain("Payment Fee");
    expect(html).toContain(
      formatNzd(JOB_PRICE_CENTS + SERVICE_FEE_CENTS, "en"),
    );
  });

  it("worker 版传了 paymentFeeCents 也不显示（Worker 只看到 Job 价格）", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="worker"
        jobPriceCents={JOB_PRICE_CENTS}
        paymentFeeCents={PAYMENT_FEE_CENTS}
        labels={LABELS_WITH_FEE}
        lang="en"
      />,
    );

    expect(html).toContain(LABELS.jobPrice);
    expect(html).not.toContain("Payment Fee");
    expect(html).not.toContain(formatNzd(PAYMENT_FEE_CENTS, "en"));
    expect(html).not.toContain(LABELS.total);
  });
});

// 未选 Category（PAY-013）：传 serviceFeePending 时 Service Fee 与合计行
// 显示待计算文案、不显示金额、没有 Payment Fee 行——合计待计算是议题
// #3405 验收标准写明的；不传时与现状一致（金额照旧）。
describe("PriceBreakdown requester 版未选 Category（#3405）", () => {
  const PENDING_TEXT = "Calculated after choosing a Category";
  const LABELS_WITH_FEE = { ...LABELS, paymentFee: "Payment Fee" };

  it("传 serviceFeePending（paymentFeeCents > 0）：Service Fee 行与合计行都显示待计算文案，没有 Payment Fee 行与金额", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="requester"
        jobPriceCents={JOB_PRICE_CENTS}
        serviceFeeCents={SERVICE_FEE_CENTS}
        paymentFeeCents={PAYMENT_FEE_CENTS}
        serviceFeePending={PENDING_TEXT}
        labels={LABELS_WITH_FEE}
        lang="en"
      />,
    );

    // Job 价格行照旧是金额。
    expect(html).toContain(formatNzd(JOB_PRICE_CENTS, "en"));
    // 待计算文案在 Service Fee 行与合计行各出现一次。
    expect(html.split(PENDING_TEXT)).toHaveLength(3);
    // 文案不走 Money 的 tabular-nums 结构（text-muted-foreground 纯文字）。
    expect(
      html.match(
        new RegExp(
          `<span class="text-right text-muted-foreground">${PENDING_TEXT}</span>`,
          "g",
        ),
      ) ?? [],
    ).toHaveLength(2);
    // 没有金额：Service Fee、支付手续费、三项合计都不出现。
    expect(html).not.toContain(formatNzd(SERVICE_FEE_CENTS, "en"));
    expect(html).not.toContain(formatNzd(PAYMENT_FEE_CENTS, "en"));
    expect(html).not.toContain(
      formatNzd(JOB_PRICE_CENTS + SERVICE_FEE_CENTS + PAYMENT_FEE_CENTS, "en"),
    );
    // 文案较长：两个标签不折行（shrink-0），手机宽度下只让文案换行。
    expect(html).toContain(
      `<span class="shrink-0 text-muted-foreground">${LABELS.serviceFee}</span>`,
    );
    expect(html).toContain(`<span class="shrink-0">${LABELS.total}</span>`);
    // Payment Fee 行（label）不渲染。
    expect(html).not.toContain("Payment Fee");
  });

  it("不传 serviceFeePending：照旧显示 Service Fee、Payment Fee 与合计金额", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="requester"
        jobPriceCents={JOB_PRICE_CENTS}
        serviceFeeCents={SERVICE_FEE_CENTS}
        paymentFeeCents={PAYMENT_FEE_CENTS}
        labels={LABELS_WITH_FEE}
        lang="en"
      />,
    );

    expect(html).not.toContain(PENDING_TEXT);
    // 合计标签不带 shrink-0 等 pending 专用 class，输出与改动前一致。
    expect(html).toContain(`<span>${LABELS.total}</span>`);
    expect(html).toContain(formatNzd(SERVICE_FEE_CENTS, "en"));
    expect(html).toContain(formatNzd(PAYMENT_FEE_CENTS, "en"));
    expect(html).toContain(
      formatNzd(JOB_PRICE_CENTS + SERVICE_FEE_CENTS + PAYMENT_FEE_CENTS, "en"),
    );
  });
});

describe("PriceBreakdown worker 版", () => {
  it("只显示 Job 价格一行，不出现 Service Fee 与合计", () => {
    const html = renderToStaticMarkup(
      <PriceBreakdown
        audience="worker"
        jobPriceCents={JOB_PRICE_CENTS}
        labels={LABELS}
        lang="en"
      />,
    );

    expect(html).toContain(LABELS.jobPrice);
    expect(html).toContain(formatNzd(JOB_PRICE_CENTS, "en"));
    expect(html).not.toContain(LABELS.serviceFee);
    expect(html).not.toContain(LABELS.total);
    expect(html).not.toContain("border-t-2");
  });
});
