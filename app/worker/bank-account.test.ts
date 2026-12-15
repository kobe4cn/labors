// Worker 收款银行账户的校验与掩码（#1305，ADR 0015）：账号规范化、
// 掩码、户名的规则、校验失败后回填输入框的值（#1613）各一组用例。恶意
// 输入类别（控制字符、反斜杠、非 ASCII 近形字符、空串 / 超长、非字符串）
// 在 app/test/malicious-inputs.test.ts。
import { describe, expect, it } from "vitest";

import {
  bankEchoValue,
  maskNzBankAccount,
  MAX_BANK_ACCOUNT_NAME_LENGTH,
  MAX_BANK_INPUT_ECHO_LENGTH,
  parseBankAccountName,
  parseNzBankAccount,
} from "./bank-account";

describe("parseNzBankAccount", () => {
  it("3 位后缀、连字符分隔：原样作为规范化值", () => {
    expect(parseNzBankAccount("12-3456-7654367-000")).toEqual({
      ok: true,
      value: "12-3456-7654367-000",
    });
  });

  it("空格分隔：统一成连字符", () => {
    expect(parseNzBankAccount("12 3456 7654367 000")).toEqual({
      ok: true,
      value: "12-3456-7654367-000",
    });
  });

  it("三个分隔符各自可以是连字符或空格（混用也行）", () => {
    expect(parseNzBankAccount("12-3456 7654367-000")).toEqual({
      ok: true,
      value: "12-3456-7654367-000",
    });
    expect(parseNzBankAccount("12 3456-7654367 000")).toEqual({
      ok: true,
      value: "12-3456-7654367-000",
    });
  });

  it("2 位后缀左补 0 成 3 位", () => {
    expect(parseNzBankAccount("12-3456-7654367-00")).toEqual({
      ok: true,
      value: "12-3456-7654367-000",
    });
    expect(parseNzBankAccount("12-3456-7654367-05")).toEqual({
      ok: true,
      value: "12-3456-7654367-005",
    });
    // 左补：补在前面，不是接在后面（99 → 099，不是 990）。
    expect(parseNzBankAccount("12-3456-7654367-99")).toEqual({
      ok: true,
      value: "12-3456-7654367-099",
    });
  });

  it("16 位连续数字：按 2-4-7-3 位切开", () => {
    expect(parseNzBankAccount("1234567654367000")).toEqual({
      ok: true,
      value: "12-3456-7654367-000",
    });
  });

  it("15 位连续数字：按 2-4-7-2 位切开，后缀左补 0", () => {
    expect(parseNzBankAccount("123456765436700")).toEqual({
      ok: true,
      value: "12-3456-7654367-000",
    });
  });

  it("首尾的普通空格去掉；规范值里不带回空格", () => {
    expect(parseNzBankAccount("  12-3456-7654367-000  ")).toEqual({
      ok: true,
      value: "12-3456-7654367-000",
    });
  });

  it("位数够的段不会被挪去补别的段：位数不对一律校验失败", () => {
    const wrongDigits = [
      "1-2345-6789012-000", // 银行代码 1 位
      "123-4567-8901234-000", // 银行代码 3 位
      "12-345-6789012-000", // 支行 3 位
      "12-34567-8901234-000", // 支行 5 位
      "12-3456-789012-000", // 账号 6 位
      "12-3456-78901234-000", // 账号 8 位
      "12-3456-7654367-0", // 后缀 1 位
      "12-3456-7654367-0000", // 后缀 4 位
      "12345678901234", // 连续 14 位
      "12345678901234567", // 连续 17 位
    ];
    for (const input of wrongDigits) {
      expect(parseNzBankAccount(input), input).toEqual({ ok: false });
    }
  });

  it("分隔符只能是单个连字符或空格：重复、缺一个、夹别的字符都校验失败", () => {
    const wrongSeparators = [
      "12--3456-7654367-000",
      "12- 3456-7654367-000",
      "12 -3456-7654367-000",
      "12-3456-7654367000",
      "123456-7654367-000",
      "12-34567654367-000",
      "12_3456_7654367_000",
      "12.3456.7654367.000",
      // 只坏一个分隔符（验收补）：三处分隔符各自单独把关。
      "12_3456-7654367-000",
      "12-3456.7654367-000",
      "12-3456-7654367_000",
    ];
    for (const input of wrongSeparators) {
      expect(parseNzBankAccount(input), input).toEqual({ ok: false });
    }
  });

  it("TAB、换行、不换行空格一类空白不当作分隔符，首尾的也不去掉", () => {
    const wrongWhitespace = [
      "12\t3456\t7654367\t000",
      "12-3456\t7654367-000",
      "\t12-3456-7654367-000",
      "12-3456-7654367-000\n",
      "\n12-3456-7654367-000",
      "\r12-3456-7654367-000",
      "\u00a012-3456-7654367-000",
      "12-3456-7654367-000\u00a0",
      "\u300012-3456-7654367-000",
    ];
    for (const input of wrongWhitespace) {
      expect(parseNzBankAccount(input), JSON.stringify(input)).toEqual({
        ok: false,
      });
    }
  });

  it("只认 ASCII 数字：字母、符号、全角数字都校验失败", () => {
    const wrongCharacters = [
      "AB-3456-7654367-000",
      "12-3456-765436A-000",
      "12-34S6-7654367-000",
      "+12-3456-7654367-000",
      "１２-３４５６-７６５４３６７-０００",
      "12-3456-7654367-０００",
      // 位数正确的全角数字（验收补）：连续 16 位、按 2-4-7-3 分段。
      "１２３４５６７６５４３６７０００",
      "１２-３４５６-７６５４３６７-０００",
    ];
    for (const input of wrongCharacters) {
      expect(parseNzBankAccount(input), input).toEqual({ ok: false });
    }
  });

  it("超长串校验失败（数字够也不放行）", () => {
    expect(parseNzBankAccount("1234567654367000".repeat(10))).toEqual({
      ok: false,
    });
  });

  it("非字符串（含数组）校验失败，不抛错", () => {
    expect(parseNzBankAccount(undefined)).toEqual({ ok: false });
    expect(parseNzBankAccount(null)).toEqual({ ok: false });
    expect(parseNzBankAccount(1234567654367000)).toEqual({ ok: false });
    expect(parseNzBankAccount(["1234567654367000"])).toEqual({ ok: false });
    expect(parseNzBankAccount(Symbol("12-3456-7654367-000"))).toEqual({
      ok: false,
    });
  });
});

describe("maskNzBankAccount", () => {
  it("保留银行代码、账号末 2 位、后缀末 2 位，其余打点", () => {
    expect(maskNzBankAccount("12-3456-7654367-000")).toBe(
      "12-••••-•••••67-00",
    );
  });

  it("连字符、空格、15 / 16 位连续数字的写法掩码相同（都先规范化）", () => {
    const sameAccount = [
      "12-3456-7654367-000",
      "12-3456-7654367-00",
      "12 3456 7654367 000",
      "1234567654367000",
      "123456765436700",
    ];
    for (const input of sameAccount) {
      expect(maskNzBankAccount(input), input).toBe("12-••••-•••••67-00");
    }
  });

  it("支行和账号的前 5 位不出现在掩码里", () => {
    const masked = maskNzBankAccount("06-0902-0123456-031");
    expect(masked).toBe("06-••••-•••••56-31");
    expect(masked).not.toContain("0902");
    expect(masked).not.toContain("01234");
  });

  it("校验失败的输入整串打点，不回显输入里的任何一位数字", () => {
    // 掩码的输入来自库里的值：万一存进去的不是合法账号（绕过校验写入、
    // 以后改了格式），也不能把原串漏到页面上。
    const invalid = [
      "12-3456-7654367-000 extra",
      "12-3456-7654367-0000",
      "12-3456-78901234-000",
      "12345678901234",
      "",
      "12-3456-7654367-00\n",
    ];
    for (const input of invalid) {
      // 先确认这条输入确实校验失败，否则下面的断言空过。
      expect(parseNzBankAccount(input), JSON.stringify(input)).toEqual({
        ok: false,
      });
      const masked = maskNzBankAccount(input);
      expect(masked, JSON.stringify(input)).toMatch(/^[-•]+$/);
      expect(masked, JSON.stringify(input)).not.toMatch(/[0-9]/);
    }
  });
});

describe("parseBankAccountName", () => {
  it("合法户名：返回去掉首尾空白后的值", () => {
    expect(parseBankAccountName("张三")).toEqual({ ok: true, value: "张三" });
    expect(parseBankAccountName("  John Smith  ")).toEqual({
      ok: true,
      value: "John Smith",
    });
    // 中间的空白保留。
    expect(parseBankAccountName("Mary Jane Watson")).toEqual({
      ok: true,
      value: "Mary Jane Watson",
    });
  });

  it("1 个字符可以", () => {
    expect(parseBankAccountName("李")).toEqual({ ok: true, value: "李" });
  });

  it(`去掉首尾空白后 ${MAX_BANK_ACCOUNT_NAME_LENGTH} 字符可以，${MAX_BANK_ACCOUNT_NAME_LENGTH + 1} 字符校验失败`, () => {
    const fifty = "a".repeat(MAX_BANK_ACCOUNT_NAME_LENGTH);
    expect(MAX_BANK_ACCOUNT_NAME_LENGTH).toBe(50);
    expect(parseBankAccountName(fifty)).toEqual({ ok: true, value: fifty });
    // 长度按 trim 之后算：首尾空白不占位数。
    expect(parseBankAccountName(`  ${fifty}  `)).toEqual({
      ok: true,
      value: fifty,
    });
    expect(parseBankAccountName(`${fifty}b`)).toEqual({ ok: false });
    // 中文按 UTF-16 码元数计，与入库值一致。
    expect(parseBankAccountName("张".repeat(51))).toEqual({ ok: false });
  });

  it("空串、只有空白校验失败", () => {
    expect(parseBankAccountName("")).toEqual({ ok: false });
    expect(parseBankAccountName("   ")).toEqual({ ok: false });
  });

  it("含控制字符校验失败，首尾的也算（trim 会去掉的 TAB、换行也挡）", () => {
    const withControl = [
      "张\t三",
      "张\n三",
      "张\r三",
      "张\u0000三",
      "张\u001f三",
      "张\u007f三",
      "张\u0085三",
      "张三\t",
      "\t张三",
      "张三\n",
      "\n张三",
      "\r张三",
    ];
    for (const input of withControl) {
      expect(parseBankAccountName(input), JSON.stringify(input)).toEqual({
        ok: false,
      });
    }
  });

  it("不可见与双向控制字符校验失败（户名给财务照着转账，不能被改成另一个样子）", () => {
    const invisible = [
      "\u202e张三", // RLO：后面的文字反向显示
      "张\u202e三",
      "\u2066张三", // 左到右 isolate
      "张\u2028三", // 行分隔符
      "\u200b张三", // 零宽空格
      "张\u200d三", // 夹在中间的零宽连接符也拒
      "\u00ad张三", // 软连字符
      // U+FEFF 会被 trim 当空白去掉：必须在 trim 之前的原串上查。
      "\ufeff张三",
    ];
    for (const input of invisible) {
      expect(parseBankAccountName(input), JSON.stringify(input)).toEqual({
        ok: false,
      });
      // 确认用例本身不是空串：去掉不可见字符后是合法户名。
      expect(parseBankAccountName(input.replace(/[\u202e\u2066\u2028\u200b\u200d\u00ad\ufeff]/g, "")), JSON.stringify(input)).toEqual({ ok: true, value: "张三" });
    }
  });

  it("单独的代理字符校验失败；成对的（emoji）可以", () => {
    expect(parseBankAccountName("张\uD800三")).toEqual({ ok: false });
    expect(parseBankAccountName("张😀三")).toEqual({
      ok: true,
      value: "张😀三",
    });
  });

  it("非 ASCII 文字、斜杠、@ 作为纯文本放行", () => {
    expect(parseBankAccountName("Tāne Whānau")).toEqual({
      ok: true,
      value: "Tāne Whānau",
    });
    expect(parseBankAccountName("Lee/Wang")).toEqual({
      ok: true,
      value: "Lee/Wang",
    });
    expect(parseBankAccountName("a@b")).toEqual({ ok: true, value: "a@b" });
  });

  it("非字符串（含数组）校验失败，不抛错", () => {
    expect(parseBankAccountName(undefined)).toEqual({ ok: false });
    expect(parseBankAccountName(null)).toEqual({ ok: false });
    expect(parseBankAccountName(42)).toEqual({ ok: false });
    expect(parseBankAccountName(["张三"])).toEqual({ ok: false });
    expect(parseBankAccountName(Symbol("张三"))).toEqual({ ok: false });
  });
});

describe("bankEchoValue（#1613：校验失败后回填进输入框的值）", () => {
  it("字符串原样返回：不 trim、不规范化——回填的是 Worker 自己刚敲的原串", () => {
    expect(bankEchoValue("12-3456-765")).toBe("12-3456-765");
    expect(bankEchoValue(" 12 3456 7654367 00 ")).toBe(" 12 3456 7654367 00 ");
    expect(bankEchoValue("   ")).toBe("   ");
    expect(bankEchoValue("Test Worker")).toBe("Test Worker");
    // 空串回填成空串（不是 undefined）。
    expect(bankEchoValue("")).toBe("");
  });

  it("非字符串（null、缺键、File、数组、Symbol）一律给空串，不抛错", () => {
    expect(bankEchoValue(null)).toBe("");
    expect(bankEchoValue(undefined)).toBe("");
    expect(bankEchoValue(42)).toBe("");
    expect(bankEchoValue({})).toBe("");
    expect(bankEchoValue(["12-3456-7654367-00"])).toBe("");
    expect(bankEchoValue(Symbol("12-3456"))).toBe("");
    expect(bankEchoValue(new File(["x"], "account.txt"))).toBe("");
  });

  it(`超过 ${MAX_BANK_INPUT_ECHO_LENGTH} 个码元截断到这个长度：返回值始终是原串的前缀`, () => {
    expect(MAX_BANK_INPUT_ECHO_LENGTH).toBeGreaterThan(0);
    const atLimit = "7".repeat(MAX_BANK_INPUT_ECHO_LENGTH);
    expect(bankEchoValue(atLimit)).toBe(atLimit);
    const tooLong = `${atLimit}89`;
    expect(bankEchoValue(tooLong)).toBe(atLimit);
    // 10k 字符也只回到上限（返回值会序列化进 HTML）。
    const huge = "9".repeat(10_000);
    const echoed = bankEchoValue(huge);
    expect(echoed).toHaveLength(MAX_BANK_INPUT_ECHO_LENGTH);
    expect(huge.startsWith(echoed)).toBe(true);
  });

  it("截断不把一个代理字符对切成两半：边界上是高代理字符就去掉它", () => {
    const head = "a".repeat(MAX_BANK_INPUT_ECHO_LENGTH - 1);
    // 上限处正好切开 😀：回填值少一个码元，不留单独的高代理字符。
    expect(bankEchoValue(`${head}😀b`)).toBe(head);
    // 整个代理字符对正好放得下时原样保留。
    const pairFits = "a".repeat(MAX_BANK_INPUT_ECHO_LENGTH - 2);
    expect(bankEchoValue(`${pairFits}😀b`)).toBe(`${pairFits}😀`);
    // 上限之前的不受影响：只有边界上那一个会被去掉。
    const inner = "a".repeat(MAX_BANK_INPUT_ECHO_LENGTH - 2);
    expect(bankEchoValue(`${inner}😀bcdef`)).toBe(`${inner}😀`);
  });
});
