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
// 价格都已在服务端拼好）；status 带 Dispute 口径的两个值（#3654）。
const ROWS: Array<{
  id: string;
  title: string;
  category: string;
  location: string;
  timeWindow: string;
  price: string;
  status: JobStatus | "disputed" | "disputeResolved";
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
  pageState?: { page: number; total: number; pageSize: number },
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
          "routes/operator.jobs": {
            lang,
            filter,
            rows,
            page: pageState?.page ?? 1,
            total: pageState?.total ?? rows.length,
            pageSize: pageState?.pageSize ?? 50,
          },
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

// #3654：disputed 行的卡片状态徽章不再显示 Grabbed——未结案 Dispute 中、
// 已结案已结案，按行（卡片 <li>）逐个断言，不整页搜词（「可抢」还会
// 出现在筛选按钮上）。
describe("/operator/jobs 渲染（Dispute 结案徽章，#3654）", () => {
  const DISPUTED_ROWS: typeof ROWS = [
    {
      ...ROWS[0]!,
      id: "job-disputed",
      title: "Disputed job",
      status: "disputed",
    },
    {
      ...ROWS[0]!,
      id: "job-resolved",
      title: "Resolved job",
      status: "disputeResolved",
    },
  ];

  /** 按卡片 <li> 切开，返回含指定标题的那张卡片。 */
  function cardOf(html: string, title: string): string {
    const cards = html.split("<li").slice(1);
    expect(cards).toHaveLength(DISPUTED_ROWS.length);
    const card = cards.find((segment) => segment.includes(title));
    expect(card).toBeDefined();
    return card!;
  }

  it("zh-CN：disputed 行徽章 Dispute 中、已结案行已结案，不再是可抢/Grabbed", () => {
    const html = renderJobs(DISPUTED_ROWS, "zh-CN");

    expect(cardOf(html, "Disputed job")).toContain("Dispute 中");
    expect(cardOf(html, "Resolved job")).toContain("已结案");
    // 两张卡片里都不再出现 Job 停留状态的可抢（Grabbed）徽章。
    expect(cardOf(html, "Disputed job")).not.toContain("可抢");
    expect(cardOf(html, "Resolved job")).not.toContain("可抢");
  });

  it("en：disputed 行徽章 In dispute、已结案行 Resolved，不再是 Grabbed", () => {
    const html = renderJobs(DISPUTED_ROWS, "en");

    expect(cardOf(html, "Disputed job")).toContain("In dispute");
    expect(cardOf(html, "Resolved job")).toContain("Resolved");
    expect(cardOf(html, "Disputed job")).not.toContain("Grabbed");
    expect(cardOf(html, "Resolved job")).not.toContain("Grabbed");
  });
});

describe("/operator/jobs 渲染（?page= 分页，STR-015 2/2）", () => {
  const PAGE_2 = { page: 2, total: 120, pageSize: 50 };

  it("第 2 页：Pager 显示页码与总数，翻页链接保留 status、page=1 不写进 URL", () => {
    const html = renderJobs(ROWS, "zh-CN", "open", PAGE_2);

    // 摘要（common.pager.summary）：页码与总数可读。
    expect(html).toContain("第 2 / 3 页 · 共 120 条");
    // 上一页压回第 1 页时 URL 不带 page；下一页带上（href 后有 class，
    // 照既有筛选按钮的写法用 [^>]* 过）。
    expect(html).toMatch(
      /href="\/operator\/jobs\?status=open"[^>]*>上一页<\/a>/,
    );
    expect(html).toMatch(
      /href="\/operator\/jobs\?status=open&amp;page=3"[^>]*>下一页<\/a>/,
    );
    // 单页时不渲染 Pager（renderJobs 默认 total=1）：先断言空、再断言
    // 第 2 页出现了，保证上面的断言真的锁到了 Pager。
    expect(renderJobs(ROWS, "zh-CN", "open")).not.toContain("第 1 / 1 页");
    expect(html).toContain("第 2 / 3 页");
  });

  it("第 2 页的筛选链接不带 page：切换筛选回到第 1 页", () => {
    const html = renderJobs(ROWS, "zh-CN", "open", PAGE_2);

    // 三个筛选链接（第一个是 all 的 /operator/jobs）都是第 1 页的地址；
    // [^&]* 保证不被 status=open&page=3 的翻页链接误 match。
    expect(html).toMatch(/href="\/operator\/jobs"[^>]*>全部<\/a>/);
    expect(html).toMatch(
      /href="\/operator\/jobs\?status=open"[^>]*>可抢<\/a>/,
    );
    expect(html).toMatch(
      /href="\/operator\/jobs\?status=inProgress"[^>]*>进行中<\/a>/,
    );
    expect(html).not.toMatch(
      /href="\/operator\/jobs\?[^"]*page=[^"]*"[^>]*>(全部|可抢|进行中)<\/a>/,
    );
  });

  it("all 筛选下翻页链接不带 status；总数来自 loader（total=1 时无 Pager）", () => {
    const html = renderJobs(ROWS, "en", "all", PAGE_2);

    expect(html).toContain("Page 2 of 3 · 120 total");
    expect(html).toMatch(/href="\/operator\/jobs"[^>]*>Previous<\/a>/);
    expect(html).toMatch(
      /href="\/operator\/jobs\?page=3"[^>]*>Next<\/a>/,
    );
  });
});
