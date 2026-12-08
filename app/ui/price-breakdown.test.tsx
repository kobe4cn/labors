// PriceBreakdown 渲染测试（ADR 0004 价格透明）：Job 价格与 Service Fee 分行展示，
// Requester 有加粗合计行、Worker 只看到 Job 价格（他的到手金额）。
// 注意：本文件在 no-raw-colors 守卫的扫描范围内，不能出现裸 hex / Tailwind 原色类字面量。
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
