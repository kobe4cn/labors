// Bonus 候选名单页渲染测试（#2871）：表头六列逐列断言、金额与合计、
// 月份下拉的 13 个选项与默认选中、CSV 导出链接、空状态、中英文文案。
// 写法照 operator.payouts.render.test.tsx（createRoutesStub +
// renderToStaticMarkup）；组件渲染不碰库，loadBonusCandidates 的计算在
// #2818 的用例里测，路由接线在 operator.bonus-candidates.test.ts 测。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorBonusCandidatesPage, {
  type loader,
} from "./operator.bonus-candidates";

type LoaderData = Awaited<ReturnType<typeof loader>>;

const MONTH = "2026-11";
const OPTIONS = [
  "2026-12",
  "2026-11",
  "2026-10",
  "2026-09",
  "2026-08",
  "2026-07",
  "2026-06",
  "2026-05",
  "2026-04",
  "2026-03",
  "2026-02",
  "2026-01",
  "2025-12",
];

const EMPTY_DATA: LoaderData = {
  lang: "en",
  month: MONTH,
  options: OPTIONS,
  rows: [],
  totals: { workers: 0, completedCount: 0, jobPriceTotal: 0, serviceFeeTotal: 0 },
};

const TWO_ROWS: LoaderData = {
  ...EMPTY_DATA,
  rows: [
    {
      workerId: "worker-1",
      displayName: "Worker 1",
      tier: "senior",
      reliabilityScore: 96,
      completedCount: 3,
      jobPriceTotal: 123_45,
      serviceFeeTotal: 6_00,
    },
    {
      workerId: "worker-2",
      displayName: "Worker 2",
      tier: "newcomer",
      reliabilityScore: 71,
      completedCount: 1,
      jobPriceTotal: 100_00,
      serviceFeeTotal: 2_50,
    },
  ],
  totals: {
    workers: 2,
    completedCount: 4,
    jobPriceTotal: 223_45,
    serviceFeeTotal: 8_50,
  },
};

function stripTags(fragment: string): string {
  return fragment.replaceAll(/<[^>]*>/g, "").trim();
}

function headerTexts(html: string): string[] {
  return [...html.matchAll(/<th\b[^>]*>(.*?)<\/th>/gs)].map((match) =>
    stripTags(match[1]!),
  );
}

function rowCells(html: string): string[][] {
  return [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)]
    .map((row) =>
      [...row[1]!.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)].map((cell) =>
        stripTags(cell[1]!),
      ),
    )
    .filter((cells) => cells.length > 0);
}

function renderPage(data: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.bonus-candidates",
      path: "/operator/bonus-candidates",
      Component: OperatorBonusCandidatesPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/bonus-candidates"]}
      hydrationData={{
        loaderData: { "routes/operator.bonus-candidates": data },
      }}
    />,
  );
}

describe("Bonus 候选名单页：统计与表头", () => {
  it("页头四张统计卡：入选人数、完成单数、Job 价格合计、Service Fee 合计（NZ$）", () => {
    const html = renderPage(TWO_ROWS);

    expect(html).toContain(">Workers on the list</p>");
    expect(html).toContain(">Completed assignments</p>");
    expect(html).toContain(">Job price total</p>");
    expect(html).toContain(">Service Fee total (bonus pool reference)</p>");
    // 数值与各行之和一致（2 / 4 / NZ$223.45 / NZ$8.50）。
    expect(html).toContain(">2</p>");
    expect(html).toContain(">4</p>");
    expect(html).toContain(">NZ$223.45</span>");
    expect(html).toContain(">NZ$8.50</span>");
  });

  it("说明文字写明名单只是参考（ADR 0004）", () => {
    const html = renderPage(TWO_ROWS);

    expect(html).toContain("The list is a reference only");
  });

  it("说明文字跟着所选月份走，不写死「上月」（英文与中文）", () => {
    const en = renderPage({ ...TWO_ROWS, month: "2026-12" });
    expect(en).toContain(
      "Workers who met the default conditions in 2026-12.",
    );
    expect(en).not.toContain("last month");

    const zh = renderPage({ ...TWO_ROWS, month: "2026-10", lang: "zh-CN" });
    expect(zh).toContain("2026-10 满足默认条件的工人。");
    expect(zh).not.toContain("上月");
  });

  it("表头七列（按顺序）：Worker、Tier、Reliability、完成单数、Job 价格合计、Service Fee 合计、操作；中间四列右对齐", () => {
    const html = renderPage(TWO_ROWS);

    expect(headerTexts(html)).toEqual([
      "Worker",
      "Tier",
      "Reliability",
      "Completed assignments",
      "Job price total",
      "Service Fee total (bonus pool reference)",
      "Actions",
    ]);
    // 数字列（Reliability / 完成单数 / 两个合计）的 th 都带 text-right
    // tabular-nums（DataTable 的 align）。
    expect(html.match(/<th [^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(
      4,
    );
  });

  it("两行名单：显示名、Tier 文案、Reliability 分数、完成单数、两个金额、发放链接逐格渲染", () => {
    const html = renderPage(TWO_ROWS);

    const rows = rowCells(html);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual([
      "Worker 1",
      "Senior",
      "96",
      "3",
      "NZ$123.45",
      "NZ$6.00",
      "Grant Bonus",
    ]);
    expect(rows[1]).toEqual([
      "Worker 2",
      "Newcomer",
      "71",
      "1",
      "NZ$100.00",
      "NZ$2.50",
      "Grant Bonus",
    ]);
  });

  it("zh-CN：表头与统计卡是中文，Tier 保留英文档位名，金额仍 NZ$", () => {
    const html = renderPage({ ...TWO_ROWS, lang: "zh-CN" });

    expect(headerTexts(html)).toEqual([
      "工人",
      "Tier",
      "Reliability",
      "完成单数",
      "工单价格合计",
      "平台服务费合计（奖金池参考）",
      "操作",
    ]);
    expect(html).toContain(">入选人数</p>");
    expect(html).toContain(">完成单数</p>");
    expect(html).toContain(">工单价格合计</p>");
    expect(html).toContain(">平台服务费合计（奖金池参考）</p>");
    expect(rowCells(html)[0]).toEqual([
      "Worker 1",
      "资深",
      "96",
      "3",
      "NZ$123.45",
      "NZ$6.00",
      "发放 Bonus",
    ]);
  });
  it("每行一个「发放 Bonus」链接：workerId 与按所选月份拼好的原因经 URLSearchParams 编码，hash 直达打款页发放表单（#2872）", () => {
    const html = renderPage(TWO_ROWS);

    const links = [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)]
      .filter((match) => match[2] === "Grant Bonus")
      // React SSR 把属性里的 & 转义成 &amp;：还原后再比对。
      .map((match) => match[1]!.replaceAll("&amp;", "&"));
    expect(links).toHaveLength(2);
    // 空格编码成 +（URLSearchParams 的写法），打款页 searchParams 能还原。
    expect(links[0]).toBe(
      `/operator/payouts?workerId=worker-1&reason=${MONTH}+monthly+performance+bonus#grant-bonus`,
    );
    expect(links[1]).toBe(
      `/operator/payouts?workerId=worker-2&reason=${MONTH}+monthly+performance+bonus#grant-bonus`,
    );

    // zh-CN：原因文案跟着语言走。
    const zh = renderPage({ ...TWO_ROWS, lang: "zh-CN" });
    const zhLinks = [
      ...zh.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g),
    ]
      .filter((match) => match[2] === "发放 Bonus")
      .map((match) => match[1]!.replaceAll("&amp;", "&"));
    expect(zhLinks).toHaveLength(2);
    // 非 ASCII 原因按 URLSearchParams 的百分号编码出现，期望值同样用它构造。
    expect(zhLinks[0]).toBe(
      `/operator/payouts?${new URLSearchParams({
        workerId: "worker-1",
        reason: `${MONTH} 月度履约奖励`,
      })}#grant-bonus`,
    );
  });
});

describe("Bonus 候选名单页：月份选择与导出", () => {
  it("月份用 GET 表单：13 个选项、默认选中 loader 下发的月份", () => {
    const html = renderPage(TWO_ROWS);

    expect(html).toContain('method="get"');
    expect(html).toContain('action="/operator/bonus-candidates"');
    expect(html).toContain('name="month"');
    const selected = html.match(/<option[^>]*selected[^>]*>[^<]*<\/option>/g) ?? [];
    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain(`value="${MONTH}"`);
    // 13 个选项当月在前、最早一项是往前 12 个月。
    const options = html.match(/<option[^>]*value="[^"]*"/g) ?? [];
    expect(options).toHaveLength(13);
    expect(options[0]).toContain('value="2026-12"');
    expect(options[12]).toContain('value="2025-12"');
  });

  it("「导出 CSV」是带 download 的链接，指向当月月份的 CSV 路由", () => {
    const html = renderPage(TWO_ROWS);

    const links = [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>/g)].filter(
      (match) => match[1]!.startsWith("/operator/bonus-candidates/csv"),
    );
    expect(links).toHaveLength(1);
    expect(links[0]![0]).toContain("download");
    expect(links[0]![1]).toBe(
      "/operator/bonus-candidates/csv?month=2026-11",
    );
    // 链接文字（en）：完整断言开标签 + 文字 + 收尾，链接文字漏渲染也会红。
    expect(html).toContain('>Export CSV</a>');
  });

  it("空名单：空状态写明月份，没有数据行", () => {
    const html = renderPage(EMPTY_DATA);

    // 空状态本身渲染成一行全宽单元格（DataTable 的 empty），它就是唯一的行。
    expect(rowCells(html)).toEqual([
      ["No Workers meet the conditions for 2026-11."],
    ]);
  });
});
