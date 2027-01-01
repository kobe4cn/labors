// Payout 批次明细页渲染测试（#1310，ADR 0015）：表头九列、每行的户名 /
// 完整账号 / 金额 / Particulars / Code / Reference / 状态、下载 CSV 链接、
// 旧批次的空态与中英文文案；#1441 起还有逐行登记——待转账行的两个登记
// 表单、已登记行的操作人 / 时间 / 流水号或原因、登记被拒的固定提示；
// #1442 起表格上方有全批登记的两个表单与「已登记 N 行，跳过 M 行」的
// 结果提示；REF-052 起整批都登记过后不再渲染全批登记卡片；#1605 起账号
// 不在登记范围内的行在账号格标出提示。写法照
// app/routes/operator.payouts.render.test.tsx
//（createRoutesStub + hydrationData）；组件渲染不碰库，无需 mock——门禁、
// 404 与 loader 下发的字段在 operator.payouts.$payoutId.test.ts。
// createRoutesStub 的初始渲染只有 idle 的 navigation，「提交中」的忙碌态
// 靠 mock useNavigation 切出 submitting 的表单体（其余导出原样保留，只
// 覆盖这一个 hook，写法同 app/routes/login.render.test.tsx）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import OperatorPayoutBatchPage, { type loader } from "./operator.payouts.$payoutId";

type LoaderData = Awaited<ReturnType<typeof loader>>;

const navigationState = vi.hoisted(() => ({
  formData: undefined as FormData | undefined,
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    // 组件只读 formData 与 state；没有表单在提交时 formData 是
    // undefined（同 idle）。
    useNavigation: () => ({
      formData: navigationState.formData,
      state: "idle",
    }),
  };
});

beforeEach(() => {
  navigationState.formData = undefined;
});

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
      branchUnregistered: false,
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
      branchUnregistered: false,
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
  branchUnregistered: false,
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

/** 第 1 行的账号是银行 / 支行号不在登记范围内的历史账号（#1605）：
 *  loader 把这一行标成 branchUnregistered，第 2 行（范围内）不标。 */
const WITH_UNREGISTERED: LoaderData = {
  ...WITH_LINES,
  lines: WITH_LINES.lines.map((line) =>
    line.id === "line-1" ? { ...line, branchUnregistered: true } : line,
  ),
};

/** 行里的历史账号标记（#1605）：属性、内层标记与文字。先断言恰好一个。 */
function branchBadge(row: string) {
  const badges = [
    ...row.matchAll(
      /<span\b([^>]*\bdata-testid="branch-unregistered-badge"[^>]*)>(.*?)<\/span>/gs,
    ),
  ];
  expect(badges).toHaveLength(1);
  return {
    attrs: badges[0]![1]!,
    inner: badges[0]![2]!,
    text: textOf(badges[0]![2]!),
  };
}

/** 每个数据行的账号格（第 3 格）文字，按行号升序。 */
function accountCells(html: string): (string | undefined)[] {
  return cells(html).map((row) => row[2]);
}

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

/** 提示所在的整段标记：从第一条 role="alert" 到第一个表单之前（全批
 *  登记的两个表单在提示之后、表格之前）。 */
function alertMarkup(html: string): string {
  const start = html.indexOf('role="alert"');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = html.indexOf("<form", start);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end);
}

/** 页面上操作成功提示（role="status"）各自的完整正文（已还原转义）。 */
function statusTexts(html: string): string[] {
  return [
    ...html.matchAll(
      /<div role="status"[^>]*>.*?<div class="text-sm">(?:<p class="font-semibold">.*?<\/p>)?<div>(.*?)<\/div>/gs,
    ),
  ].map((match) => textOf(match[1]!));
}

/** 页面上每个 <label> 的文字，按出现顺序。 */
function labels(html: string): string[] {
  return [...html.matchAll(/<label\b[^>]*>(.*?)<\/label>/gs)].map((match) =>
    textOf(match[1]!),
  );
}

/** 全批登记的两个表单（表格上方）：页面上一共四个表单时取前两个。 */
function batchForms(html: string) {
  const all = forms(html);
  expect(all).toHaveLength(4);
  return all.slice(0, 2);
}

/** 页面上全部提交按钮（「下载 CSV」是链接，不算），按出现顺序：文字
 *  （去掉 loading 时给读屏的 sr-only 文案）、是否禁用、是否在转圈。 */
function buttons(html: string) {
  return [
    ...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs),
  ].map((button) => ({
    text: textOf(button[2]!.replace(/<span class="sr-only">.*?<\/span>/, "")),
    disabled: /\bdisabled=""/.test(button[1]!),
    loading: /animate-spin/.test(button[2]!),
  }));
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

  it("每行按 loader 下发值显示行号、户名、完整账号、金额、Worko、Payout、P<seq>-<行号>、状态", () => {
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
        "Worko",
        "Payout",
        "P3-1",
        "Pending transfer",
        // 原因框的 help 带字数计数（POUT-022）。
        "Bank reference (optional)TransferredFailure reasonTransfer failed0/500 characters",
      ],
      [
        "2",
        "Li, Ming",
        "12-3456-0000002-000",
        "NZ$55.00",
        "Worko",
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

describe("批次明细页：历史账号的标记（#1605）", () => {
  it("branchUnregistered 的行：账号格是「账号 + 提示文案」，标记排在等宽字体的账号 span 之后（span 里只有账号）、带警示图标与 warning 色；范围内的行账号格恰好是账号本身", () => {
    const html = renderBatch(WITH_UNREGISTERED);
    const rows = rowHtmls(html);

    // 先断言行数，再比单元格：行漏渲染时下面的比对会变红。
    expect(rows).toHaveLength(2);
    expect(accountCells(html)).toEqual([
      "12-3456-0000000-001Bank / branch number not in the register — verify before paying",
      "12-3456-0000002-000",
    ]);
    // 全页恰好一个标记，在账号不在登记范围内的那一行里。
    expect(html.match(/data-testid="branch-unregistered-badge"/g)).toHaveLength(
      1,
    );
    // 账号 span 里只有账号本身（逐位核对用的等宽字体不被打断）：标记排在
    // 它后面，不塞进去。
    expect(rows[0]).toContain(
      '<span class="whitespace-nowrap font-mono font-medium tabular-nums">12-3456-0000000-001</span>',
    );
    expect(
      rows[0]!.indexOf("</span>"),
    ).toBeLessThan(rows[0]!.indexOf('data-testid="branch-unregistered-badge"'));
    const badge = branchBadge(rows[0]!);
    expect(badge.text).toBe(
      "Bank / branch number not in the register — verify before paying",
    );
    // 警示图标在前（保持 14×14：文案在窄列里折行时 flex 不能把它压扁）、
    // 文案在后；语义 warning 色（浅底、深字）。
    expect(badge.inner).toMatch(
      /^<svg\b[^>]*\bwidth="14"[^>]*\bheight="14"[^>]*\bclass="[^"]*\bshrink-0\b/,
    );
    expect(badge.attrs).toContain("bg-warning-soft");
    expect(badge.attrs).toContain("text-warning");
  });

  it("账号都在登记范围内的行：没有任何标记（先确认两行都渲染了）", () => {
    const html = renderBatch(WITH_LINES);

    expect(accountCells(html)).toEqual([
      "12-3456-0000000-001",
      "12-3456-0000002-000",
    ]);
    expect(html).not.toContain('data-testid="branch-unregistered-badge"');
    expect(html).not.toContain("not in the register");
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

  it("历史账号的标记是中文：「银行 / 支行号不在登记范围内，打款前请人工核对」，范围内的行账号格只有账号", () => {
    const html = renderBatch({ ...WITH_UNREGISTERED, lang: "zh-CN" });
    const rows = rowHtmls(html);

    expect(rows).toHaveLength(2);
    expect(accountCells(html)).toEqual([
      "12-3456-0000000-001银行 / 支行号不在登记范围内，打款前请人工核对",
      "12-3456-0000002-000",
    ]);
    expect(branchBadge(rows[0]!).text).toBe(
      "银行 / 支行号不在登记范围内，打款前请人工核对",
    );
  });
});

describe("批次明细页：逐行登记（#1441）", () => {
  it("待转账的行有两个登记表单：「已转账」只带流水号输入框，「转账失败」只带原因输入框，各自带这一行的 hidden intent 与 lineId", () => {
    const html = renderBatch(WITH_LINES);

    // 两个数据行里只有待转账的第 1 行有表单：表格里正好两个（表格上方
    // 全批登记的两个表单见 #1442 的用例）。
    const rows = rowHtmls(html);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.match(/<form\b/g)).toHaveLength(2);
    expect(rows[1]!.match(/<form\b/g)).toBeNull();
    // 两个表单都 POST 回本页（同源检查与财务门禁在 action 里）。
    const page = "/operator/payouts/payout-3";
    expect(forms(rows[0]!)).toEqual([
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
          // 原因框不带原生 maxLength（POUT-022）：原生截断会把粘贴的
          // 501 字静默剪成 500 字照常登记，超长改由受控输入 + 计数挡。
          { name: "reason", value: "", type: "text", maxLength: "" },
        ],
        buttons: [{ type: "submit", text: "Transfer failed" }],
      },
    ]);
    // 输入框的标签跟着各自的表单。
    expect(labels(rows[0]!)).toEqual(["Bank reference (optional)", "Failure reason"]);
    // 原因框的 help 是字数计数（trim 后的长度，上限同 core 常量）：
    // Field 渲染成一个单独的 <p>，流水号框没有。
    expect(
      recordCell(rows[0]!).match(/<p\b[^>]*>0\/500 characters<\/p>/),
    ).toHaveLength(1);
  });

  // #1607：1280px 下登记列放不下横排（min-w-72 会把表格撑出容器），待
  // 转账行的两个表单竖排（输入框占满列宽、按钮另起一行）；表格上方卡片
  // 里的全批表单列宽够，保持横排。实际宽度由 e2e 断言（jsdom 量不了）。
  it("待转账行的登记表单输入框与按钮竖排（flex-col），全批登记表单保持横排", () => {
    const html = renderBatch(WITH_LINES);

    // 逐行登记的两个表单（待转账行的登记列）里，包住输入框与按钮的
    // span 是竖排的 flex-col，不是横排的 flex。
    const rows = rowHtmls(html);
    const lineForms = [
      ...recordCell(rows[0]!).matchAll(/<form\b[^>]*>(.*?)<\/form>/gs),
    ].map((match) => match[1]!);
    expect(lineForms).toHaveLength(2);
    for (const form of lineForms) {
      expect(form).toContain('<span class="flex flex-col gap-2">');
      expect(form).not.toContain('<span class="flex gap-2">');
    }
    // 全批登记的两个表单（hidden intent 是 batch-*）保持横排。
    const batchForms = [
      ...html.matchAll(/<form\b[^>]*>(.*?)<\/form>/gs),
    ]
      .map((match) => match[1]!)
      .filter((form) => /value="batch-(paid|failed)"/.test(form));
    expect(batchForms).toHaveLength(2);
    for (const form of batchForms) {
      expect(form).toContain('<span class="flex gap-2">');
      expect(form).not.toContain('<span class="flex flex-col gap-2">');
    }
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

  // #1607：登记列在 1280px 下只有约 195px。术语与说明左右两栏时，nowrap
  // 的术语（"Bank reference" / "Failure reason"）占掉大半列宽，说明栏被挤到
  // 约 30px，流水号、原因被拆成每行三四个字符。改成术语在上、说明在下的
  // 单栏竖排：说明占满列宽，按词折行；术语也不 nowrap，不撑列的最小宽度。
  it("已登记行的登记信息竖排：术语在上、说明在下占满列宽，术语不 nowrap", () => {
    const html = renderBatch({
      ...WITH_LINES,
      lines: [WITH_LINES.lines[1]!, FAILED_LINE],
    });

    for (const row of rowHtmls(html)) {
      const cell = recordCell(row);
      const dl = /<dl\b[^>]*class="([^"]*)"/.exec(cell);
      expect(dl).not.toBeNull();
      const dlClasses = dl![1]!.split(/\s+/);
      expect(dlClasses).toContain("flex-col");
      expect(dlClasses.some((c) => c.startsWith("grid-cols-"))).toBe(false);
      const dts = [...cell.matchAll(/<dt\b[^>]*class="([^"]*)"/g)];
      expect(dts.length).toBeGreaterThanOrEqual(3);
      for (const dt of dts) {
        expect(dt[1]!.split(/\s+/)).not.toContain("whitespace-nowrap");
      }
    }
  });

  // #2258 问题 4 拍板选 A：银行流水号整段不折行（#1607 当时给它 break-all
  // 是为了不撑宽列，以 #2258 为准），1280px 下列放不下时靠 DataTable 的
  // 横向滚动容器滚出来看。其余登记信息（操作人、登记时间、原因）照旧折行。
  it("已登记行的银行流水号不折行：dd 带 whitespace-nowrap 和 font-mono、不带 break-all，表格外层是横向滚动容器", () => {
    const html = renderBatch(WITH_LINES);

    const rows = rowHtmls(html);
    expect(rows).toHaveLength(2);
    const cell = recordCell(rows[1]!);
    // 登记格里包含 TX123 的 dd 恰好一个，nowrap 落在它身上。
    const referenceDds = [
      ...cell.matchAll(/<dd\b[^>]*class="([^"]*)"[^>]*>(.*?)<\/dd>/gs),
    ].filter((dd) => textOf(dd[2]!) === "TX123");
    expect(referenceDds).toHaveLength(1);
    const classes = referenceDds[0]![1]!.split(/\s+/);
    expect(classes).toContain("whitespace-nowrap");
    expect(classes).toContain("font-mono");
    expect(classes).not.toContain("break-all");

    // 流水号撑宽的列从表格外层的横向滚动容器滚出来看，不是撑破页面。
    const tableStart = html.indexOf("<table");
    expect(tableStart).toBeGreaterThan(0);
    const wrapOpen = html.lastIndexOf("<div", tableStart);
    expect(wrapOpen).toBeGreaterThan(0);
    expect(attrs(html.slice(wrapOpen, tableStart)).class).toContain(
      "overflow-auto",
    );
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

  // 名字口径（#1690）：登记记录的「操作人」按 loader 下发的串（displayName
  // → 种子预置名 → id 本身）按元素渲染。取名顺序的选择逻辑在 loader 测试
  //（operator.payouts.$payoutId.test.ts）与 helper 测试覆盖。
  it("操作人有 displayName：登记记录的操作人显示 displayName（按「操作人」一行的值断言）", () => {
    const html = renderBatch({
      ...WITH_LINES,
      lines: [
        {
          ...WITH_LINES.lines[1]!,
          record: { ...WITH_LINES.lines[1]!.record!, operatorName: "王操作" },
        },
      ],
    });

    const rows = rowHtmls(html);
    expect(rows).toHaveLength(1);
    expect(recordPairs(recordCell(rows[0]!))).toEqual([
      ["Operator", "王操作"],
      ["Recorded at", "8 Dec 2026, 8:00 pm"],
      ["Bank reference", "TX123"],
    ]);
    expect(html).not.toContain("Unknown user");
  });

  it("操作人没有 displayName（非种子账号）：登记记录的操作人显示 id 本身", () => {
    const html = renderBatch({
      ...WITH_LINES,
      lines: [
        {
          ...WITH_LINES.lines[1]!,
          record: {
            ...WITH_LINES.lines[1]!.record!,
            operatorName: "operator-plain",
          },
        },
      ],
    });

    const rows = rowHtmls(html);
    expect(rows).toHaveLength(1);
    expect(recordPairs(recordCell(rows[0]!))).toEqual([
      ["Operator", "operator-plain"],
      ["Recorded at", "8 Dec 2026, 8:00 pm"],
      ["Bank reference", "TX123"],
    ]);
    expect(html).not.toContain("Unknown user");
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
    [
      "batchAlreadyRecorded",
      "Every line in this batch already has a transfer result (someone else may have just recorded it), so nothing was recorded. Check each line's current status.",
    ],
  ])("action 返回 %s：表格上方一条 role=\"alert\"，只显示这一种错误的固定文案", (error, message) => {
    const html = renderBatch(WITH_LINES, { error });

    expect(alertTexts(html)).toEqual([message]);
    // 提示在表格之前（财务先看到为什么被拒，再对照表格改）；被拒的行
    // 还在，两个登记表单照样可用。
    const alertAt = html.indexOf('role="alert"');
    expect(alertAt).toBeGreaterThanOrEqual(0);
    expect(alertAt).toBeLessThan(html.indexOf("<table"));
    // 被拒的行还在，登记表单照样可用：全批的两个 + 行内的两个。
    expect(forms(html)).toHaveLength(4);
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
    expect(forms(html)).toHaveLength(4);
    expect(headers(html)).toHaveLength(9);
  });
});

describe("批次明细页：逐行登记的 zh-CN 文案", () => {
  it("按钮、输入框标签与登记信息的术语随语言切换", () => {
    const html = renderBatch({ ...WITH_LINES, lang: "zh-CN" });

    expect(
      forms(rowHtmls(html)[0]!).map((form) => form.buttons.map((button) => button.text)),
    ).toEqual([["已转账"], ["转账失败"]]);
    expect(labels(rowHtmls(html)[0]!)).toEqual(["银行流水号（选填）", "失败原因"]);
    // 字数计数的中文文案（POUT-022）。
    expect(
      recordCell(rowHtmls(html)[0]!).match(/<p\b[^>]*>0\/500 字<\/p>/),
    ).toHaveLength(1);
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

  it("整批登记全部跳过的提示是中文", () => {
    const html = renderBatch(
      { ...WITH_LINES, lang: "zh-CN" },
      { error: "batchAlreadyRecorded" },
    );

    expect(alertTexts(html)).toEqual([
      "这一批的每一行都已登记过转账结果（可能已被他人登记），本次没有登记任何行。请查看各行最新状态。",
    ]);
  });
});

/** 全部行都已登记过的批次（没有待转账的行）：全批登记卡片不再显示
 *  （REF-052）。 */
const ALL_RECORDED: LoaderData = {
  ...WITH_LINES,
  lines: [WITH_LINES.lines[1]!, FAILED_LINE],
};

/** 部分行已登记的批次：一行待转账、一行登记过。卡片照常显示（还有可
 *  登记的行）。 */
const PARTIALLY_RECORDED: LoaderData = {
  ...WITH_LINES,
  lines: [WITH_LINES.lines[0]!, FAILED_LINE],
};

/** 页面上全批登记的两个表单：各带自己的 hidden intent 和一个输入框，不
 *  带 lineId（全批 intent 不读行）。两个表单都 POST 回本页。 */
const BATCH_FORMS = [
  {
    method: "post",
    action: "/operator/payouts/payout-3",
    inputs: [
      { name: "intent", value: "batch-paid", type: "hidden", maxLength: "" },
      { name: "reference", value: "", type: "text", maxLength: "50" },
    ],
    buttons: [{ type: "submit", text: "Mark all as transferred" }],
  },
  {
    method: "post",
    action: "/operator/payouts/payout-3",
    inputs: [
      { name: "intent", value: "batch-failed", type: "hidden", maxLength: "" },
      // 不带原生 maxLength（POUT-022，同逐行的原因框）：超长由受控输入
      // 加字数计数挡，见逐行登记的用例。
      { name: "reason", value: "", type: "text", maxLength: "" },
    ],
    buttons: [{ type: "submit", text: "Mark all as transfer failed" }],
  },
];

describe("批次明细页：全批登记（#1442）", () => {
  it("表格上方有全批登记卡片：「全批已转账」只带流水号输入框，「全批转账失败」只带原因输入框，各渲染一次，都不带 lineId", () => {
    const html = renderBatch(WITH_LINES);

    // 页面上一共四个表单：全批的两个在前（表格上方），待转账那一行的
    // 两个在表格里。全批的表单不带 lineId：登记哪些行由 core 决定。
    const all = forms(html);
    expect(all).toHaveLength(4);
    expect(all.slice(0, 2)).toEqual(BATCH_FORMS);
    // 两个表单都在表格之前、页面标题之后。
    const lastBatchFormAt = html.lastIndexOf("</form>", html.indexOf("<table"));
    expect(html.indexOf("<h1")).toBeLessThan(html.indexOf("<form"));
    expect(lastBatchFormAt).toBeGreaterThan(html.indexOf("<h1"));
    expect(html.indexOf("<table")).toBeGreaterThan(html.indexOf('value="batch-failed"'));
    // 输入框的标签跟着各自的表单（前两个是全批的）。
    expect(labels(html)).toEqual([
      "Bank reference (optional, written to every line)",
      "Failure reason (one reason for every line)",
      "Bank reference (optional)",
      "Failure reason",
    ]);
    // 没有提交被拒也没有登记结果：两种提示都不出现。
    expect(html).not.toMatch(/role="alert"/);
    expect(html).not.toMatch(/role="status"/);
  });

  it("卡片有标题和说明：只登记仍是待转账的行，已登记过的行保持不变", () => {
    const html = renderBatch(WITH_LINES);

    expect(html.match(/<h2\b[^>]*>(.*?)<\/h2>/gs)).toHaveLength(2);
    expect(html.match(/<h2\b[^>]*>(.*?)<\/h2>/gs)!.map((title) => textOf(title))).toEqual([
      "Record the whole batch",
      "Batch lines",
    ]);
    expect(html).toContain(
      "Only lines still pending transfer are recorded. Lines that already have a transfer result are left as they are and skipped.",
    );
  });

  it("所有行都已登记过：批次行表格照常渲染，不再有「Record the whole batch」卡片和它的两个表单", () => {
    const html = renderBatch(ALL_RECORDED);

    // 先断言目标区域存在（#1101）：批次行表格（九列表头 + 两行数据）
    // 照常渲染，只是卡片消失。
    expect(headers(html)).toHaveLength(9);
    expect(rowHtmls(html)).toHaveLength(2);
    expect(html).toContain("Batch lines");
    // 卡片和它的两个表单都不渲染。
    expect(html).not.toContain("Record the whole batch");
    expect(forms(html)).toEqual([]);
  });

  it("部分行已登记：还有待登记行，全批登记卡片照常显示", () => {
    const html = renderBatch(PARTIALLY_RECORDED);

    const all = forms(html);
    // 全批的两个表单在前，待登记那一行的两个行内表单在表格里。
    expect(all).toHaveLength(4);
    expect(all.slice(0, 2)).toEqual(BATCH_FORMS);
    expect(html).toContain("Record the whole batch");
    expect(rowHtmls(html)).toHaveLength(2);
  });

  it("旧批次（没有批次行）：没有全批登记的表单", () => {
    const html = renderBatch(LEGACY);

    expect(headers(html)).toHaveLength(9);
    expect(forms(html)).toEqual([]);
    expect(html).not.toContain("Record the whole batch");
  });

  it("action 返回 batchResult：表格上方恰好一条 role=\"status\"，完整文案是「已登记 2 行，跳过 1 行」的对应英文，没有 role=\"alert\"", () => {
    const html = renderBatch(WITH_LINES, { batchResult: { recorded: 2, skipped: 1 } });

    expect(html.match(/ role="status"/g)).toHaveLength(1);
    expect(statusTexts(html)).toEqual(["Lines recorded: 2, lines skipped: 1"]);
    expect(html).not.toMatch(/role="alert"/);
    // 提示在全批登记的表单之前（财务先看到登记结果，再看表格）；两个
    // 表单照样可用。
    const statusAt = html.indexOf('role="status"');
    expect(statusAt).toBeGreaterThanOrEqual(0);
    expect(statusAt).toBeLessThan(html.indexOf("<form"));
    expect(forms(html).slice(0, 2)).toEqual(BATCH_FORMS);
  });

  it("登记 0 行、跳过 N 行：提示照常显示两个数（不是「已登记 N 行」）", () => {
    const html = renderBatch(ALL_RECORDED, { batchResult: { recorded: 0, skipped: 2 } });

    expect(statusTexts(html)).toEqual(["Lines recorded: 0, lines skipped: 2"]);
  });

  it("提示里只有登记数与跳过数：role=\"status\" 的标记里没有任何输入框或用户填过的值（ADR 0013）", () => {
    const html = renderBatch(WITH_LINES, { batchResult: { recorded: 2, skipped: 1 } });

    const start = html.indexOf('role="status"');
    const end = html.indexOf("<form", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const markup = html.slice(start, end);
    expect(markup).not.toMatch(/<input\b/);
    expect(markup).not.toContain("TX123");
    expect(markup).not.toContain("Account closed");
  });

  it.each([
    ["登记数是负数", { batchResult: { recorded: -1, skipped: 1 } }],
    ["跳过数是小数", { batchResult: { recorded: 1, skipped: 0.5 } }],
    ["登记数是字符串", { batchResult: { recorded: "2", skipped: 1 } }],
    ["缺跳过数", { batchResult: { recorded: 2 } }],
    ["null", { batchResult: null }],
    ["字符串", { batchResult: "2/1" }],
    ["数组", { batchResult: [2, 1] }],
    ["没有 batchResult 键的对象", { ok: true }],
  ])("actionData 是%s：没有提示，页面照常渲染（不 500，同 #226）", (_label, actionData) => {
    const html = renderBatch(WITH_LINES, actionData);

    expect(html).not.toMatch(/role="status"/);
    expect(html).not.toMatch(/role="alert"/);
    expect(forms(html).slice(0, 2)).toEqual(BATCH_FORMS);
    expect(headers(html)).toHaveLength(9);
  });

  it("action 返回 batchReasonRequired（全批转账失败没填原因）：一条 role=\"alert\"，固定文案说的是全批，不是某一行", () => {
    const html = renderBatch(WITH_LINES, { error: "batchReasonRequired" });

    expect(alertTexts(html)).toEqual([
      "Enter a failure reason before marking the whole batch as transfer failed.",
    ]);
    expect(html).not.toMatch(/role="status"/);
  });

  it("全批已转账提交中：这个按钮转圈并禁用，另一个全批按钮和行内的登记按钮都禁用（防重复提交）", () => {
    const form = new FormData();
    form.set("intent", "batch-paid");
    form.set("reference", "TX");
    navigationState.formData = form;
    const html = renderBatch(WITH_LINES);

    // 按钮按出现顺序：全批两个，行内两个。转圈的那个带读屏文案 Saving。
    expect(buttons(html)).toEqual([
      { text: "Mark all as transferred", disabled: true, loading: true },
      { text: "Mark all as transfer failed", disabled: true, loading: false },
      { text: "Transferred", disabled: true, loading: false },
      { text: "Transfer failed", disabled: true, loading: false },
    ]);
    expect(html.match(/<span class="sr-only">Saving<\/span>/g)).toHaveLength(1);
  });

  it("全批转账失败提交中：转圈的是「全批转账失败」，其余三个登记按钮禁用", () => {
    const form = new FormData();
    form.set("intent", "batch-failed");
    form.set("reason", "Account closed");
    navigationState.formData = form;
    const html = renderBatch(WITH_LINES);

    expect(buttons(html)).toEqual([
      { text: "Mark all as transferred", disabled: true, loading: false },
      { text: "Mark all as transfer failed", disabled: true, loading: true },
      { text: "Transferred", disabled: true, loading: false },
      { text: "Transfer failed", disabled: true, loading: false },
    ]);
    expect(html.match(/<span class="sr-only">Saving<\/span>/g)).toHaveLength(1);
  });

  it("行内表单提交中（不带全批 intent）：那一行的两个按钮转圈，全批的两个按钮禁用", () => {
    const form = new FormData();
    form.set("intent", "line-paid");
    form.set("lineId", "line-1");
    navigationState.formData = form;
    const html = renderBatch(WITH_LINES);

    expect(buttons(html)).toEqual([
      { text: "Mark all as transferred", disabled: true, loading: false },
      { text: "Mark all as transfer failed", disabled: true, loading: false },
      { text: "Transferred", disabled: true, loading: true },
      { text: "Transfer failed", disabled: true, loading: true },
    ]);
  });

  it("别的表单在提交（不带 intent / lineId）：登记按钮都不转圈", () => {
    const form = new FormData();
    form.set("lang", "zh-CN");
    navigationState.formData = form;
    const html = renderBatch(WITH_LINES);

    expect(buttons(html).map((button) => button.loading)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});

describe("批次明细页：全批登记的 zh-CN 文案", () => {
  it("卡片标题、按钮与输入框标签随语言切换", () => {
    const html = renderBatch({ ...WITH_LINES, lang: "zh-CN" });

    expect(
      forms(html)
        .slice(0, 2)
        .map((form) => form.buttons.map((button) => button.text)),
    ).toEqual([["全批已转账"], ["全批转账失败"]]);
    expect(labels(html)).toEqual([
      "银行流水号（选填，每一行都记这一个）",
      "失败原因（全批用同一个原因）",
      "银行流水号（选填）",
      "失败原因",
    ]);
    expect(html).toContain(">全批登记</h2>");
    expect(html).not.toContain("Mark all as transferred");
    expect(html).not.toContain("Record the whole batch");
  });

  it("登记结果的提示是中文，两个数各出现在自己的位置", () => {
    const html = renderBatch(
      { ...WITH_LINES, lang: "zh-CN" },
      { batchResult: { recorded: 2, skipped: 1 } },
    );

    expect(statusTexts(html)).toEqual(["已登记 2 行，跳过 1 行"]);
    expect(html).not.toContain("Lines recorded");
  });

  it("全批转账失败没填原因的提示是中文，说的是全批", () => {
    const html = renderBatch(
      { ...WITH_LINES, lang: "zh-CN" },
      { error: "batchReasonRequired" },
    );

    expect(alertTexts(html)).toEqual(["登记「全批转账失败」必须填写原因。"]);
  });
});
