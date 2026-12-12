// Worker 可抢列表的渲染测试（#235）：卡片显示标题、到手金额、区 / 城市
// 与时间窗口，第三行 Requester 评分（#490：平均分一位小数 + 条数，无
// 评分「暂无评分」），整张卡链接到详情页；卡片上不放抢单按钮（票面：
// 抢单只在详情页底部操作栏）。写法照 app/routes/requester.jobs.render.test.tsx
//（createRoutesStub + 两层 hydrationData + renderToStaticMarkup 查串），
// 布局与页面两层一起挂进 stub，顺带验证外壳的导航接线。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import WorkerLayout from "./worker";
import WorkerJobsPage from "./worker.jobs";
import type { Lang } from "../i18n";

// 与 worker.jobs.tsx loader 下发的行结构一致（timeWindow 已格式化）。
// 第一行有评分、第二行无评分（#490 的两种展示都覆盖）；两行都是个人
// Requester 的单（organizationName null，#748 的名称行用例单独造）。
const ROWS: Array<{
  id: string;
  title: string;
  status: "open";
  priceCents: number;
  timeWindowText: string;
  addressSuburb: string | null;
  addressCity: string | null;
  organizationName: string | null;
  requesterRating: { average: number | null; count: number };
  /** 标题按阅读者语言的译文（#808）：没有译文时没有这个键。 */
  translatedTitle?: string;
}> = [
  {
    id: "job-1",
    title: "Garden tidy-up",
    status: "open",
    priceCents: 12000,
    timeWindowText: "12 Jan 2027, 9:00 am – 11:00 am",
    addressSuburb: "Mount Eden",
    addressCity: "Auckland",
    organizationName: null,
    requesterRating: { average: 4, count: 1 },
  },
  {
    id: "job-2",
    title: "House cleaning",
    status: "open",
    priceCents: 9000,
    timeWindowText: "13 Jan 2027, 9:00 am – 11:00 am",
    addressSuburb: "Mount Eden",
    addressCity: "Auckland",
    organizationName: null,
    requesterRating: { average: null, count: 0 },
  },
];

function renderJobs(
  rows: typeof ROWS,
  lang: Lang = "en",
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/worker",
      path: "/worker",
      Component: WorkerLayout,
      children: [
        {
          id: "routes/worker.jobs",
          path: "jobs",
          Component: WorkerJobsPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/worker/jobs"]}
      hydrationData={{
        loaderData: {
          "routes/worker": { lang },
          "routes/worker.jobs": { lang, rows },
        },
      }}
    />,
  );
}

describe("/worker/jobs 渲染（en）", () => {
  it("卡片有标题、到手金额、区 / 城市与时间窗口，整卡链接到详情", () => {
    const html = renderJobs(ROWS);

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Mount Eden, Auckland");
    expect(html).toContain("12 Jan 2027, 9:00 am – 11:00 am");
    // Job 价格即 Worker 到手金额（ADR 0004），卡片上只出现这一笔钱。
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    expect(html).toContain('href="/worker/jobs/job-1"');
  });

  it("卡片第三行显示 Requester 评分：有评分显示一位小数平均分与条数，无评分显示 No ratings yet（#490）", () => {
    const html = renderJobs(ROWS);

    // 有评分（average 4、count 1）：「4.0 (1 rating(s))」——平均分一位
    // 小数（formatRating），数字与单位分开渲染，括号是 common.punct。
    expect(html).toContain("Requester rating");
    expect(html).toContain("4.0 (1 rating(s))");
    // 无评分：整句 No ratings yet（不发 0.0 或 NaN）。
    expect(html).toContain("No ratings yet");
    expect(html).not.toContain("NaN");
  });

  // #748（#15 验收标准）：Organization 名义发布的单显示 Organization
  // 名称（名称行在评分行前），不显示发布的 Member；个人单不渲染名称行。
  it("Organization 单的卡片显示名称行（评分行前）；个人单不显示（#748）", () => {
    const orgRows = [
      { ...ROWS[0], organizationName: "Kiwi Plumbing Ltd" },
      ROWS[1],
    ];
    const html = renderJobs(orgRows);

    // 名称原样显示（不加文案键），出现在第一张卡的评分行之前。
    const cardStart = html.indexOf('href="/worker/jobs/job-1"');
    const nameAt = html.indexOf("Kiwi Plumbing Ltd");
    const ratingAt = html.indexOf("Requester rating");
    expect(nameAt).toBeGreaterThan(cardStart);
    expect(nameAt).toBeLessThan(ratingAt);
    // 个人单（job-2）没有名称行：整页不出现 Organization 名称。
    const personal = renderJobs(ROWS);
    expect(personal).not.toContain("Kiwi Plumbing Ltd");
  });

  // #808：卡片标题显示译文（translatedTitle ?? title）。假译文用不包含
  // 原文子串的「花园整理」，才能断言原标题整条不出现（译文优先，查看
  // 原文入口在详情页 #807，列表不放）。
  it("行带 translatedTitle 时卡片标题显示译文，不显示原标题（#808）", () => {
    const html = renderJobs([{ ...ROWS[0], translatedTitle: "花园整理" }, ROWS[1]]);

    expect(html).toContain("花园整理");
    expect(html).not.toContain("Garden tidy-up");
    // 第二行没有译文：照常显示原标题。
    expect(html).toContain("House cleaning");
  });

  it("卡片上不放抢单按钮（抢单只在详情页）", () => {
    const html = renderJobs(ROWS);

    // 布局导航与外壳都没有 form / button，页面里出现 <form 即抢单入口。
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Grab this job");
    expect(html).not.toContain("<button");
  });
});

describe("/worker/jobs 渲染（zh-CN）", () => {
  it("中文文案与到手金额显示，卡片无抢单按钮", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).toContain("Garden tidy-up");
    expect(html).toContain("Mount Eden, Auckland");
    expect(html).toContain("12 Jan 2027, 9:00 am – 11:00 am");
    expect(html.match(/NZ\$120\.00/g)).toHaveLength(1);
    // 导航里的「抢单」与按钮文案同字，不能用它断言按钮不存在；
    // 用结构判别：没有 form / button 就没有抢单入口。
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<button");
  });

  it("评分行中文文案：发单方评分 + 平均分与条数，无评分暂无评分（#490）", () => {
    const html = renderJobs(ROWS, "zh-CN");

    expect(html).toContain("发单方评分");
    // 平均分一位小数在 zh-CN 同样是 4.0，括号用全角（common.punct）。
    expect(html).toContain("4.0（1 条评分）");
    expect(html).toContain("暂无评分");
  });
});

describe("/worker/jobs 空状态", () => {
  it("没有可抢工单时显示空状态文案，不出卡片", () => {
    const html = renderJobs([], "en");

    expect(html).toContain("No open jobs right now");
    expect(html).toContain("New jobs will appear here — check back soon.");
    expect(html).not.toContain("Garden tidy-up");
    expect(html).not.toContain('href="/worker/jobs/job-1"');
  });

  it("中文空状态文案", () => {
    const html = renderJobs([], "zh-CN");

    expect(html).toContain("现在没有可抢的工单");
    expect(html).toContain("新工单会出现在这里，记得常回来看看。");
  });
});
