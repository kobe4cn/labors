// 工单详情页的渲染测试（#143）：标题、描述、状态徽章文字、时间窗口都在，
// PriceBreakdown 里 Job 价格、Service Fee、合计三个金额分开出现（ADR 0004
// 价格透明：分两行、合计单独一行）。写法照 app/routes/requester.jobs.render.
// test.tsx（createRoutesStub + 两层 hydrationData + renderToStaticMarkup 查串）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import RequesterLayout from "./requester";
import RequesterJobDetailPage from "./requester.jobs.$jobId";
import type { Lang } from "../i18n";
import type { BadgeStatus } from "../ui/status-badge";

// 与 requester.jobs.$jobId.tsx loader 下发的结构一致（timeWindow 已格式化）。
const DETAIL = {
  title: "Garden tidy-up",
  description: { text: "Mow the lawn", lang: "en" },
  status: "open" as BadgeStatus,
  timeWindowText: "9 Jan 2027, 9:00 am – 11:00 am",
  jobPriceCents: 12000,
  serviceFeeCents: 900,
};

function renderDetail(
  loaderData: typeof DETAIL,
  lang: Lang = "en",
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/requester",
      path: "/requester",
      Component: RequesterLayout,
      children: [
        {
          id: "routes/requester.jobs.$jobId",
          path: "jobs/:jobId",
          Component: RequesterJobDetailPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/requester/jobs/job-1"]}
      hydrationData={{
        loaderData: {
          "routes/requester": { lang },
          "routes/requester.jobs.$jobId": { lang, ...loaderData },
        },
      }}
    />,
  );
}

describe("/requester/jobs/:jobId 渲染（en）", () => {
  it("标题、描述、状态徽章文字、时间窗口都显示", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Mow the lawn");
    // StatusBadge 的文字（common.status.open）。
    expect(html).toContain("Open");
    expect(html).toContain("9 Jan 2027, 9:00 am – 11:00 am");
    expect(html).toContain("Time Window");
  });

  it("价格明细：Job 价格、Service Fee、合计三个金额分开出现", () => {
    const html = renderDetail(DETAIL);

    // PriceBreakdown 的三个标签（common.term.* / common.price.total）。
    expect(html).toContain("Job price");
    expect(html).toContain("Service Fee");
    expect(html).toContain("Total due");
    // 三个金额各出现一次：12000 / 900 / 12900（合计单独一行）。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$129\.00/g)).toHaveLength(1);
  });

  it("返回列表链接指向 /requester/jobs", () => {
    const html = renderDetail(DETAIL);

    expect(html).toContain('href="/requester/jobs"');
    expect(html).toContain("Back to my jobs");
  });

  it("状态用 Assignment 的文案（common.status.grabbed）", () => {
    const html = renderDetail({ ...DETAIL, status: "grabbed" });

    expect(html).toContain("Grabbed");
  });
});

describe("/requester/jobs/:jobId 渲染（zh-CN）", () => {
  it("中文文案与三个金额分开显示", () => {
    const html = renderDetail(DETAIL, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("工单描述");
    expect(html).toContain("时间窗口");
    expect(html).toContain("可抢");
    expect(html).toContain("工单价格");
    expect(html).toContain("平台服务费");
    expect(html).toContain("合计应付");
    expect(html).toContain("返回我的工单");
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(1);
    expect(html.match(/NZ\$129\.00/g)).toHaveLength(1);
  });
});
