// /operator/jobs 渲染测试（#1057 部分 1）：zh-CN 的 open 筛选按钮与同一行
// 状态徽章一致用「可抢」；工人列表头不再中英拼接；Category 按约定当
// 术语表专有词保留英文。en 侧断言三个词都没被顺带改掉。写法照
// app/routes/requester.jobs.render.test.tsx（createRoutesStub + hydrationData），
// 布局与页面两层一起挂进 stub，顺带验证外壳的导航接线。
// #1059：表格/卡片切换断点改 xl（1280px）——1024 宽（有侧栏）时表格
// 放不下，改显卡片；其他 Operator 页面不动。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorLayout from "./operator";
import OperatorJobsPage from "./operator.jobs";
import type { Lang } from "../i18n";
import type { JobStatus } from "../core/ports";
import type { OperatorJobFilter } from "../operator/job-rows";

// 与 operator.jobs.tsx loader 下发的行结构一致（Category、地点、时间窗、
// 价格都已在服务端拼好）。
const ROWS: Array<{
  id: string;
  title: string;
  category: string;
  location: string;
  timeWindow: string;
  price: string;
  status: JobStatus;
  hasWorker: boolean;
}> = [
  {
    id: "job-1",
    title: "Garden tidy-up",
    category: "Gardening",
    location: "Mount Eden, Auckland",
    timeWindow: "9 Jan 2027, 9:00 am – 11:00 am",
    price: "NZ$120.00",
    status: "open",
    hasWorker: false,
  },
];

function renderJobs(
  rows: typeof ROWS,
  lang: Lang = "en",
  filter: OperatorJobFilter = "all",
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator",
      path: "/operator",
      Component: OperatorLayout,
      children: [
        {
          id: "routes/operator.jobs",
          path: "jobs",
          Component: OperatorJobsPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/jobs"]}
      hydrationData={{
        loaderData: {
          "routes/operator": { lang, userId: "user-1", isFinance: false },
          "routes/operator.jobs": { lang, filter, rows },
        },
      }}
    />,
  );
}

describe("/operator/jobs 渲染（zh-CN）", () => {
  it("筛选按钮：全部 / 可抢 / 进行中——open 与状态徽章同词（#1057）", () => {
    const html = renderJobs(ROWS, "zh-CN");

    // 三个筛选按钮（operator.jobs.filter.*）。「可抢」同时出现在 open 行
    // 的状态徽章里（common.status.open），按链接 href 锁定筛选按钮本身。
    expect(html).toMatch(/href="\/operator\/jobs"[^>]*>全部<\/a>/);
    expect(html).toMatch(/href="\/operator\/jobs\?status=open"[^>]*>可抢<\/a>/);
    expect(html).toMatch(/href="\/operator\/jobs\?status=inProgress"[^>]*>进行中<\/a>/);
    // 旧的筛选按钮文案「待确认」整个页面都不再出现。
    expect(html).not.toContain("待确认");
  });

  it("工人列表头是「工人」：不再与中文拼接（#1057）", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).not.toContain("接单 Worker");
    // PC 表头一个 <th>、手机卡片标签一个 <span>，文本节点都恰好是工人；
    // 外壳侧栏的「工人」导航项（#1940，operator.workers.title）再占一个。
    expect(html.match(/>工人</g)).toHaveLength(3);
    expect(html).toMatch(/href="\/operator\/workers"[^>]*>[\s\S]*?>工人</);
  });

  it("价格列表头是「工单价格」（#1170）", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).toContain(">工单价格<");
    expect(html).not.toContain("Job 价格");
  });

  it("Category 列表头保留英文 Category（zh-CN 惯例：术语表专有词）", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).toContain(">Category</th>");
  });
});

describe("/operator/jobs 渲染（en）", () => {
  it("en 文案不变：Open / Worker / Category（#1057）", () => {
    const html = renderJobs(ROWS);

    // 筛选按钮（operator.jobs.filter.open）；状态徽章也叫 Open，按 href 锁定按钮。
    expect(html).toMatch(/href="\/operator\/jobs\?status=open"[^>]*>Open<\/a>/);
    // 表头（operator.jobs.column.worker / .category）。
    expect(html).toContain(">Worker</th>");
    expect(html).toContain(">Category</th>");
  });
});

describe("/operator/jobs 渲染（表格/卡片切换断点，#1059）", () => {
  it("小于 1280（含 1024 宽有侧栏）用卡片列表，xl（1280）起才显示表格", () => {
    const html = renderJobs(ROWS);

    // 表格容器 hidden xl:block；卡片列表 xl:hidden。
    expect(html).toContain("hidden xl:block");
    expect(html).toMatch(/<ul[^>]*class="[^"]*xl:hidden/);
    // 防新旧前缀并存：页面里不再出现 md 前缀的切换 class（外壳只有
    // md:px-6 / md:p-6 这类间距类，不会误伤）。
    expect(html).not.toContain("md:hidden");
    expect(html).not.toContain("md:block");
  });
});
