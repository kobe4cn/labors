// Payout 批次明细页渲染测试（#1310，ADR 0015）：表头八列、每行的户名 /
// 完整账号 / 金额 / Particulars / Code / Reference / 状态、下载 CSV 链接、
// 旧批次的空态与中英文文案。写法照 app/routes/operator.payouts.render.test.tsx
//（createRoutesStub + hydrationData）；组件渲染不碰库，无需 mock——门禁、
// 404 与 loader 下发的字段在 operator.payouts.$payoutId.test.ts。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorPayoutBatchPage, { type loader } from "./operator.payouts.$payoutId";

type LoaderData = Awaited<ReturnType<typeof loader>>;

const WITH_LINES: LoaderData = {
  lang: "en",
  id: "payout-3",
  seq: 3,
  at: "8 Dec 2026, 8:00 pm",
  lines: [
    {
      id: "line-1",
      lineNo: 1,
      accountName: "Demo Worker",
      accountNumber: "12-3456-0000000-001",
      amount: "NZ$123.45",
      reference: "P3-1",
      status: "pending",
      statusLabel: "Pending transfer",
    },
    {
      id: "line-2",
      lineNo: 2,
      accountName: "Li, Ming",
      accountNumber: "12-3456-0000002-000",
      amount: "NZ$55.00",
      reference: "P3-2",
      status: "paid",
      statusLabel: "Transferred",
      record: {
        outcome: "paid",
        operatorName: "Operator 1",
        at: "8 Dec 2026, 8:00 pm",
        bankReference: "TX123",
      },
    },
  ],
  total: "NZ$178.45",
};

const LEGACY: LoaderData = {
  lang: "en",
  id: "payout-1",
  seq: 1,
  at: "1 Dec 2026, 5:00 pm",
  lines: [],
  total: "NZ$0.00",
};

function renderBatch(data: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.payouts.$payoutId",
      path: "/operator/payouts/:payoutId",
      Component: OperatorPayoutBatchPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/payouts/payout-3"]}
      hydrationData={{
        loaderData: { "routes/operator.payouts.$payoutId": data },
      }}
    />,
  );
}

/** 表头文案，按列顺序。 */
function headers(html: string): string[] {
  return [...html.matchAll(/<th\b[^>]*>(.*?)<\/th>/g)].map((m) => m[1]);
}

/** 数据行的单元格文案（去掉内层标签），每行一个数组。 */
function cells(html: string): string[][] {
  const rows: string[][] = [];
  for (const match of html.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/g)) {
    const cellsOfRow = [...match[1].matchAll(/<td\b[^>]*>(.*?)<\/td>/g)].map(
      (cell) => cell[1]!.replace(/<[^>]+>/g, ""),
    );
    if (cellsOfRow.length > 0) {
      rows.push(cellsOfRow);
    }
  }
  return rows;
}

describe("批次明细页：表格", () => {
  it("表头九列（按顺序）：行号、收款户名、银行账号、金额、Particulars、Code、Reference、状态、转账登记", () => {
    const html = renderBatch(WITH_LINES);

    expect(headers(html)).toEqual([
      "Line",
      "Payee name",
      "Account number",
      "Amount",
      "Particulars",
      "Code",
      "Reference",
      "Status",
      "Transfer record",
    ]);
    expect(html).toContain("Payout batch P3");
  });

  it("每行按 loader 下发值显示行号、户名、完整账号、金额、Labors、Payout、P<seq>-<行号>、状态", () => {
    const html = renderBatch(WITH_LINES);

    // 先断言行数，再比单元格：行漏渲染时下面的比对会变红。
    const rows = cells(html);
    expect(rows).toHaveLength(2);
    // 登记列：待转账的行是两个登记表单的文案，已登记的行是操作人、时间、流水号。
    expect(rows).toEqual([
      [
        "1",
        "Demo Worker",
        "12-3456-0000000-001",
        "NZ$123.45",
        "Labors",
        "Payout",
        "P3-1",
        "Pending transfer",
        "Bank reference (optional)TransferredFailure reasonTransfer failed",
      ],
      [
        "2",
        "Li, Ming",
        "12-3456-0000002-000",
        "NZ$55.00",
        "Labors",
        "Payout",
        "P3-2",
        "Transferred",
        "OperatorOperator 1Recorded at8 Dec 2026, 8:00 pmBank referenceTX123",
      ],
    ]);
    // 金额列右对齐（DataTable 的 align）：th 与两个 td 各带 text-right。
    expect(html.match(/<th\b[^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(1);
    expect(html.match(/<td\b[^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(2);
    // 合计行
    expect(html).toContain(">Total</span>");
    expect(html).toContain(">NZ$178.45</span>");
    // 建批时间
    expect(html).toContain(">8 Dec 2026, 8:00 pm</span>");
  });
});

describe("批次明细页：下载 CSV 与返回链接", () => {
  it("有批次行时：「下载 CSV」链接指向 /operator/payouts/<id>/csv，带 download；返回链接指向打款页", () => {
    const links = [
      ...renderBatch(WITH_LINES).matchAll(
        /<a\b([^>]*)>(.*?)<\/a>/g,
      ),
    ].map((match) => [
      match[2],
      /\bhref="([^"]*)"/.exec(match[1]!)?.[1],
      /\bdownload=""/.test(match[1]!),
    ]);

    expect(links).toEqual([
      ["Download CSV", "/operator/payouts/payout-3/csv", true],
      ["Payouts &amp; reconciliation", "/operator/payouts", false],
    ]);
  });

  it("旧批次（没有批次行）：显示空态，没有下载链接和合计行", () => {
    const html = renderBatch(LEGACY);

    expect(html).toContain("This batch has no line details.");
    expect(
      html.match(/<a\b[^>]*href="[^"]*\/csv"/g),
      "没有批次行就没有付款文件可下载",
    ).toBeNull();
    expect(html).not.toContain(">Total</span>");
    // 空态占一行、跨全部九列，除此之外没有数据行。
    expect(html).toMatch(/<td\b[^>]*colSpan="9"/);
    expect(cells(html)).toEqual([
      [
        "This batch has no line details.Batches created before line details were recorded have no payment file to download.",
      ],
    ]);
  });
});

describe("批次明细页：zh-CN 文案", () => {
  it("标题、表头与按钮随语言切换；Particulars / Code / Reference 是网银栏位名，保留英文", () => {
    const html = renderBatch({ ...WITH_LINES, lang: "zh-CN" });

    expect(html).toContain("打款批次 P3");
    expect(headers(html)).toEqual([
      "行号",
      "收款户名",
      "银行账号",
      "金额",
      "Particulars",
      "Code",
      "Reference",
      "状态",
      "转账登记",
    ]);
    expect(html).toContain("下载 CSV");
    expect(html).toContain(">合计</span>");
    expect(html).not.toContain("Download CSV");
    expect(html).not.toContain(">Line</th>");
  });
});
