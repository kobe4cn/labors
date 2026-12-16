import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CODE_TTL_MS,
  MAX_ATTEMPTS,
  RESEND_INTERVAL_MS,
  generateCode,
  hashCode,
  maskPhone,
  normalizePhone,
} from "./otp";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("normalizePhone", () => {
  it("去掉空格后返回原样合法的 E.164 号码", () => {
    expect(normalizePhone("+64 21 123 4567")).toBe("+64211234567");
    expect(normalizePhone("+64211234567")).toBe("+64211234567");
  });

  it("0 开头的本地号码转成 +64（默认国家码）", () => {
    expect(normalizePhone("0211234567")).toBe("+64211234567");
    expect(normalizePhone("021 123 4567")).toBe("+64211234567");
    expect(normalizePhone("09 345 6789")).toBe("+6493456789");
  });

  it("同一个号码的三种写法规范化成同一个 E.164（#114）", () => {
    expect(normalizePhone("021 000 0001")).toBe("+64210000001");
    expect(normalizePhone("0210000001")).toBe("+64210000001");
    expect(normalizePhone("+64210000001")).toBe("+64210000001");
  });

  // 新西兰号码的国际格式里 +64 后不会出现 0：+640… 是本地写法的前导 0
  // 混进了国际格式，原样放行会和 0… 写法的结果（+64…）分道，同一号码
  // 注册出两个账号（#1730）。
  it.each([
    { label: "+64 后紧跟本地号码的前导 0", value: "+640210000009" },
    {
      label: "+64 与 0 之间夹空格，去空格后落在 +640",
      value: "+64 0210000009",
    },
    // 00 国际前缀走本地分支换码，规范化结果同样是 +640…。
    { label: "00 国际前缀换算后落在 +640", value: "00210000009" },
    // 00 加完整国家码：本地分支换算成 +64064…，同样以 +640 开头。
    { label: "00 加国家码 64 的写法", value: "0064210000009" },
  ])("+640 写法拒绝：$label", ({ value }) => {
    expect(normalizePhone(value)).toBeUndefined();
  });

  it("合法写法行为不变：本地、+64 不带 0、别国 E.164（#1730）", () => {
    expect(normalizePhone("0210000009")).toBe("+64210000009");
    expect(normalizePhone("+64210000009")).toBe("+64210000009");
    expect(normalizePhone("+64 21 000 0009")).toBe("+64210000009");
    // 只拒绝 +64 后紧跟 0，别国的 +xx0… 不动。
    expect(normalizePhone("+8613800138000")).toBe("+8613800138000");
    // 国家码后真带 0 的别国号码（意大利座机）也原样返回。
    expect(normalizePhone("+390612345678")).toBe("+390612345678");
  });

  it("不合法的输入返回 undefined", () => {
    expect(normalizePhone("")).toBeUndefined();
    expect(normalizePhone("abc")).toBeUndefined();
    expect(normalizePhone("12345")).toBeUndefined();
    // 不带国家码也不以 0 开头：既不是本地格式也不是 E.164
    expect(normalizePhone("211234567")).toBeUndefined();
    expect(normalizePhone("+64")).toBeUndefined();
  });

  it("只有 U+0020 普通空格会被去掉；其他空白与控制字符一律拒绝（#114）", () => {
    // 控制字符夹在号码中间：C0（TAB/LF/CR/NUL/SOH/US）与 DEL。
    expect(normalizePhone("021\t0000001")).toBeUndefined();
    expect(normalizePhone("021\n0000001")).toBeUndefined();
    expect(normalizePhone("021\r0000001")).toBeUndefined();
    expect(normalizePhone("021\x0000001")).toBeUndefined();
    expect(normalizePhone("021\x010000001")).toBeUndefined();
    expect(normalizePhone("021\x1f0000001")).toBeUndefined();
    expect(normalizePhone("021\x7f0000001")).toBeUndefined();
    // 普通空格仍然允许（唯一被去掉的字符）。
    expect(normalizePhone("021 000 0001")).toBe("+64210000001");
  });

  it("反斜杠与 // 开头等路径样式的输入拒绝（#114）", () => {
    expect(normalizePhone("021\\0000001")).toBeUndefined();
    expect(normalizePhone("\\+64210000001")).toBeUndefined();
    expect(normalizePhone("//64210000001")).toBeUndefined();
  });

  it("全角数字 / 全角加号 / 全角空格等非 ASCII 近形字符拒绝（#114）", () => {
    expect(normalizePhone("０２１００００００１")).toBeUndefined();
    expect(normalizePhone("＋64210000001")).toBeUndefined();
    expect(normalizePhone("021\u30000000001")).toBeUndefined();
    expect(normalizePhone("021\u00a00000001")).toBeUndefined();
    expect(normalizePhone("021\ufeff0000001")).toBeUndefined();
  });

  it("空串与超长串拒绝（#114）", () => {
    expect(normalizePhone("")).toBeUndefined();
    expect(normalizePhone(" ".repeat(20))).toBeUndefined();
    // 一万位数字：先被长度上限挡下，不至于整套规则白跑。
    expect(normalizePhone("1".repeat(10_000))).toBeUndefined();
    // 原串超过长度上限（64 字符）直接拒，哪怕去掉空格后是合法号码。
    expect(normalizePhone(`0210000001${" ".repeat(60)}`)).toBeUndefined();
  });

  it("非字符串返回 undefined 而不是抛错（#114）", () => {
    expect(normalizePhone(64210000001)).toBeUndefined();
    expect(normalizePhone(undefined)).toBeUndefined();
    expect(normalizePhone(null)).toBeUndefined();
    expect(normalizePhone({ phone: "0210000001" })).toBeUndefined();
    expect(normalizePhone(["0210000001"])).toBeUndefined();
  });

  it("超过 64 字符直接 undefined（去空白后合法也不例外），64 字符以内放行", () => {
    // 65 字符：去空白后是合法 E.164，锁住长度上限本身——
    // 去掉上限检查这条会放行，测试变红。
    const digits = "+123456789012345";
    expect(normalizePhone(digits + " ".repeat(65 - digits.length))).toBeUndefined();
    // 恰好 64 字符：不超上限，去空白后照常规范化。
    expect(normalizePhone(digits + " ".repeat(64 - digits.length))).toBe(digits);
  });
});

describe("maskPhone", () => {
  it("只显示后 3 位，其余用 * 遮住", () => {
    expect(maskPhone("+64211234567")).toBe("*********567");
    expect(maskPhone("+6493456789")).toBe("********789");
  });

  it("不足 3 位时全遮", () => {
    expect(maskPhone("12")).toBe("**");
  });
});

describe("generateCode", () => {
  it("返回 6 位数字字符串（不足位补 0）", () => {
    for (let i = 0; i < 50; i++) {
      expect(generateCode()).toMatch(/^\d{6}$/);
    }
  });
});

describe("hashCode", () => {
  it("同一手机号 + 验证码得到同一哈希；明文不出现在哈希里", () => {
    expect(hashCode("+64211234567", "123456")).toBe(
      hashCode("+64211234567", "123456"),
    );
    expect(hashCode("+64211234567", "123456")).not.toBe(
      hashCode("+64211234567", "654321"),
    );
    expect(hashCode("+64211234567", "123456")).not.toBe(
      hashCode("+6493456789", "123456"),
    );
    expect(hashCode("+64211234567", "123456")).not.toContain("123456");
  });

  it("密钥不同时同一手机号和验证码的哈希不同（HMAC 从 SESSION_SECRET 派生）", () => {
    vi.stubEnv("SESSION_SECRET", "secret-a");
    const withA = hashCode("+64211234567", "123456");
    vi.stubEnv("SESSION_SECRET", "secret-b");
    const withB = hashCode("+64211234567", "123456");
    expect(withA).not.toBe(withB);
  });

  it("哈希不等于 sha256(phone:code)：没有服务器密钥算不出来", () => {
    vi.stubEnv("SESSION_SECRET", "secret-a");
    expect(hashCode("+64211234567", "123456")).not.toBe(
      createHash("sha256").update("+64211234567:123456").digest("hex"),
    );
  });

  it("生产环境缺 SESSION_SECRET 时抛错", () => {
    vi.stubEnv("PROD", true);
    // 空串按没配算；不 stub 成 undefined：那样会读宿主机 .env 补回真值（#1551）。
    vi.stubEnv("SESSION_SECRET", "");
    expect(() => hashCode("+64211234567", "123456")).toThrow("SESSION_SECRET");
  });
});

describe("规则常量", () => {
  it("验证码 5 分钟有效、最多 5 次尝试、60 秒内不能重发", () => {
    expect(CODE_TTL_MS).toBe(5 * 60_000);
    expect(MAX_ATTEMPTS).toBe(5);
    expect(RESEND_INTERVAL_MS).toBe(60_000);
  });
});
