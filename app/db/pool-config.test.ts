// pg 连接池参数解析的单元测试（#2463）：两个可选变量未设 / 空白回落默
// 认值，非法值抛错且错误信息只含变量名与规则、不回显原值（写法照
// scheduler.server.test.ts 的 parseAdvanceIntervalMs）。规则去掉就会绿：
// 删掉校验分支后 0、负数、超上限等用例全部通过不了断言。
import { describe, expect, it } from "vitest";

import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_POOL_MAX,
  MAX_CONNECTION_TIMEOUT_MS,
  parsePoolConfig,
} from "./pool-config";

const BOTH_DEFAULT = {
  max: DEFAULT_POOL_MAX,
  connectionTimeoutMillis: DEFAULT_CONNECTION_TIMEOUT_MS,
};

/** 按完整固定文案断言抛错（不比对子串，防止别的文案碰巧包含）。 */
function expectRejected(key: string, raw: unknown, message: string): void {
  expect(() =>
    parsePoolConfig({ [key]: raw } as Record<string, string | undefined>),
  ).toThrow(message);
}

describe("parsePoolConfig", () => {
  it("两个键都没设时用默认值 10 / 5000", () => {
    expect(parsePoolConfig({})).toEqual(BOTH_DEFAULT);
  });

  it.each([
    { label: "空串", value: "" },
    { label: "只有空格", value: "   " },
    { label: "只有空白控制符（TAB、LF）", value: "\t\n" },
  ])("值 $label：当没配，回落默认值", ({ value }) => {
    expect(parsePoolConfig({ PG_POOL_MAX: value })).toEqual(BOTH_DEFAULT);
    expect(
      parsePoolConfig({ PG_CONNECTION_TIMEOUT_MS: value }),
    ).toEqual(BOTH_DEFAULT);
  });

  it.each([
    { label: "最小值 1 / 上限内超时 7000", max: "1", timeout: "7000" },
    { label: "默认写法 10 / 5000", max: "10", timeout: "5000" },
    { label: "扩容写法 25 / 3000", max: "25", timeout: "3000" },
  ])("合法值 $label：解析成数字", ({ max, timeout }) => {
    expect(
      parsePoolConfig({ PG_POOL_MAX: max, PG_CONNECTION_TIMEOUT_MS: timeout }),
    ).toEqual({ max: Number(max), connectionTimeoutMillis: Number(timeout) });
  });

  it("去首尾空白后合法：按去空白后的值解析（编排平台注入可能带尾随换行）", () => {
    expect(
      parsePoolConfig({ PG_POOL_MAX: " 10\n", PG_CONNECTION_TIMEOUT_MS: " 5000 " }),
    ).toEqual({ max: 10, connectionTimeoutMillis: 5000 });
  });

  it("只配其中一个键：另一个保持默认", () => {
    expect(parsePoolConfig({ PG_POOL_MAX: "4" })).toEqual({
      max: 4,
      connectionTimeoutMillis: DEFAULT_CONNECTION_TIMEOUT_MS,
    });
    expect(parsePoolConfig({ PG_CONNECTION_TIMEOUT_MS: "3000" })).toEqual({
      max: DEFAULT_POOL_MAX,
      connectionTimeoutMillis: 3000,
    });
  });

  it.each([
    { label: "0", raw: "0" },
    { label: "负数 -1", raw: "-1" },
    { label: "小数 1.5", raw: "1.5" },
    { label: "带尾巴 10abc", raw: "10abc" },
    { label: "前导零 010", raw: "010" },
    { label: "科学计数 1e3", raw: "1e3" },
    { label: "带加号 +10", raw: "+10" },
    { label: "非数字 abc", raw: "abc" },
    { label: "超长数字串（超出安全整数范围）", raw: "9".repeat(21) },
    { label: "全角数字（非 ASCII 近形）", raw: "１０" },
    { label: "含 NUL", raw: "1\u0000" },
    { label: "含 DEL", raw: "\u007f" },
  ])("PG_POOL_MAX $label：抛错，错误信息是完整固定文案、不回显原值", ({ raw }) => {
    expectRejected(
      "PG_POOL_MAX",
      raw,
      "PG_POOL_MAX 非法：必须是十进制正整数（每个进程的连接池上限）",
    );
  });

  it.each([
    { label: "0", raw: "0" },
    { label: "负数 -1", raw: "-1" },
    { label: "小数 2.5", raw: "2.5" },
    { label: "带尾巴 5000ms", raw: "5000ms" },
    { label: "非数字 abc", raw: "abc" },
    { label: "超长数字串（超出安全整数范围）", raw: "9".repeat(21) },
  ])("PG_CONNECTION_TIMEOUT_MS $label：抛错，错误信息是完整固定文案", ({ raw }) => {
    expectRejected(
      "PG_CONNECTION_TIMEOUT_MS",
      raw,
      "PG_CONNECTION_TIMEOUT_MS 非法：必须是十进制正整数（毫秒）",
    );
  });

  it(`PG_CONNECTION_TIMEOUT_MS 超过上限 ${MAX_CONNECTION_TIMEOUT_MS}：抛错（预算：建连 + SELECT 1 要小于 ECS 健康检查的 10 秒）`, () => {
    expectRejected(
      "PG_CONNECTION_TIMEOUT_MS",
      String(MAX_CONNECTION_TIMEOUT_MS + 1),
      `PG_CONNECTION_TIMEOUT_MS 非法：不能超过 ${MAX_CONNECTION_TIMEOUT_MS}（毫秒）——建连超时加上 SELECT 1 的 2 秒要小于 ECS 健康检查的 10 秒`,
    );
  });

  it.each([
    { label: "数字 10", value: 10 as unknown },
    { label: "数组 [\"10\"]", value: ["10"] as unknown },
    { label: "null", value: null as unknown },
  ])("值是 $label：非字符串一律抛错（不按字符串强转后放行）", ({ value }) => {
    expectRejected(
      "PG_POOL_MAX",
      value,
      "PG_POOL_MAX 非法：必须是十进制正整数（每个进程的连接池上限）",
    );
    expectRejected(
      "PG_CONNECTION_TIMEOUT_MS",
      value,
      "PG_CONNECTION_TIMEOUT_MS 非法：必须是十进制正整数（毫秒）",
    );
  });
});
