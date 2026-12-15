// parseApiBaseUrl（#1451）的纯函数测试：外部服务地址变量只接受
// `https://主机[:端口]`，或本机 `http://127.0.0.1[:端口]` /
// `http://localhost[:端口]`。照 app/test/malicious-inputs.test.ts 的写法：
// 每个类别一个 it.each，断言「校验失败」——抛 Error，文案与固定文案逐字
// 相等。逐字相等同时证明两件事：点名了变量名、值没有被回显（控制字符、
// 外站地址、近形字符一旦被拼进文案，等值比较就变红）。所以不用
// not.toContain 查回显：`//`、`https://` 本来就在文案里，那样比对不出来。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { parseApiBaseUrl } from "./api-base-url";

const NAME = "STRIPE_API_BASE";

/** 报错的完整固定文案：在这里写死，不从实现 import——否则等值比较是空过。 */
function messageFor(name: string): string {
  return (
    `${name} 必须是 https:// 地址或本机 http 地址` +
    "（http://127.0.0.1 或 http://localhost），不带路径、查询、片段和用户名"
  );
}

/** 调用后断言抛出 Error、文案逐字相等；返回这个 Error 供继续断言。 */
function rejection(value: unknown, name: string = NAME): Error {
  let caught: unknown;
  try {
    parseApiBaseUrl(name, value);
  } catch (error) {
    caught = error;
  }

  if (!(caught instanceof Error)) {
    throw new Error("期望 parseApiBaseUrl 抛出 Error");
  }
  expect(caught.message).toBe(messageFor(name));
  return caught;
}

/** 调用后断言返回 URL（没返回就当场失败，免得后面可选链一路空过）。 */
function parsed(raw: unknown): URL {
  const url = parseApiBaseUrl(NAME, raw);
  if (!(url instanceof URL)) {
    throw new Error("期望 parseApiBaseUrl 返回 URL");
  }
  return url;
}

describe("parseApiBaseUrl", () => {
  it.each([
    ["undefined（没配）", undefined],
    ["空串", ""],
  ])("%s：按没配算，返回 undefined", (_label, value) => {
    expect(parseApiBaseUrl(NAME, value)).toBeUndefined();
  });

  it.each([
    ["https 不带端口", "https://api.stripe.com", "https:", "api.stripe.com", ""],
    ["https 带端口", "https://api.stripe.com:8443", "https:", "api.stripe.com", "8443"],
    ["https 末尾带斜杠", "https://api.stripe.com/", "https:", "api.stripe.com", ""],
    [
      "https 的默认端口 443 归一成空串",
      "https://api.stripe.com:443",
      "https:",
      "api.stripe.com",
      "",
    ],
    ["本机 127.0.0.1 带端口", "http://127.0.0.1:4010", "http:", "127.0.0.1", "4010"],
    ["本机 127.0.0.1 不带端口", "http://127.0.0.1", "http:", "127.0.0.1", ""],
    ["本机 localhost 带端口", "http://localhost:4010", "http:", "localhost", "4010"],
    ["本机 localhost 不带端口", "http://localhost", "http:", "localhost", ""],
  ])(
    "合法值「%s」%s：协议 %s、主机 %s、端口 %j",
    (_label, raw, protocol, hostname, port) => {
      const url = parsed(raw);

      expect(url.protocol).toBe(protocol);
      expect(url.hostname).toBe(hostname);
      expect(url.port).toBe(port);
      // 只剩协议、主机、端口：路径是 /，没有 userinfo、查询、片段。
      expect(url.pathname).toBe("/");
      expect(url.username).toBe("");
      expect(url.password).toBe("");
      expect(url.search).toBe("");
      expect(url.hash).toBe("");
    },
  );

  it.each(controlChars)("$label：控制字符，抛错", ({ value }) => {
    rejection(value);
  });

  it.each(slashBackslash)("$label：反斜杠和 // 开头，抛错", ({ value }) => {
    rejection(value);
  });

  it.each(protocolAndAt)("$label：协议和 @ 形式，抛错", ({ value }) => {
    rejection(value);
  });

  it.each(nonAsciiLookalikes)("$label：非 ASCII 近形字符，抛错", ({ value }) => {
    rejection(value);
  });

  // 空串单独在上面的用例里断言返回 undefined。
  it.each(emptyAndLong.filter(({ value }) => value !== ""))(
    "$label：只有空白或超长，抛错",
    ({ value }) => {
      rejection(value);
    },
  );

  // undefined 单独在上面的用例里断言返回 undefined（含 Symbol：不碰
  // 隐式转字符串，直接按非字符串拒）。
  it.each(nonStrings.filter(({ value }) => value !== undefined))(
    "$label：非字符串，抛错",
    ({ value }) => {
      rejection(value);
    },
  );

  // 夹进合法地址里的形态。WHATWG URL 解析会丢掉 TAB / LF / CR / NUL / VT /
  // FF 和首尾空格、把末尾反斜杠当斜杠、把除号斜杠并进主机名（IDNA）——
  // 这些值 new URL 之后就是合法的 https://api.stripe.com/，靠后面的检查
  // 挡不住，只能在 new URL 之前整串拒绝。每个用例先断言这个前提（URL
  // 解析器自己放行），所以删掉实现里的整串字符检查，这一组一定变红。
  it.each([
    ["TAB 夹在路径末尾", "https://api.stripe.com/\t"],
    ["LF 夹在协议里", "ht\ntps://api.stripe.com"],
    ["CR 夹在路径末尾", "https://api.stripe.com/\r"],
    ["NUL 接在主机后面", "https://api.stripe.com\u0000"],
    ["VT 夹在路径里", "https://api.stripe.com/\u000B"],
    ["FF 夹在路径里", "https://api.stripe.com/\u000C"],
    ["开头的空格", " http://127.0.0.1:4010"],
    ["末尾的空格", "http://127.0.0.1:4010 "],
    ["除号斜杠接在主机后面", "https://api.stripe.com∕"],
    ["末尾的反斜杠", "https://api.stripe.com\\"],
    ["https:\\api.stripe.com", "https:\\\\api.stripe.com"],
  ])("「%s」%j：URL 解析器自己会放行，校验照样抛错", (_label, value) => {
    const lenient = new URL(value);
    expect(lenient.pathname).toBe("/");
    expect(lenient.search).toBe("");

    rejection(value);
  });

  // 只有空白的串：这里没有「URL 解析器会放行」的前提，new URL 自己也会
  // 拒——断言的是本函数的口径：只有空串算没配，只有空白一律抛错。
  it.each([
    ["只有空格", "   "],
    ["空格夹换行", " \n"],
    ["全角空格", "　"],
  ])("「%s」%j：只有空白不算没配，抛错", (_label, value) => {
    rejection(value);
  });

  it.each([
    ["大写的协议（只认小写的 https://）", "HTTPS://API.STRIPE.COM"],
    ["非本机的 http 地址", "http://example.com"],
    ["非本机的 http 地址（短主机名）", "http://evil.com"],
    ["非本机的 http 地址带端口", "http://192.168.1.10:4010"],
    // http 的放行名单只有 127.0.0.1 和 localhost 两个：名单里多加任何一个
    // 主机，下面几条里就有变绿的。
    ["名单外的回环地址 127.0.0.2", "http://127.0.0.2:4010"],
    ["带末尾点的 localhost", "http://localhost."],
    ["localhost 的子域", "http://localhost.evil.com"],
    ["以 127.0.0.1 开头的外域", "http://127.0.0.1.evil.com"],
    ["回环名单外的本机地址 0.0.0.0", "http://0.0.0.0:4010"],
    ["回环名单外的本机地址 [::1]", "http://[::1]:4010"],
    ["userinfo 配本机主机 http://evil@127.0.0.1", "http://evil@127.0.0.1"],
    ["127.0.0.1 写成 userinfo http://127.0.0.1@evil.com", "http://127.0.0.1@evil.com"],
    ["https 带 userinfo https://a@api.stripe.com", "https://a@api.stripe.com"],
    ["空的 userinfo http://@127.0.0.1", "http://@127.0.0.1"],
    ["https 的空 userinfo https://@api.stripe.com", "https://@api.stripe.com"],
    ["ftp 协议", "ftp://api.stripe.com"],
    ["file 协议", "file:///etc/passwd"],
    ["ws 协议", "ws://api.stripe.com"],
    ["只有一个斜杠 https:/api.stripe.com", "https:/api.stripe.com"],
    ["只有一个斜杠的本机地址 http:/127.0.0.1:4010", "http:/127.0.0.1:4010"],
    ["带路径", "https://api.stripe.com/v1"],
    ["带路径和末尾斜杠", "https://api.stripe.com/v1/"],
    ["本机地址带路径", "http://127.0.0.1:4010/stripe"],
    ["带查询", "https://api.stripe.com?x=1"],
    ["带片段", "https://api.stripe.com#frag"],
    // #1452：末尾只有空的 ? 或 #，URL 归一后 search / hash 是空串，事后查不出来。
    ["末尾只有空的查询 ?", "https://api.stripe.com?"],
    ["末尾只有空的片段 #", "http://127.0.0.1:4010#"],
    ["端口超出范围", "http://127.0.0.1:99999"],
    ["端口不是数字", "http://127.0.0.1:abc"],
    ["超长的合法形态地址", `https://${"a".repeat(10_000)}`],
  ])("「%s」%j：抛错", (_label, value) => {
    rejection(value);
  });

  it("长度上限 2048：正好 2048 个字符放行，2049 个抛错", () => {
    const PREFIX = "https://";

    expect(parsed(`${PREFIX}${"a".repeat(2048 - PREFIX.length)}`).hostname).toHaveLength(
      2048 - PREFIX.length,
    );
    rejection(`${PREFIX}${"a".repeat(2049 - PREFIX.length)}`);
  });

  it("报错点名传入的变量名", () => {
    expect(rejection("http://example.com", "EXAMPLE_API_BASE").message).toBe(
      messageFor("EXAMPLE_API_BASE"),
    );
  });

  it("报错不回显值：外域的主机名和路径都不在文案里", () => {
    const error = rejection("http://api-base-url-marker-1451.example/v1");

    expect(error.message).not.toContain("api-base-url-marker-1451.example");
    expect(error.message).not.toContain("example/v1");
  });
});
