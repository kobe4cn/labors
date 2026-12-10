// 打款页渲染测试（#374）：统计卡数值、历史表格表头与金额、空态、「测试
// 打款」标记与中英文文案。写法照 app/routes/operator.categories.render.test.tsx
//（createRoutesStub + hydrationData）；组件渲染不碰库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorPayoutsPage from "./operator.payouts";
import type { Lang } from "../i18n";

// 与 operator.payouts.tsx loader 下发的结构一致（金额仍为 cents）。
const EMPTY_DATA = {
  lang: "en" as Lang,
  total: 0,
  workerCount: 0,
  lastPayoutAt: "—",
  rows: [],
};

const WITH_HISTORY = {
  ...EMPTY_DATA,
  total: 155_000,
  workerCount: 2,
  lastPayoutAt: "8 Dec 2026, 5:02 pm",
  rows: [
    {
      id: "payout-1",
      at: "8 Dec 2026, 5:02 pm",
      operatorName: "Operator 1",
      workerCount: 2,
      total: 111_50,
    },
    {
      id: "payout-2",
      at: "1 Dec 2026, 5:00 pm",
      operatorName: "Operator 2",
      workerCount: 1,
      total: 60_00,
    },
  ],
};

function renderPayouts(
  data: typeof EMPTY_DATA | typeof WITH_HISTORY,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.payouts",
      path: "/operator/payouts",
      Component: OperatorPayoutsPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/payouts"]}
      hydrationData={{
        loaderData: { "routes/operator.payouts": data },
      }}
    />,
  );
}

describe("打款页：统计卡与「测试打款」标记", () => {
  it("三张统计卡的标题与数值（金额带 NZ$ 前缀，无 Payout 时上次打款为「—」）", () => {
    const html = renderPayouts(EMPTY_DATA);

    expect(html).toContain(">Payable now</p>");
    expect(html).toContain(">NZ$0.00</span>");
    expect(html).toContain(">Workers</p>");
    expect(html).toContain(">Last payout</p>");
    expect(html).toContain(">—</p>");
  });

  it("标题带「测试打款」（Test payout）标记", () => {
    const html = renderPayouts(EMPTY_DATA);

    expect(html).toContain("Payouts &amp; reconciliation");
    expect(html).toContain(">Test payout</span>");
  });

  it("有待打款时：总额与 Worker 数按 loader 下发值渲染", () => {
    const html = renderPayouts(WITH_HISTORY);

    expect(html).toContain(">NZ$1,550.00</span>");
    // Worker 数是纯数字节点，不是金额
    expect(html).toMatch(/<p class="[^"]*">2<\/p>/);
    expect(html).toContain("8 Dec 2026, 5:02 pm");
  });
});

describe("打款页：历史表格", () => {
  it("表头四列：时间、执行人、Worker 数、总金额；金额列右对齐", () => {
    const html = renderPayouts(WITH_HISTORY);

    for (const header of ["Time", "Run by", "Workers", "Total"]) {
      expect(html).toContain(`>${header}</th>`);
    }
    // 金额列的 th / td 都带 text-right tabular-nums（DataTable 的 align）
    expect(html.match(/<th [^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(
      2,
    );
    expect(html.match(/<td [^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(
      4,
    );
    expect(html).toContain(">NZ$111.50</span>");
    expect(html).toContain(">NZ$60.00</span>");
    expect(html).toContain(">Operator 2</td>");
  });

  it("无记录时显示空状态「还没有打款记录」的英文文案", () => {
    const html = renderPayouts(EMPTY_DATA);

    expect(html).toContain("No payouts yet.");
    expect(html).toContain("Each payout will be listed here");
    expect(html).not.toContain("NZ$111.50");
  });
});

describe("打款页：zh-CN 文案", () => {
  it("标题、标记、卡片、表头与空态随语言切换，金额仍带 NZ$", () => {
    const html = renderPayouts({
      ...EMPTY_DATA,
      lang: "zh-CN",
    });

    expect(html).toContain("打款与对账");
    expect(html).toContain("测试打款");
    expect(html).toContain("待打款总额");
    expect(html).toContain("待打款 Worker");
    expect(html).toContain("上次打款");
    expect(html).toContain("打款历史");
    expect(html).toContain("还没有打款记录");
    expect(html).toContain(">NZ$0.00</span>");
  });
});
