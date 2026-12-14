// Payout 批次明细页渲染测试（#1310，ADR 0015）：表头九列、每行的户名 /
// 完整账号 / 金额 / Particulars / Code / Reference / 状态、下载 CSV 链接、
// 旧批次的空态与中英文文案；#1441 起还有逐行登记——待转账行的两个登记
// 表单、已登记行的操作人 / 时间 / 流水号或原因、登记被拒的固定提示。写法照 app/routes/operator.payouts.render.test.tsx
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

/** 登记成转账失败的一行：原因回显，没有流水号。 */
const FAILED_LINE: LoaderData["lines"][number] = {
  id: "line-3",
  lineNo: 3,
  accountName: "Wang, Lei",
  accountNumber: "12-3456-0000003-000",
  amount: "NZ$30.00",
  reference: "P3-3",
  status: "failed",
  statusLabel: "Failed",
  record: {
    outcome: "failed",
    operatorName: "Operator 2",
    at: "9 Dec 2026, 9:15 am",
    reason: "Account closed",
  },
};

/** actionData：登记被 action 拒绝（400 / 409）后框架交给组件的返回值；
 *  不传表示没有提交被拒（成功时 action 返回 data(null)，页面重新取数）。 */
function renderBatch(data: LoaderData, actionData?: unknown): string {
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
        ...(actionData === undefined
          ? {}
          : { actionData: { "routes/operator.payouts.$payoutId": actionData } }),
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

/** 去掉内层标签、还原静态标记里的 HTML 转义，只留文字。 */
function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** 标签的属性（只认 name="value" 形态）。 */
function attrs(source: string): Record<string, string> {
  return Object.fromEntries(
    [...source.matchAll(/([\w-]+)="([^"]*)"/g)].map((match) => [
      match[1]!,
      match[2]!,
    ]),
  );
}

/** 数据行（带 <td> 的 <tr>）各自的 HTML，按行号升序。 */
function rowHtmls(html: string): string[] {
  return [...html.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/gs)]
    .map((match) => match[1]!)
    .filter((row) => /<td\b/.test(row));
}

/** 一行的登记列（最后一个单元格）。先断言这一行有九个单元格。 */
function recordCell(row: string): string {
  const cellsOfRow = [...row.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)].map(
    (cell) => cell[1]!,
  );
  expect(cellsOfRow).toHaveLength(9);
  return cellsOfRow[8]!;
}

/** 页面上每个 <form>：提交地址与方法、input 的 name / value / type /
 *  maxLength、提交按钮的文字。 */
function forms(html: string) {
  return [...html.matchAll(/<form\b([^>]*)>(.*?)<\/form>/gs)].map((match) => {
    const { method, action } = attrs(match[1]!);
    return {
      method: method ?? "",
      action: action ?? "",
      inputs: [...match[2]!.matchAll(/<input\b([^>]*)>/g)].map((input) => {
        const { name, value, type, maxLength } = attrs(input[1]!);
        return {
          name,
          value: value ?? "",
          type: type ?? "",
          maxLength: maxLength ?? "",
        };
      }),
      buttons: [
        ...match[2]!.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs),
      ].map((button) => ({
        type: attrs(button[1]!).type ?? "",
        text: textOf(button[2]!),
      })),
    };
  });
}

/** 登记信息里「术语 → 说明」的对（<dl> 的 <dt> / <dd>），按出现顺序。 */
function recordPairs(cell: string): string[][] {
  return [
    ...cell.matchAll(/<dt\b[^>]*>(.*?)<\/dt><dd\b[^>]*>(.*?)<\/dd>/gs),
  ].map((match) => [textOf(match[1]!), textOf(match[2]!)]);
}

/** 页面上打断性提示（role="alert"）各自的完整正文（已还原转义）。 */
function alertTexts(html: string): string[] {
  return [
    ...html.matchAll(
      /<div role="alert"[^>]*>.*?<div class="text-sm">(?:<p class="font-semibold">.*?<\/p>)?<div>(.*?)<\/div>/gs,
    ),
  ].map((match) => textOf(match[1]!));
}

/** 提示所在的整段标记：从第一条 role="alert" 到表格之前。 */
function alertMarkup(html: string): string {
  const start = html.indexOf('role="alert"');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = html.indexOf("<table");
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end);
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

describe("批次明细页：逐行登记（#1441）", () => {
  it("待转账的行有两个登记表单：「已转账」只带流水号输入框，「转账失败」只带原因输入框，各自带这一行的 hidden intent 与 lineId", () => {
    const html = renderBatch(WITH_LINES);

    // 两个数据行里只有待转账的第 1 行有表单：页面上正好两个。
    const rows = rowHtmls(html);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.match(/<form\b/g)).toHaveLength(2);
    expect(rows[1]!.match(/<form\b/g)).toBeNull();
    // 两个表单都 POST 回本页（同源检查与财务门禁在 action 里）。
    const page = "/operator/payouts/payout-3";
    expect(forms(html)).toEqual([
      {
        method: "post",
        action: page,
        inputs: [
          { name: "intent", value: "line-paid", type: "hidden", maxLength: "" },
          { name: "lineId", value: "line-1", type: "hidden", maxLength: "" },
          { name: "reference", value: "", type: "text", maxLength: "50" },
        ],
        buttons: [{ type: "submit", text: "Transferred" }],
      },
      {
        method: "post",
        action: page,
        inputs: [
          { name: "intent", value: "line-failed", type: "hidden", maxLength: "" },
          { name: "lineId", value: "line-1", type: "hidden", maxLength: "" },
          { name: "reason", value: "", type: "text", maxLength: "500" },
        ],
        buttons: [{ type: "submit", text: "Transfer failed" }],
      },
    ]);
    // 输入框的标签跟着各自的表单。
    expect(
      [...html.matchAll(/<label\b[^>]*>(.*?)<\/label>/gs)].map((match) =>
        textOf(match[1]!),
      ),
    ).toEqual(["Bank reference (optional)", "Failure reason"]);
  });

  it("登记成已转账的行：按「操作人 / 登记时间 / 银行流水号」显示登记信息，没有失败原因，也没有登记表单", () => {
    const html = renderBatch(WITH_LINES);

    const rows = rowHtmls(html);
    expect(rows).toHaveLength(2);
    const cell = recordCell(rows[1]!);
    expect(recordPairs(cell)).toEqual([
      ["Operator", "Operator 1"],
      ["Recorded at", "8 Dec 2026, 8:00 pm"],
      ["Bank reference", "TX123"],
    ]);
    expect(cell).not.toContain("Failure reason");
    expect(cell).not.toMatch(/<form\b/);
    expect(cell).not.toMatch(/<input\b/);
    expect(cell).not.toMatch(/<button\b/);
  });

  it("登记成转账失败的行：按「操作人 / 登记时间 / 失败原因」显示登记信息，原因原样回显，没有银行流水号和登记表单", () => {
    const html = renderBatch({ ...WITH_LINES, lines: [FAILED_LINE] });

    const rows = rowHtmls(html);
    expect(rows).toHaveLength(1);
    const cell = recordCell(rows[0]!);
    expect(recordPairs(cell)).toEqual([
      ["Operator", "Operator 2"],
      ["Recorded at", "9 Dec 2026, 9:15 am"],
      ["Failure reason", "Account closed"],
    ]);
    expect(cell).not.toContain("Bank reference");
    expect(cell).not.toMatch(/<form\b/);
  });

  it("已转账但不带流水号的行：只显示操作人与登记时间，没有空着的流水号一栏", () => {
    const { bankReference: _omitted, ...withoutReference } =
      WITH_LINES.lines[1]!.record!;
    const html = renderBatch({
      ...WITH_LINES,
      lines: [{ ...WITH_LINES.lines[1]!, record: withoutReference }],
    });

    const rows = rowHtmls(html);
    expect(rows).toHaveLength(1);
    expect(recordPairs(recordCell(rows[0]!))).toEqual([
      ["Operator", "Operator 1"],
      ["Recorded at", "8 Dec 2026, 8:00 pm"],
    ]);
  });

  it("没有提交被拒：页面没有任何打断性提示", () => {
    const html = renderBatch(WITH_LINES);

    expect(html).not.toMatch(/role="alert"/);
  });
});

describe("批次明细页：登记被拒的提示（#1441）", () => {
  it.each([
    [
      "reasonRequired",
      "Enter a failure reason before marking this line as transfer failed.",
    ],
    [
      "invalidInput",
      "Some of the information you entered is not valid. Check the bank reference and failure reason, then try again.",
    ],
    [
      "alreadyRecorded",
      "This line already has a transfer result. Check the line's current status before trying again.",
    ],
  ])("action 返回 %s：表格上方一条 role=\"alert\"，只显示这一种错误的固定文案", (error, message) => {
    const html = renderBatch(WITH_LINES, { error });

    expect(alertTexts(html)).toEqual([message]);
    // 提示在表格之前（财务先看到为什么被拒，再对照表格改）；被拒的行
    // 还在，两个登记表单照样可用。
    const alertAt = html.indexOf('role="alert"');
    expect(alertAt).toBeGreaterThanOrEqual(0);
    expect(alertAt).toBeLessThan(html.indexOf("<table"));
    expect(forms(html)).toHaveLength(2);
  });

  it("提示里只有固定文案：actionData 只有错误码，提示里没有任何输入框或用户填过的值（ADR 0013）", () => {
    const html = renderBatch(WITH_LINES, { error: "invalidInput" });

    const markup = alertMarkup(html);
    expect(markup.match(/<input\b/g)).toBeNull();
    expect(markup).not.toContain("TX123");
    expect(markup).not.toContain("Account closed");
  });

  it.each([
    ["字典外的错误码", { error: "something-else" }],
    ["没有 error 键的对象", { ok: true }],
    ["字符串", "invalidInput"],
    ["null", null],
  ])("actionData 是%s：没有提示，页面照常渲染（不 500，同 #226）", (_label, actionData) => {
    const html = renderBatch(WITH_LINES, actionData);

    expect(html).not.toMatch(/role="alert"/);
    expect(forms(html)).toHaveLength(2);
    expect(headers(html)).toHaveLength(9);
  });
});

describe("批次明细页：逐行登记的 zh-CN 文案", () => {
  it("按钮、输入框标签与登记信息的术语随语言切换", () => {
    const html = renderBatch({ ...WITH_LINES, lang: "zh-CN" });

    expect(
      forms(html).map((form) => form.buttons.map((button) => button.text)),
    ).toEqual([["已转账"], ["转账失败"]]);
    expect(
      [...html.matchAll(/<label\b[^>]*>(.*?)<\/label>/gs)].map((match) =>
        textOf(match[1]!),
      ),
    ).toEqual(["银行流水号（选填）", "失败原因"]);
    expect(recordPairs(recordCell(rowHtmls(html)[1]!))).toEqual([
      ["操作人", "Operator 1"],
      ["登记时间", "8 Dec 2026, 8:00 pm"],
      ["银行流水号", "TX123"],
    ]);
    expect(html).not.toContain("Transfer failed");
    expect(html).not.toContain("Bank reference (optional)");
    expect(html).not.toContain("Failure reason");
    expect(html).not.toContain("Recorded at");
  });

  it("登记被拒的提示是中文", () => {
    const html = renderBatch(
      { ...WITH_LINES, lang: "zh-CN" },
      { error: "reasonRequired" },
    );

    expect(alertTexts(html)).toEqual(["登记「转账失败」必须填写原因。"]);
  });
});
