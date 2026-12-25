// 运营 Job 详情页渲染测试（#706 验收补测）：loader 契约在
// operator.jobs.$jobId.test.ts；这里只测组件把下发数据渲染成什么——电话是
// tel: 链接、没有当前 Worker 时整块不渲染、Organization 名下的 Job 显示
// Organization 名称、No-show 区块（#2735）按下发数据显示徽章与时间线。
// 写法照 operator.categories.$categoryId.render.test.tsx
// （createRoutesStub + hydrationData），loaderData 手造，渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorJobDetailPage from "./operator.jobs.$jobId";
import type { Lang } from "../i18n";

type NoShowView = {
  overturned: boolean;
  timeline: Array<{ label: string; time?: string; state: string }>;
};

const BASE = {
  lang: "en" as Lang,
  jobId: "job-1",
  isFinance: false,
  title: "Garden tidy-up",
  description: "Trim the hedge",
  address: "12 Main Street, Parnell, Auckland 1010",
  dropoff: null,
  timeWindow: "8 Jan, 9:00 am – 11:00 am",
  price: "$120.00",
  status: "grabbed",
  placedByName: "Requester 1",
  placedByPhone: "+64210000001",
  organizationName: null as string | null,
  worker: {
    name: "Worker 1",
    phone: "+64210000002",
    tierKey: "operator.tiers.tier.newcomer",
    assignmentStatus: "grabbed",
  } as null | {
    name: string;
    phone: string;
    tierKey: string;
    assignmentStatus: string;
  },
  noShow: null as NoShowView | null,
};

function render(overrides: Partial<typeof BASE> = {}): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.jobs.$jobId",
      path: "/operator/jobs/:jobId",
      Component: OperatorJobDetailPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/jobs/job-1"]}
      hydrationData={{
        loaderData: {
          "routes/operator.jobs.$jobId": { ...BASE, ...overrides },
        },
      }}
    />,
  );
}

describe("/operator/jobs/:jobId 渲染（#706）", () => {
  it("下单人与当前 Worker 的电话都渲染成 tel: 链接", () => {
    const html = render();
    expect(html).toContain('href="tel:+64210000001"');
    expect(html).toContain('href="tel:+64210000002"');
    expect(html).toContain("Current worker");
  });

  it("没有当前 Worker（worker 为 null）：Worker 区块整块不渲染", () => {
    const html = render({ worker: null });
    expect(html).not.toContain("Current worker");
    expect(html).not.toContain("tel:+64210000002");
    expect(html).toContain('href="tel:+64210000001"');
  });

  it("Organization 名下的 Job：显示 Organization 名称；普通 Job 不出现该行", () => {
    const org = render({ organizationName: "Acme Ltd" });
    expect(org).toContain(">Organization<");
    expect(org).toContain("Acme Ltd");
    const plain = render();
    expect(plain).not.toContain(">Organization<");
  });

  // #2094：登记网关外退款的入口只给财务 Operator——链接指向本 Job 的
  // /refunds 页；普通运营看不到（负面断言前先确认页面本体渲染了）。
  it("finance Operator：显示指向 /refunds 的登记入口", () => {
    const html = render({ isFinance: true });
    expect(html).toContain('href="/operator/jobs/job-1/refunds"');
    expect(html).toContain("Register external refunds");
    expect(html).toContain('href="/operator/jobs"');
  });

  it("general Operator：不显示登记入口", () => {
    const html = render({ isFinance: false });
    expect(html).toContain('href="/operator/jobs"');
    expect(html).not.toContain("/refunds");
    expect(html).not.toContain("Register external refunds");
  });

  // #2822：资金流水入口同样只给财务 Operator，链接指向本 Job 的 /ledger
  // 页（与登记入口同位置，在它左边）。
  it("finance Operator：显示指向 /ledger 的资金流水入口", () => {
    const html = render({ isFinance: true });
    expect(html).toContain('href="/operator/jobs/job-1/ledger"');
    expect(html).toContain("Funds ledger");
  });

  it("general Operator：不显示资金流水入口", () => {
    const html = render({ isFinance: false });
    expect(html).toContain('href="/operator/jobs"');
    expect(html).not.toContain("/ledger");
    expect(html).not.toContain("Funds ledger");
  });
});

// #2735：No-show 区块的渲染。断言范围先圈进标题为「No-show」的那张卡
//（区块内断言徽章文案与时间线节点，别处的同词不干扰）；否定断言前先
// 确认区块存在且唯一（#1101）。时间线节点提取照 worker 路由测试的
// timelineNodes 辅助函数。
function noShowSectionHtml(html: string): string | undefined {
  const h2s = [...html.matchAll(/<h2\b[^>]*>[\s\S]*?<\/h2>/g)];
  const index = h2s.findIndex(
    (m) => m[0].replace(/<[^>]+>/g, "").trim() === "No-show",
  );
  if (index === -1) {
    return undefined;
  }
  const start = h2s[index]!.index;
  const end = index + 1 < h2s.length ? h2s[index + 1]!.index : html.length;
  return html.slice(start, end);
}

function timelineNodes(html: string): Array<{ label: string; time?: string }> {
  const ol = /<ol\b[^>]*>([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? "";
  return [...ol.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((li) => {
    const texts = [...li[1]!.matchAll(/<p\b[^>]*>([^<]*)<\/p>/g)].map(
      (m) => m[1]!,
    );
    return { label: texts[0] ?? "", time: texts[1] };
  });
}

const T_NO_SHOW_TEXT = "11 Jan 2027, 6:00 pm";
const T_RESOLVED_TEXT = "13 Jan 2027, 11:00 am";

describe("/operator/jobs/:jobId 渲染：No-show 区块（#2735）", () => {
  it("误判成立（zh）：标记是「No-show 已撤销（申诉成立）」，时间线是已判定 No-show、申诉成立（带裁定时刻）", () => {
    const html = render({
      lang: "zh-CN",
      noShow: {
        overturned: true,
        timeline: [
          { label: "已判定 No-show", time: T_NO_SHOW_TEXT, state: "failed" },
          { label: "申诉成立", time: T_RESOLVED_TEXT, state: "done" },
        ],
      },
    });
    const section = noShowSectionHtml(html);
    expect(section).toBeDefined();
    expect(noShowSectionHtml(render({ lang: "zh-CN", noShow: null }))).toBeUndefined();

    expect(section!.match(/rounded-full/g)?.length).toBe(1);
    // 徽章文案按元素断言：span（rounded-full）内的文本以 </span> 收尾；
    // 维持时的「No-show」徽章不出现（区块标题 h2 以 No-show</h2> 结尾，
    // 不受影响）。
    expect(section).toContain("No-show 已撤销（申诉成立）</span>");
    expect(section).not.toContain(">No-show</span>");
    const nodes = timelineNodes(section!);
    expect(nodes).toEqual([
      { label: "已判定 No-show", time: T_NO_SHOW_TEXT },
      { label: "申诉成立", time: T_RESOLVED_TEXT },
    ]);
  });

  it("误判成立（en）：标记是「No-show overturned (appeal upheld)」，时间线是 No-show、Appeal upheld", () => {
    const html = render({
      noShow: {
        overturned: true,
        timeline: [
          { label: "No-show", time: T_NO_SHOW_TEXT, state: "failed" },
          { label: "Appeal upheld", time: T_RESOLVED_TEXT, state: "done" },
        ],
      },
    });
    const section = noShowSectionHtml(html);
    expect(section).toBeDefined();

    expect(section!.match(/rounded-full/g)?.length).toBe(1);
    expect(section).toContain("No-show overturned (appeal upheld)</span>");
    const nodes = timelineNodes(section!);
    expect(nodes).toEqual([
      { label: "No-show", time: T_NO_SHOW_TEXT },
      { label: "Appeal upheld", time: T_RESOLVED_TEXT },
    ]);
  });

  it("维持裁定：标记是「No-show」，时间线没有申诉成立节点", () => {
    const html = render({
      noShow: {
        overturned: false,
        timeline: [
          { label: "No-show", time: T_NO_SHOW_TEXT, state: "failed" },
        ],
      },
    });
    const section = noShowSectionHtml(html);
    expect(section).toBeDefined();

    expect(section!.match(/rounded-full/g)?.length).toBe(1);
    expect(section).toContain(">No-show</span>");
    expect(section).not.toContain("Appeal upheld");
    expect(section).not.toContain("overturned");
    expect(timelineNodes(section!)).toEqual([
      { label: "No-show", time: T_NO_SHOW_TEXT },
    ]);
  });

  it("没有 No-show（noShow 为 null）：整块不渲染（页面本体照常）", () => {
    const html = render({ noShow: null });
    // 主内容先确认渲染了（否定断言不空过，#1101）。
    expect(html).toContain("Current worker");
    expect(noShowSectionHtml(html)).toBeUndefined();
    expect(html).not.toContain("Appeal upheld");
    expect(html).not.toContain("No-show overturned (appeal upheld)");
  });
});
