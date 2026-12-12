// 「我的工单」渲染测试（142）：PC 表格里 Job 价格与 Service Fee 分两列、
// 手机卡片分两行（ADR 0004）；标题链接到详情页。写法照
// app/routes/login.render.test.tsx（createRoutesStub + hydrationData），
// 布局与页面两层一起挂进 stub，顺带验证外壳的导航接线。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import RequesterLayout from "./requester";
import RequesterJobsPage from "./requester.jobs";
import type { Lang } from "../i18n";
import type { BadgeStatus } from "../ui/status-badge";

// 与 requester.jobs.tsx loader 下发的行结构一致（timeWindow 已格式化）。
const ROWS: Array<{
  id: string;
  title: string;
  status: BadgeStatus;
  timeWindow: string;
  jobPriceCents: number;
  serviceFeeCents: number;
}> = [
  {
    id: "job-1",
    title: "Garden tidy-up",
    status: "open",
    timeWindow: "9 Jan 2027, 9:00 am – 11:00 am",
    jobPriceCents: 12000,
    serviceFeeCents: 900,
  },
];

function renderJobs(rows: typeof ROWS, lang: Lang = "en"): string {
  const Stub = createRoutesStub([
    {
      id: "routes/requester",
      path: "/requester",
      Component: RequesterLayout,
      children: [
        {
          id: "routes/requester.jobs",
          path: "jobs",
          Component: RequesterJobsPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/requester/jobs"]}
      hydrationData={{
        loaderData: {
          "routes/requester": { lang },
          "routes/requester.jobs": { lang, rows },
        },
      }}
    />,
  );
}

describe("/requester/jobs 渲染（en）", () => {
  it("PC 表格：Job 价格与 Service Fee 各一列，不合成总价", () => {
    const html = renderJobs(ROWS);

    // 两列表头都在（common.term.jobPrice / common.term.serviceFee）。
    expect(html).toContain("Job price");
    expect(html).toContain("Service Fee");
    expect(html).toContain("Time Window");
    // 两个金额分开出现：表格里各一次，手机卡片里各一次。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(2);
    // 没有把两笔钱合成一个总价 NZ$129.00。
    expect(html).not.toContain("NZ$129.00");
  });

  it("每行有标题、状态徽章与时间窗口；标题链接到详情页", () => {
    const html = renderJobs(ROWS);

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain('href="/requester/jobs/job-1"');
    // StatusBadge 的文字（common.status.open）。
    expect(html).toContain("Open");
    expect(html).toContain("9 Jan 2027, 9:00 am – 11:00 am");
  });

  it("手机宽度用卡片列表（md:hidden），PC 表格在 md: 以上显示", () => {
    const html = renderJobs(ROWS);

    // 表格容器 hidden md:block；卡片列表 md:hidden。
    expect(html).toContain("hidden md:block");
    expect(html).toContain("md:hidden");
    // 卡片列表是 ul，包在 md:hidden 的容器里。
    expect(html).toMatch(/<ul[^>]*class="[^"]*md:hidden/);
  });

  it("状态徽章用 common.status 的文字", () => {
    const html = renderJobs([
      { ...ROWS[0]!, status: "evidenceSubmitted" },
    ]);

    expect(html).toContain("Evidence submitted");
  });

  it("Grab 后取消的行显示 Cancelled 徽章（common.status.cancelled，#782）", () => {
    const html = renderJobs([{ ...ROWS[0]!, status: "cancelled" }]);

    expect(html).toContain("Cancelled");
    expect(html).not.toContain("Withdrawn");
  });
});

describe("/requester/jobs 渲染（zh-CN）", () => {
  it("中文表头与金额分开显示", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).toContain("工单价格");
    expect(html).toContain("平台服务费");
    expect(html).toContain("时间窗口");
    expect(html).toContain("我的工单");
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(2);
    expect(html.match(/NZ\$9\.00/g)).toHaveLength(2);
  });
});

describe("/requester/jobs 空状态与发布入口（AC3）", () => {
  it("没有工单时显示空状态：文案 + 去 /requester/jobs/new 的按钮，不出表格", () => {
    const html = renderJobs([], "en");

    expect(html).toContain("No jobs yet");
    expect(html).toContain("Post your first job and workers can grab it.");
    // 空状态按钮、外壳顶栏「发布工单」按钮、导航发布项（PC 顶栏 + 手机底栏，#799）都指向发布页。
    expect(html.match(/href="\/requester\/jobs\/new"/g)).toHaveLength(4);
    expect(html).not.toContain("<table");
    expect(html).not.toContain("Garden tidy-up");
  });

  it("有工单时没有空状态按钮：只剩外壳顶栏「发布工单」按钮与导航两处发布项", () => {
    const html = renderJobs(ROWS, "en");

    // 外壳顶栏「发布工单」按钮（postJobTo）+ 导航发布项（PC 顶栏 + 手机底栏，#799）。
    expect(html.match(/href="\/requester\/jobs\/new"/g)).toHaveLength(3);
  });

  it("中文空状态文案与「发布工单」入口", () => {
    const html = renderJobs([], "zh-CN");

    expect(html).toContain("还没有工单");
    expect(html).toContain("发布第一单，工人就可以抢单。");
    expect(html.match(/href="\/requester\/jobs\/new"/g)).toHaveLength(4);
  });
});
