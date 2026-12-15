// 新西兰银行 / 支行号范围表的校验（#1604，#1511 拆 1/3，ADR 0015）：
// 区间内 / 区间外的判定、区间边界、范围表本身、只认规范形各一组用例。
// 恶意输入类别（控制字符、反斜杠、非 ASCII 近形字符、空串 / 超长、
// 非字符串）在 app/test/malicious-inputs.test.ts。
import { describe, expect, it } from "vitest";

import { parseNzBankAccount } from "./bank-account";
import {
  NZ_BANK_BRANCH_RANGES,
  isRegisteredNzBankBranch,
} from "./nz-bank-branches";

/** 把「银行代码-支行号」补齐成规范形账号：账号段、后缀段随便给一组。 */
function account(bankBranch: string): string {
  return `${bankBranch}-0000000-000`;
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

/**
 * #1604 实现指引列出的参考区间，原样照抄一份（独立于范围表的第二次
 * 转写），并上 Payments NZ 登记表 2026-11-27 版里落在这些区间外的在册
 * 支行（#1628 验收补）：表里的数字区间渲染回 `NNNN-NNNN` 必须和它逐字
 * 相同。
 */
const REFERENCE_RANGES = [
  "01: 0001-0999, 1100-1199, 1800-1899, 6150-6150",
  "02: 0001-0999, 1200-1299, 2025-2055",
  "03: 0001-0999, 1300-1399, 1500-1599, 1700-1799, 1900-1999, 5050-5050, 7355-7355",
  "04: 2014-2024",
  "05: 8884-8889",
  "06: 0001-0999, 1400-1499",
  "08: 6500-6599",
  "09: 0000-0000",
  "10: 5165-5169",
  "11: 5000-6499, 6600-8999",
  "12: 3000-3299, 3400-3499, 3600-3699",
  "13: 4900-4999",
  "14: 4700-4799",
  "15: 3900-3999",
  "16: 4400-4499",
  "17: 3300-3399",
  "18: 3500-3599",
  "19: 4600-4649",
  "20: 4100-4199",
  "21: 4800-4899",
  "22: 4000-4049",
  "23: 3700-3799",
  "24: 4300-4349",
  "25: 2500-2599",
  "26: 2600-2699",
  "27: 3800-3849",
  "28: 2100-2149",
  "29: 2150-2299",
  "30: 2900-2949",
  "31: 2800-2849",
  "33: 6700-6799",
  "35: 2400-2499",
  "38: 9000-9499",
  "88: 8800-8805",
];

describe("isRegisteredNzBankBranch", () => {
  // 验收标准的六家银行：每家一个区间内、一个区间外的用例。
  it.each([
    { bankBranch: "01-0001", registered: true },
    { bankBranch: "01-2000", registered: false },
    { bankBranch: "02-1250", registered: true },
    { bankBranch: "02-5000", registered: false },
    { bankBranch: "03-1587", registered: true },
    { bankBranch: "03-9876", registered: false },
    { bankBranch: "06-0901", registered: true },
    { bankBranch: "06-2000", registered: false },
    { bankBranch: "12-3456", registered: true },
    { bankBranch: "12-9999", registered: false },
    { bankBranch: "38-9000", registered: true },
    { bankBranch: "38-0001", registered: false },
  ])("$bankBranch → $registered", ({ bankBranch, registered }) => {
    expect(isRegisteredNzBankBranch(account(bankBranch))).toBe(registered);
  });

  // 登记表 2026-11-27 版里在册、但不在 IRD 区间内的支行（#1628 验收补）：
  // 硬拒会让这些银行的 Worker 填不了收款账户。
  it.each([
    { bankBranch: "01-6150", registered: true },
    { bankBranch: "02-2025", registered: true },
    { bankBranch: "02-2055", registered: true },
    { bankBranch: "02-2056", registered: false },
    { bankBranch: "03-5050", registered: true },
    { bankBranch: "03-7355", registered: true },
    { bankBranch: "04-2014", registered: true },
    { bankBranch: "04-2024", registered: true },
    { bankBranch: "04-2025", registered: false },
    { bankBranch: "05-8884", registered: true },
    { bankBranch: "10-5165", registered: true },
    { bankBranch: "88-8800", registered: true },
    { bankBranch: "88-8805", registered: true },
    { bankBranch: "88-8806", registered: false },
  ])("登记表补充 $bankBranch → $registered", ({ bankBranch, registered }) => {
    expect(isRegisteredNzBankBranch(account(bankBranch))).toBe(registered);
  });

  it("银行代码不在表里一律 false（如 99；00–99 里不在表里的逐个查）", () => {
    expect(isRegisteredNzBankBranch("99-0001-0000000-000")).toBe(false);
    expect(Object.hasOwn(NZ_BANK_BRANCH_RANGES, "99")).toBe(false);
    for (let code = 0; code <= 99; code += 1) {
      const bank = String(code).padStart(2, "0");
      if (Object.hasOwn(NZ_BANK_BRANCH_RANGES, bank)) {
        continue;
      }
      for (const branch of ["0000", "0001", "3456", "9999"]) {
        expect(
          isRegisteredNzBankBranch(account(`${bank}-${branch}`)),
          `${bank}-${branch}`,
        ).toBe(false);
      }
    }
  });

  it("每个区间的起、止两端都在内，起的前一个、止的后一个都不在内", () => {
    let checked = 0;
    for (const [bank, ranges] of Object.entries(NZ_BANK_BRANCH_RANGES)) {
      for (const [from, to] of ranges) {
        checked += 1;
        expect(
          isRegisteredNzBankBranch(account(`${bank}-${pad4(from)}`)),
          `${bank}-${pad4(from)}`,
        ).toBe(true);
        expect(
          isRegisteredNzBankBranch(account(`${bank}-${pad4(to)}`)),
          `${bank}-${pad4(to)}`,
        ).toBe(true);
        if (from > 0) {
          expect(
            isRegisteredNzBankBranch(account(`${bank}-${pad4(from - 1)}`)),
            `${bank}-${pad4(from - 1)}`,
          ).toBe(false);
        }
        if (to < 9999) {
          expect(
            isRegisteredNzBankBranch(account(`${bank}-${pad4(to + 1)}`)),
            `${bank}-${pad4(to + 1)}`,
          ).toBe(false);
        }
      }
    }
    // 表不是空的，上面的循环确实跑过（否则整条用例空过）。
    expect(checked).toBeGreaterThan(0);
  });

  it("只查本银行的区间：支行号落在别家银行的区间里不算", () => {
    for (const bankBranch of [
      "08-0001", // 0001 在 01 / 02 / 03 / 06 的区间里，08 只有 6500-6599
      "12-0901",
      "38-3456", // 3456 在 12 的区间里，38 只有 9000-9499
      "11-9000", // 9000 在 38 的区间里，11 到 8999 为止
      "09-0001", // 09 只有 0000
    ]) {
      expect(isRegisteredNzBankBranch(account(bankBranch)), bankBranch).toBe(
        false,
      );
    }
  });

  it("只看银行代码和支行号：账号段、后缀段是什么都不影响", () => {
    expect(isRegisteredNzBankBranch("01-0001-0000000-000")).toBe(true);
    expect(isRegisteredNzBankBranch("01-0001-9999999-999")).toBe(true);
    expect(isRegisteredNzBankBranch("01-2000-0000000-000")).toBe(false);
    expect(isRegisteredNzBankBranch("01-2000-9999999-999")).toBe(false);
  });

  it("接在 parseNzBankAccount 之后用：规范化成功的值按范围判定，规范化失败的输入直接给它也 false", () => {
    for (const raw of [
      "12 3456 7654367 00",
      "123456765436700",
      " 12-3456-7654367-000 ",
    ]) {
      const parsed = parseNzBankAccount(raw);
      expect(parsed, JSON.stringify(raw)).toEqual({
        ok: true,
        value: "12-3456-7654367-000",
      });
      if (parsed.ok) {
        expect(isRegisteredNzBankBranch(parsed.value), JSON.stringify(raw)).toBe(
          true,
        );
      }
    }
    for (const raw of [
      "12-3456-7654367-00\n",
      "12_3456_7654367_000",
      "１２-３４５６-７６５４３６７-０００",
    ]) {
      expect(parseNzBankAccount(raw), JSON.stringify(raw)).toEqual({
        ok: false,
      });
      expect(isRegisteredNzBankBranch(raw), JSON.stringify(raw)).toBe(false);
    }
  });

  it("parseNzBankAccount 认、但不是规范形的写法一律 false", () => {
    const notNormalized = [
      "01 0001 0000000 000", // 空格分隔
      "01-0001 0000000-000", // 分隔符混用
      "0100010000000000", // 连续 16 位
      "010001000000000", // 连续 15 位
      "01-0001-0000000-00", // 2 位后缀（没左补 0）
      " 01-0001-0000000-000", // 首尾的普通空格
      "01-0001-0000000-000 ",
    ];
    for (const input of notNormalized) {
      // 挡下只是因为写法不是规范形：规范化之后是同一个区间内账号。
      expect(parseNzBankAccount(input), JSON.stringify(input)).toEqual({
        ok: true,
        value: "01-0001-0000000-000",
      });
      expect(isRegisteredNzBankBranch(input), JSON.stringify(input)).toBe(
        false,
      );
    }
  });

  it("位数不对、缺段一律 false", () => {
    const wrongShape = [
      "",
      "01",
      "01-0001",
      "01-0001-0000000",
      "1-0001-0000000-000", // 银行代码 1 位
      "010-0001-0000000-000", // 银行代码 3 位
      "01-001-0000000-000", // 支行 3 位
      "01-00011-0000000-000", // 支行 5 位
      "01-0001-000000-000", // 账号 6 位
      "01-0001-00000000-000", // 账号 8 位
      "01-0001-0000000-00", // 后缀 2 位
      "01-0001-0000000-0000", // 后缀 4 位
      "01--0000000-000", // 缺支行
      "01-0001--000", // 缺账号
    ];
    for (const input of wrongShape) {
      expect(isRegisteredNzBankBranch(input), JSON.stringify(input)).toBe(
        false,
      );
    }
  });

  it("前后夹带别的字符一律 false（正则整串匹配）", () => {
    const padded = [
      "x01-0001-0000000-000",
      "01-0001-0000000-000x",
      "+01-0001-0000000-000",
      "-01-0001-0000000-000",
      "01-0001-0000000-000-",
      "01-0001-0000000-000\n",
      "\n01-0001-0000000-000",
      "01-0001-0000000-000\r\n",
      "01-0001-0000000-000.",
      "账号 01-0001-0000000-000",
      "01-0001-0000000-000,02-0001-0000000-000",
    ];
    for (const input of padded) {
      expect(isRegisteredNzBankBranch(input), JSON.stringify(input)).toBe(
        false,
      );
    }
  });

  it("往区间内账号里塞任意字符、或把连字符换成别的字符：一律 false", () => {
    const valid = "01-0001-0000000-000";
    const characters = [
      // 控制字符：C0（含 TAB / LF / CR / NUL）、DEL、C1。
      "\t",
      "\n",
      "\r",
      "\0",
      "\x1f",
      "\u007f",
      "\u0085",
      // 空白近形与不可见字符：不换行空格、全角空格、零宽字符、BOM、
      // 行分隔符、双向控制符。
      "\u00a0",
      "\u3000",
      "\u200b",
      "\u200d",
      "\ufeff",
      "\u2028",
      "\u202e",
      // 单独的代理字符。
      "\ud800",
      // 普通空格、斜杠、反斜杠、别的分隔符、任意字符。
      " ",
      "/",
      "\\",
      "_",
      ".",
      "+",
      "x",
      "0",
      // 连字符的近形字符：U+2010–U+2015、U+2212、全角 U+FF0D。
      "\u2010",
      "\u2011",
      "\u2012",
      "\u2013",
      "\u2014",
      "\u2015",
      "\u2212",
      "\uff0d",
    ];
    const splice = [
      (text: string, ch: string) => ch + text, // 开头
      (text: string, ch: string) => text + ch, // 结尾
      // 规范形下标：银行 0–1、连字符 2、支行 3–6、连字符 7、账号 8–14、
      // 连字符 15、后缀 16–18。
      (text: string, ch: string) => text.slice(0, 2) + ch + text.slice(2), // 银行代码后多一个
      (text: string, ch: string) => text.slice(0, 2) + ch + text.slice(3), // 换掉第 1 个连字符
      (text: string, ch: string) => text.slice(0, 6) + ch + text.slice(7), // 换掉第 2 个连字符
      (text: string, ch: string) =>
        text.slice(0, 15) + ch + text.slice(16), // 换掉第 3 个连字符
      (text: string, ch: string) => text.slice(0, 4) + ch + text.slice(4), // 支行号中间
      (text: string, ch: string) => text.slice(0, 10) + ch + text.slice(10), // 账号段中间
      (text: string, ch: string) => text.slice(0, 17) + ch + text.slice(17), // 后缀中间
    ];
    for (const ch of characters) {
      for (const make of splice) {
        const variant = make(valid, ch);
        expect(variant, JSON.stringify(variant)).not.toBe(valid);
        expect(isRegisteredNzBankBranch(variant), JSON.stringify(variant)).toBe(
          false,
        );
      }
    }
  });

  it("只认 ASCII 数字：全角、阿拉伯-印度、天城文、上标、数学粗体的数字近形字符一律 false", () => {
    const valid = "01-0001-0000000-000";
    const asciiDigits = "0123456789";
    const lookalikeDigits = [
      "０１２３４５６７８９", // 全角
      "٠١٢٣٤٥٦٧٨٩", // 阿拉伯-印度文数字
      "۰۱۲۳۴۵۶۷۸۹", // 扩展阿拉伯-印度文数字
      "०१२३४५६७८९", // 天城文数字
      "⁰¹²³⁴⁵⁶⁷⁸⁹", // 上标数字
      "𝟎𝟏𝟐𝟑𝟒𝟓𝟔𝟕𝟖𝟗", // 数学粗体数字（代理对）
    ];
    for (const digits of lookalikeDigits) {
      const table = [...digits];
      expect(table.length, digits).toBe(10);
      const variant = [...valid]
        .map((ch) => {
          const index = asciiDigits.indexOf(ch);
          return index === -1 ? ch : table[index];
        })
        .join("");
      // 用例本身不是空串、位数对得上，不是靠「什么都不匹配」过的。
      expect([...variant].length, digits).toBe([...valid].length);
      expect(isRegisteredNzBankBranch(variant), digits).toBe(false);
    }
    // 只有一位换成近形字符也不行。
    expect(isRegisteredNzBankBranch("０1-0001-0000000-000")).toBe(false);
    expect(isRegisteredNzBankBranch("01-０001-0000000-000")).toBe(false);
    expect(isRegisteredNzBankBranch("01-0001-0000000-０00")).toBe(false);
  });

  it("超长串一律 false（区间内账号夹在里面也不行）", () => {
    const valid = "01-0001-0000000-000";
    for (const input of [
      valid.repeat(100),
      "0".repeat(10_000) + valid,
      valid + "0".repeat(10_000),
      `x${valid}`.repeat(600),
    ]) {
      expect(input.length).toBeGreaterThan(1000);
      expect(isRegisteredNzBankBranch(input)).toBe(false);
    }
  });

  it("非字符串一律 false、不抛错：转成字符串是区间内账号的也不行", () => {
    const valid = "01-0001-0000000-000";
    const boxes: unknown[] = [
      [valid],
      new String(valid),
      { toString: () => valid },
    ];
    const nonStrings: unknown[] = [
      undefined,
      null,
      true,
      false,
      1234567654367000,
      Number.NaN,
      {},
      [],
      ["x"],
      Symbol(valid),
      () => valid,
    ];
    for (const input of [...nonStrings, ...boxes]) {
      expect(
        () => isRegisteredNzBankBranch(input as never),
        String(input),
      ).not.toThrow();
      expect(isRegisteredNzBankBranch(input as never), String(input)).toBe(
        false,
      );
    }
    // 这几个值转成字符串就是区间内账号：挡下靠的是「非字符串」这一关。
    for (const input of boxes) {
      expect(String(input)).toBe(valid);
      expect(isRegisteredNzBankBranch(String(input))).toBe(true);
    }
  });
});

describe("NZ_BANK_BRANCH_RANGES", () => {
  it("内容与 #1604 实现指引的参考区间逐字一致", () => {
    expect(Object.keys(NZ_BANK_BRANCH_RANGES).sort()).toEqual(
      REFERENCE_RANGES.map((line) => line.slice(0, 2)),
    );
    for (const line of REFERENCE_RANGES) {
      const bank = line.slice(0, 2);
      const rendered = (NZ_BANK_BRANCH_RANGES[bank] ?? [])
        .map(([from, to]) => `${pad4(from)}-${pad4(to)}`)
        .join(", ");
      expect(`${bank}: ${rendered}`, bank).toBe(line);
    }
  });

  it("键都是两位银行代码；区间是 0–9999 内的整数闭区间，同一家银行的区间升序、互不重叠也不相邻", () => {
    const entries = Object.entries(NZ_BANK_BRANCH_RANGES);
    // 表不是空的（否则下面的循环空过）。
    expect(entries.length).toBeGreaterThan(0);
    for (const [bank, ranges] of entries) {
      expect(bank, `键 ${bank}`).toMatch(/^\d{2}$/);
      expect(ranges.length, bank).toBeGreaterThan(0);
      ranges.forEach(([from, to], index) => {
        const label = `${bank} [${from}, ${to}]`;
        expect(
          Number.isInteger(from) && Number.isInteger(to),
          label,
        ).toBe(true);
        expect(from, label).toBeGreaterThanOrEqual(0);
        expect(to, label).toBeLessThanOrEqual(9999);
        expect(from, label).toBeLessThanOrEqual(to);
        if (index > 0) {
          // 升序、不重叠也不相邻：上一个区间的止最多是这一个的起减 2
          //（只小 1 就是首尾相连，要并成一个区间）。
          const previousEnd = ranges[index - 1][1];
          expect(
            previousEnd,
            `${bank} 第 ${index} 个区间`,
          ).toBeLessThanOrEqual(from - 2);
        }
      });
    }
  });
});
