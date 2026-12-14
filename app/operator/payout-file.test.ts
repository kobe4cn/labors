// Payout 批次的付款文件（#1310，ADR 0015）：CSV 的 BOM、表头、CRLF、
// 金额、行数与行内容和批次行逐一对应，以及 RFC 4180 转义和公式注入
// 防护。恶意输入用例集的接线在 app/test/malicious-inputs.test.ts。
import { describe, expect, it } from "vitest";

import {
  PAYOUT_CODE,
  PAYOUT_PARTICULARS,
  buildPayoutCsv,
  csvField,
  payoutReference,
} from "./payout-file";

const HEADER = "Payee name,Account number,Amount,Particulars,Code,Reference";
const BOM = "﻿";

/** 去掉整格包裹的双引号，还原内部写成两个的双引号。 */
function unquote(field: string): string {
  return field.startsWith('"') && field.endsWith('"')
    ? field.slice(1, -1).replaceAll('""', '"')
    : field;
}

function line(
  lineNo: number,
  accountName: string,
  accountNumber: string,
  amount: number,
) {
  return { lineNo, accountName, accountNumber, amount };
}

/**
 * 测试用的 RFC 4180 解析（断言用，不进正式代码）：按 CRLF 切行、识别
 * 双引号包裹的字段。实现漏了转义时，含逗号 / 换行的户名会被拆成多列
 * 或多行，解回来的字段数和内容就对不上。
 */
function parseCsv(raw: string): string[][] {
  // 文件开头的 BOM 不属于第一个字段（表格软件同样会剥掉它）。
  const text = raw.startsWith(BOM) ? raw.slice(BOM.length) : raw;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else {
      field += char;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

describe("payoutReference", () => {
  it("批次序号加行号：P<seq>-<行号>（网银栏位限 12 字符，不用 uuid）", () => {
    expect(payoutReference(3, 1)).toBe("P3-1");
    expect(payoutReference(12, 7)).toBe("P12-7");
    // 常量本身也都在 12 字符以内
    expect(PAYOUT_PARTICULARS).toBe("Labors");
    expect(PAYOUT_CODE).toBe("Payout");
    expect(PAYOUT_PARTICULARS.length).toBeLessThanOrEqual(12);
    expect(PAYOUT_CODE.length).toBeLessThanOrEqual(12);
    expect(payoutReference(999, 99).length).toBeLessThanOrEqual(12);
  });
});

describe("csvField", () => {
  it("普通文本原样输出，不加引号", () => {
    expect(csvField("Demo Worker")).toBe("Demo Worker");
    expect(csvField("12-3456-0000000-001")).toBe("12-3456-0000000-001");
    expect(csvField("张 三")).toBe("张 三");
  });

  it("空串输出空字段", () => {
    expect(csvField("")).toBe("");
  });

  it("含逗号：整格加双引号", () => {
    expect(csvField("Doe, Jane")).toBe('"Doe, Jane"');
  });

  it("含双引号：整格加引号，内部的双引号写成两个", () => {
    expect(csvField('He said "hi"')).toBe('"He said ""hi"""');
  });

  it("含 LF / CR / CRLF：整格加引号，换行原样保留在引号里", () => {
    expect(csvField("a\nb")).toBe('"a\nb"');
    expect(csvField("a\rb")).toBe('"a\rb"');
    expect(csvField("a\r\nb")).toBe('"a\r\nb"');
  });

  it.each([
    ["=", "=1+1"],
    ["+", "+1+1"],
    ["-", "-1+1"],
    ["@", "@SUM(A1)"],
    ["TAB", "\t=1+1"],
    ["CR", "\r=1+1"],
  ])("以 %s 开头：前面加 ' 防公式注入（%j）", (_label, value) => {
    expect(unquote(csvField(value))).toBe(`'${value}`);
  });

  it("公式前缀同时含逗号：先加 '，再按 RFC 4180 整格加引号", () => {
    expect(csvField("=1+1,2")).toBe('"\'=1+1,2"');
    // CR 开头：加 ' 之后仍含 CR，照样加引号
    expect(csvField("\r=1+1")).toBe('"\'\r=1+1"');
  });

  it("公式符号不在首位：不加 '（只是普通文本）", () => {
    expect(csvField("1+1")).toBe("1+1");
    expect(csvField("a=b")).toBe("a=b");
    expect(csvField("a@b")).toBe("a@b");
  });

  it.each([
    ["数字", 42],
    ["null", null],
    ["undefined", undefined],
    ["对象", {}],
    ["数组", ["=1+1"]],
  ])("非字符串（%s）：当空串处理，不强转成字符串", (_label, value) => {
    expect(csvField(value)).toBe("");
  });
});

describe("buildPayoutCsv", () => {
  const LINES = [
    line(1, "Demo Worker", "12-3456-0000000-001", 12345),
    line(2, "Worker 2", "12-3456-0000002-000", 500),
  ];

  it("UTF-8 带 BOM，表头六列，行尾 CRLF", () => {
    const csv = buildPayoutCsv({ seq: 1 }, LINES);
    expect(csv.startsWith(`${BOM}${HEADER}\r\n`)).toBe(true);
    expect(csv.split("\r\n")).toHaveLength(4);
    // 除了 CRLF，没有别的换行
    expect(csv.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
  });

  it("金额写成两位小数的元：0.00、0.05、123.45、1000.00（不带 NZ$ 和千分位）", () => {
    const csv = buildPayoutCsv(
      { seq: 1 },
      [
        line(1, "A", "12-3456-0000001-000", 0),
        line(2, "B", "12-3456-0000002-000", 5),
        line(3, "C", "12-3456-0000003-000", 12345),
        line(4, "D", "12-3456-0000004-000", 100000),
      ],
    );
    const [, ...rows] = parseCsv(csv);
    expect(rows.map((row) => row[2])).toEqual(["0.00", "0.05", "123.45", "1000.00"]);
  });

  it("行数和内容与批次行逐一对应：户名、完整账号、Labors、Payout、P<seq>-<行号>", () => {
    const csv = buildPayoutCsv({ seq: 7 }, LINES);
    const [header, ...rows] = parseCsv(csv);
    expect(header).toEqual([
      "Payee name",
      "Account number",
      "Amount",
      "Particulars",
      "Code",
      "Reference",
    ]);
    expect(rows).toEqual([
      ["Demo Worker", "12-3456-0000000-001", "123.45", "Labors", "Payout", "P7-1"],
      ["Worker 2", "12-3456-0000002-000", "5.00", "Labors", "Payout", "P7-2"],
    ]);
  });

  it("行按行号升序输出，与传入顺序无关；每行的 Reference 用自己的行号", () => {
    const csv = buildPayoutCsv({ seq: 2 }, [LINES[1]!, LINES[0]!, line(10, "W", "x", 1)]);
    const [, ...rows] = parseCsv(csv);
    expect(rows.map((row) => row[5])).toEqual(["P2-1", "P2-2", "P2-10"]);
  });

  it("lines 为空：只输出 BOM 和表头", () => {
    expect(buildPayoutCsv({ seq: 4 }, [])).toBe(`${BOM}${HEADER}\r\n`);
  });

  it("户名里的逗号、引号、换行按 RFC 4180 转义，解回来仍是原值（不会多出列或行）", () => {
    const names = ["Doe, Jane", 'He said "hi"', "Line one\nLine two", "O\\'Neil 张三"];
    const csv = buildPayoutCsv(
      { seq: 1 },
      names.map((name, index) => line(index + 1, name, `12-3456-000000${index + 1}-000`, 100 + index)),
    );
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(names.length + 1);
    const [, ...body] = rows;
    expect(body.map((row) => row[0])).toEqual(names);
    for (const row of body) {
      expect(row).toHaveLength(6);
    }
  });

  it("户名以 = + - @ TAB CR 开头：前面加 '，解回来的首字符是 '", () => {
    const names = ["=cmd|' /C calc'!A0", "+1+1", "-2+3", "@SUM(1+9)*cmd", "\t=1+1", "\r=1+1"];
    const csv = buildPayoutCsv(
      { seq: 1 },
      names.map((name, index) => line(index + 1, name, "12-3456-0000000-001", 100)),
    );
    const [, ...rows] = parseCsv(csv);
    expect(rows).toHaveLength(names.length);
    expect(rows.map((row) => row[0].slice(1))).toEqual(names);
    for (const row of rows) {
      expect(row[0]!.startsWith("'")).toBe(true);
    }
  });

  it("账号快照同样过 csvField（建批快照来自 Worker 输入，不默认它干净）", () => {
    const csv = buildPayoutCsv({ seq: 1 }, [line(1, "A", '=1,"x"', 100)]);
    const [, ...rows] = parseCsv(csv);
    expect(rows[0]!.slice(0, 2)).toEqual(["A", `'=1,"x"`]);
  });
});
