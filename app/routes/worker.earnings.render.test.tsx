// Worker「收入」页的渲染测试（#686 拆 1/3）：四个汇总数各有标签与 NZ$
// 金额；未结 Recovery 为 0 时不渲染这一项与扣回提示（#686 口径），> 0
// 时出现并显示下一次扣回额；Payout 记录列出日期与实付，「本次扣回」
// 列只在至少一行带扣回时出现；没有记录时显示空状态。en / zh-CN 都测。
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
};

type EarningsData = {
  lang?: Lang;
  locked?: number;
  payable?: number;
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

describe("/worker/earnings 渲染（en）", () => {
  it("页头标题与四个汇总数的标签、金额", () => {
    const html = renderEarnings({
      locked: 12_000,
      payable: 8_000,
      paidTotal: 20_000,
    });

    expect(html).toContain("Earnings");
    expect(html).toContain("Locked in assignments");
    expect(html).toContain("NZ$120.00");
    expect(html).toContain("Ready for payout");
    expect(html).toContain("NZ$80.00");
    expect(html).toContain("Total paid out");
    expect(html).toContain("NZ$200.00");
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

  it("Payout 记录：日期、实付与「本次扣回」列（有扣回的行才带这一列）", () => {
    const html = renderEarnings({
      payouts: [
        { id: "po-2", at: "10 Jan 2027, 9:00 am", amount: 6_000, recovered: 6_000 },
        { id: "po-1", at: "3 Jan 2027, 9:00 am", amount: 5_000 },
      ],
    });

    expect(html).toContain("Payout history");
    expect(html).toContain("Date");
    expect(html).toContain("Amount paid");
    expect(html).toContain("Recovered");
    expect(html).toContain("10 Jan 2027, 9:00 am");
    expect(html).toContain("NZ$60.00");
    // 没有扣回的行显示占位符
    expect(html).toContain("—");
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
  it("页头标题、四个汇总数与扣回提示的中文文案", () => {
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
    expect(html).toContain("未结 Recovery");
    expect(html).toContain("已打款累计");
    expect(html).toContain("待扣回金额");
    expect(html).toContain("下一次打款将扣回");
  });

  it("Payout 记录的中文表头与空状态", () => {
    const html = renderEarnings({ lang: "zh-CN", payouts: [] });

    expect(html).toContain("打款记录");
    expect(html).toContain("还没有打款记录");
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
          { id: "po-2", at: "10 Jan 2027, 9:00 am", amount: 6_000, recovered: 6_000 },
          { id: "po-1", at: "3 Jan 2027, 9:00 am", amount: 5_000 },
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
