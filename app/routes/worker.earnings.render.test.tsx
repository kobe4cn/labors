// Worker「收入」页的渲染测试（#686 拆 1/3）：五个汇总数各有标签与 NZ$
// 金额（#1705 起含「转账中」，总是显示）；未结 Recovery 为 0 时不渲染
// 这一项与扣回提示（#686 口径），> 0 时出现并显示下一次扣回额；Payout
// 记录列出日期与实付，「本次扣回」列只在至少一行带扣回时出现，状态列
// 常驻（#1705：待转账 / 已转账，失败行 loader 不会下发）；没有记录时
// 显示空状态。en / zh-CN 都测。
// 写法照 app/routes/worker.assignments.render.test.tsx（createRoutesStub
// + 两层 hydrationData + renderToStaticMarkup 查串），布局与页面两层
// 一起挂进 stub。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import WorkerLayout from "./worker";
import WorkerEarningsPage from "./worker.earnings";
import type { Lang } from "../i18n";

// 与 worker.earnings.tsx loader 下发的结构一致（recovered 有才写）。
type PayoutRow = {
  id: string;
  at: string;
  amount: number;
  recovered?: number;
  status: "pending" | "paid";
};

type EarningsData = {
  lang?: Lang;
  locked?: number;
  payable?: number;
  inTransfer?: number;
  recoveryOutstanding?: number;
  recoveryNextDeduction?: number;
  paidTotal?: number;
  payouts?: PayoutRow[];
};

function renderEarnings(data: EarningsData = {}): string {
  const lang = data.lang ?? "en";
  const Stub = createRoutesStub([
    {
      id: "routes/worker",
      path: "/worker",
      Component: WorkerLayout,
      children: [
        {
          id: "routes/worker.earnings",
          path: "earnings",
          Component: WorkerEarningsPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/worker/earnings"]}
      hydrationData={{
        loaderData: {
          "routes/worker": { lang },
          "routes/worker.earnings": {
            lang,
            locked: data.locked ?? 12_000,
            payable: data.payable ?? 8_000,
            inTransfer: data.inTransfer ?? 0,
            recoveryOutstanding: data.recoveryOutstanding ?? 0,
            recoveryNextDeduction: data.recoveryNextDeduction ?? 0,
            paidTotal: data.paidTotal ?? 0,
            payouts: data.payouts ?? [],
          },
        },
      }}
    />,
  );
}

function stripTags(markup: string): string {
  return markup.replace(/<[^>]+>/g, "");
}

/** 汇总卡逐张取（Card 的 div）：标签与金额在同一张卡里比对，不在整段
 *  HTML 里搜字（#1101）。锚定 rounded-card：外壳与导航不会出现这个类。 */
function statCards(html: string): string[] {
  return [
    ...html.matchAll(
      /<div class="bg-card border border-border rounded-card p-4 [^"]*">([\s\S]*?)<\/div>/g,
    ),
  ].map((card) => stripTags(card[1]!));
}

/** 打款记录表的每行单元格文本（<td> 逐个取）。 */
function historyRows(html: string): string[][] {
  return [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)]
    .map((row) =>
      [...row[1]!.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((cell) =>
        stripTags(cell[1]!),
      ),
    )
    .filter((cells) => cells.length > 0);
}

/** 表头文本（<th> 逐个取）。 */
function headerTexts(html: string): string[] {
  return [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((match) =>
    stripTags(match[1]!),
  );
}

describe("/worker/earnings 渲染（en）", () => {
  it("页头标题与五个汇总数的标签、金额（转账中总是显示，含 NZ$0.00）", () => {
    const html = renderEarnings({
      locked: 12_000,
      payable: 8_000,
      inTransfer: 6_000,
      paidTotal: 20_000,
    });
    expect(html).toContain("Earnings");
    const cards = statCards(html);
    expect(cards).toHaveLength(4);
    expect(cards[0]).toContain("Locked in assignments");
    expect(cards[0]).toContain("NZ$120.00");
    expect(cards[1]).toContain("Ready for payout");
    expect(cards[1]).toContain("NZ$80.00");
    // 「转账中」卡按卡片元素断言（#1705）
    expect(cards[2]).toContain("In transfer");
    expect(cards[2]).toContain("NZ$60.00");
    expect(cards[3]).toContain("Total paid out");
    expect(cards[3]).toContain("NZ$200.00");
  });

  it("转账中为 0：同样显示这一张卡（#1705）", () => {
    const html = renderEarnings({ inTransfer: 0 });

    const cards = statCards(html);
    expect(cards).toHaveLength(4);
    expect(cards[2]).toContain("In transfer");
    expect(cards[2]).toContain("NZ$0.00");
  });

  it("未结 Recovery 为 0：不渲染这一项与扣回提示（标题与金额都不出现）", () => {
    const html = renderEarnings({ recoveryOutstanding: 0 });

    expect(html).not.toContain("Outstanding Recovery");
    expect(html).not.toContain("Your next payout will deduct");
  });

  it("未结 Recovery > 0：出现这一项与下一次扣回额", () => {
    const html = renderEarnings({
      recoveryOutstanding: 8_000,
      recoveryNextDeduction: 4_000,
    });

    expect(html).toContain("Outstanding Recovery");
    expect(html).toContain("NZ$80.00");
    expect(html).toContain("Your next payout will deduct");
    expect(html).toContain("NZ$40.00");
  });

  it("Payout 记录：日期、实付、「本次扣回」与状态列（状态常驻，待转账 / 已转账，#1705）", () => {
    const html = renderEarnings({
      payouts: [
        { id: "line-1", at: "10 Jan 2027, 9:00 am", amount: 6_000, recovered: 6_000, status: "pending" },
        { id: "po-1", at: "3 Jan 2027, 9:00 am", amount: 5_000, status: "paid" },
      ],
    });

    expect(html).toContain("Payout history");
    expect(headerTexts(html)).toContain("Date");
    expect(headerTexts(html)).toContain("Amount paid");
    expect(headerTexts(html)).toContain("Recovered");
    expect(headerTexts(html)).toContain("Status");
    expect(historyRows(html)).toHaveLength(2);
    expect(historyRows(html)[0]).toEqual([
      "10 Jan 2027, 9:00 am",
      "NZ$60.00",
      "NZ$60.00",
      "Pending transfer",
    ]);
    expect(historyRows(html)[1]).toEqual([
      "3 Jan 2027, 9:00 am",
      "NZ$50.00",
      "—",
      "Transferred",
    ]);
  });

  it("Payout 记录：失败状态不在页面上（loader 不下发失败行；先断言行数恰好是预期，#1705）", () => {
    const html = renderEarnings({
      payouts: [
        { id: "line-1", at: "10 Jan 2027, 9:00 am", amount: 6_000, status: "pending" },
        { id: "po-1", at: "3 Jan 2027, 9:00 am", amount: 5_000, status: "paid" },
      ],
    });

    expect(historyRows(html)).toHaveLength(2);
    // 状态列在行尾，两行各有一个状态值，没有失败状态
    expect(historyRows(html).map((cells) => cells.at(-1))).toEqual([
      "Pending transfer",
      "Transferred",
    ]);
    expect(html).not.toContain("Failed");
  });

  it("没有 Payout 记录：显示空状态、不出「本次扣回」列", () => {
    const html = renderEarnings({ payouts: [] });

    expect(html).toContain("Payout history");
    expect(html).toContain("No payouts yet.");
    expect(html).toContain("Each payout will appear here");
    expect(html).not.toContain("Recovered");
    expect(html).not.toContain("—");
  });
});

describe("/worker/earnings 渲染（zh-CN）", () => {
  it("页头标题、五个汇总数与扣回提示的中文文案（转账中总是显示）", () => {
    const html = renderEarnings({
      lang: "zh-CN",
      locked: 12_000,
      payable: 8_000,
      recoveryOutstanding: 8_000,
      recoveryNextDeduction: 4_000,
      paidTotal: 20_000,
    });

    expect(html).toContain("收入");
    expect(html).toContain("锁定中");
    expect(html).toContain("待打款");
    expect(html).toContain("转账中");
    expect(html).toContain("未结 Recovery");
    expect(html).toContain("已打款累计");
    expect(html).toContain("待扣回金额");
    expect(html).toContain("下一次打款将扣回");
  });

  it("Payout 记录的中文表头、状态与空状态（#1705）", () => {
    const html = renderEarnings({
      lang: "zh-CN",
      payouts: [
        { id: "line-1", at: "2027年1月10日 09:00", amount: 6_000, status: "pending" },
        { id: "po-1", at: "2027年1月3日 09:00", amount: 5_000, status: "paid" },
      ],
    });

    expect(html).toContain("打款记录");
    expect(headerTexts(html)).toContain("状态");
    expect(historyRows(html)).toHaveLength(2);
    expect(historyRows(html).map((cells) => cells.at(-1))).toEqual([
      "待转账",
      "已转账",
    ]);
    const empty = renderEarnings({ lang: "zh-CN", payouts: [] });
    expect(empty).toContain("还没有打款记录");
  });
});

// ADR 0004（无 Retention，取代 ADR 0002 的 Retention 部分）与 ADR 0002
//（不预付、无 Deposit）：收入页不出现定金、尾款、质保金类说法。文案只有
// en、zh-CN（仓库没有 zh-TW 字典）。布局也挂进 stub（renderEarnings），
// 断言覆盖整页含外壳导航。「质保期」是合法词，正则只禁「质保金」。
describe.each(["en", "zh-CN"] as const)(
  "/worker/earnings 全页不出现禁用说法（%s，#910）",
  (lang) => {
    it("有数据（未结 Recovery > 0、一行带扣回）：不出现 Deposit / Retention / 定金 / 尾款 / 质保金", () => {
      const html = renderEarnings({
        lang,
        recoveryOutstanding: 8_000,
        recoveryNextDeduction: 4_000,
        payouts: [
          { id: "line-1", at: "10 Jan 2027, 9:00 am", amount: 6_000, recovered: 6_000, status: "pending" },
          { id: "po-1", at: "3 Jan 2027, 9:00 am", amount: 5_000, status: "paid" },
        ],
      });

      expect(html).not.toMatch(/Deposit|Retention|定金|尾款|质保金/i);
    });

    it("空状态（没有 Payout 记录）：同样不出现", () => {
      const html = renderEarnings({ lang, payouts: [] });

      expect(html).not.toMatch(/Deposit|Retention|定金|尾款|质保金/i);
    });
  },
);
