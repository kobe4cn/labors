// isOperatorPermission（#216）用共用恶意输入用例集（#119）接线验证：
// 每个类别一个 it.each，断言「不在白名单一律 false」，两个合法值放行。
import { describe, expect, it } from "vitest";

import { isOperatorPermission, workerSearchPhoneDigits } from "./ports";
import {
  allMaliciousStrings,
  nonStrings,
} from "../test/malicious-inputs";

describe("isOperatorPermission × 恶意输入用例集", () => {
  it.each(allMaliciousStrings)("$label：不在白名单，返回 false", ({ value }) => {
    expect(isOperatorPermission(value)).toBe(false);
  });

  it.each(nonStrings)("$label：非字符串，返回 false", ({ value }) => {
    expect(isOperatorPermission(value)).toBe(false);
  });
});

describe("isOperatorPermission 合法取值", () => {
  it.each(["general", "finance"] as const)("%s 返回 true", (value) => {
    expect(isOperatorPermission(value)).toBe(true);
  });

  it("null / undefined 返回 false", () => {
    expect(isOperatorPermission(null)).toBe(false);
    expect(isOperatorPermission(undefined)).toBe(false);
  });
});

// 运营 Workers 搜索（#3805）：searchWorkersWithBan 的两个实现（InMemory
// 与 PostgreSQL）共用它判定「哪些搜索词另外按手机号后缀匹配」——去掉空格
// 后是 ≥ 3 位的纯 ASCII 数字才算是；InMemory 的 endsWith 与 PG 的 LIKE
// '%digits' 两边口径一致全靠它。
describe("workerSearchPhoneDigits", () => {
  it.each([
    ["0002", "0002"],
    ["64210000002", "64210000002"],
    // 只去掉普通空格（U+0020）
    ["000 002", "000002"],
    [" 0 2 1 0 0 0 0 0 0 2 ", "0210000002"],
    // 正好 3 位
    ["002", "002"],
  ])("%j → %j：纯 ASCII 数字、≥3 位，返回去掉空格后的数字串", (query, expected) => {
    expect(workerSearchPhoneDigits(query)).toBe(expected);
  });

  it.each([
    // 不足 3 位
    ["02"],
    ["3"],
    ["  "],
    [""],
    // 不是纯数字：+、连字符、点、括号、字母
    ["+64"],
    ["+64 21 000 0002"],
    ["021-000-0002"],
    ["000.002"],
    ["(02) 1000 0002"],
    ["1a2"],
    // 全角数字不是 ASCII 数字
    ["０００２"],
    // 其他空白（不换行空格 U+00A0、全角空格 U+3000）不会被去掉：带上它就不是纯数字
    ["000\u00a0002"],
    ["000\u3000002"],
  ])("%j：不是「≥3 位纯 ASCII 数字」，返回 null（只按显示名匹配）", (query) => {
    expect(workerSearchPhoneDigits(query)).toBe(null);
  });
});
