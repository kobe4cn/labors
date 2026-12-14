// 外部服务配置统一启动判定的纯函数测试（#1352，#1302 拆 1/11）：每条规则
// 正反各一例，报错断言完整文案——文案只写变量名和规则，不写变量的值
// （密钥不进日志），所以下面一律拿「完整报错数组」做等值比较：值一旦被
// 回显、或规则被删掉，等值比较都会变红。
import { describe, expect, it } from "vitest";

import { allMaliciousStrings } from "../test/malicious-inputs";
import {
  assertExternalServices,
  evaluateExternalServices,
} from "./external-services";

const PAYMENT_FAKE_SWITCH_MESSAGE =
  "生产环境不允许设置 PAYMENT_GATEWAY：它是只给自动化测试（Vitest）用的支付替身开关，" +
  "设了任何非空值都拒绝启动。";
const LIVE_SECRET_MESSAGE =
  "非生产环境不允许 STRIPE_SECRET_KEY 以 sk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（sk_test_ 前缀），正式 key 只能用在生产环境。";
const LIVE_PUBLISHABLE_MESSAGE =
  "非生产环境不允许 STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（pk_test_ 前缀），正式 key 只能用在生产环境。";

const OK = { ok: true } as const;

// 已配变量的标记值：断言报错信息不回显任何变量的值。
const SWITCH_VALUE = "switch-marker-value";
const LIVE_SECRET_VALUE = "sk_live_secret-marker-value";
const LIVE_PUBLISHABLE_VALUE = "pk_live_publishable-marker-value";

function evaluate(
  production: boolean,
  env: Record<string, string | undefined>,
) {
  return evaluateExternalServices({ production, env });
}

describe("Q1：生产环境拒绝支付替身开关 PAYMENT_GATEWAY", () => {
  it.each(["fake", "anything", "开关值前后带空白 fake "])(
    "生产 + PAYMENT_GATEWAY=%j：拒绝，报错只点名变量、不回显开关的值",
    (value) => {
      expect(evaluate(true, { PAYMENT_GATEWAY: value })).toEqual({
        ok: false,
        errors: [PAYMENT_FAKE_SWITCH_MESSAGE],
      });
    },
  );

  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["只有空格", "   "],
    ["只有 TAB / 换行", "\t\n"],
  ])("生产 + PAYMENT_GATEWAY %s：按没配算，放行", (_label, value) => {
    expect(evaluate(true, { PAYMENT_GATEWAY: value })).toEqual(OK);
  });

  it("开关的值不回显：报错里连 fake 这个词都没有", () => {
    const verdict = evaluate(true, { PAYMENT_GATEWAY: SWITCH_VALUE });

    expect(verdict).toEqual({ ok: false, errors: [PAYMENT_FAKE_SWITCH_MESSAGE] });
    expect(JSON.stringify(verdict)).not.toContain(SWITCH_VALUE);
  });

  it("非生产 + PAYMENT_GATEWAY=fake：放行（开关只给 Vitest，D1）", () => {
    expect(evaluate(false, { PAYMENT_GATEWAY: "fake" })).toEqual(OK);
  });
});

describe("D2：非生产环境拒绝 Stripe 正式 key", () => {
  it("非生产 + STRIPE_SECRET_KEY 以 sk_live_ 开头：拒绝，点名变量、不回显 key", () => {
    const verdict = evaluate(false, { STRIPE_SECRET_KEY: LIVE_SECRET_VALUE });

    expect(verdict).toEqual({ ok: false, errors: [LIVE_SECRET_MESSAGE] });
    expect(JSON.stringify(verdict)).not.toContain("secret-marker-value");
  });

  it("非生产 + STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头：拒绝，点名变量、不回显 key", () => {
    const verdict = evaluate(false, {
      STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
    });

    expect(verdict).toEqual({ ok: false, errors: [LIVE_PUBLISHABLE_MESSAGE] });
    expect(JSON.stringify(verdict)).not.toContain("publishable-marker-value");
  });

  it("非生产 + 两个都是正式 key：两条报错都列出，顺序固定（先 secret 后 publishable）", () => {
    expect(
      evaluate(false, {
        STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
        STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
      }),
    ).toEqual({
      ok: false,
      errors: [LIVE_SECRET_MESSAGE, LIVE_PUBLISHABLE_MESSAGE],
    });
  });

  it.each([
    ["只有前缀 sk_live_", "sk_live_"],
    ["前缀前带空白", " sk_live_x"],
  ])("非生产 + STRIPE_SECRET_KEY 是「%s」：同样拒绝", (_label, value) => {
    expect(evaluate(false, { STRIPE_SECRET_KEY: value })).toEqual({
      ok: false,
      errors: [LIVE_SECRET_MESSAGE],
    });
  });

  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["只有空白", "  "],
    ["测试 key", "sk_test_marker"],
  ])("非生产 + STRIPE_SECRET_KEY %s：放行", (_label, value) => {
    expect(evaluate(false, { STRIPE_SECRET_KEY: value })).toEqual(OK);
  });

  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["测试 key", "pk_test_marker"],
  ])("非生产 + STRIPE_PUBLISHABLE_KEY %s：放行", (_label, value) => {
    expect(evaluate(false, { STRIPE_PUBLISHABLE_KEY: value })).toEqual(OK);
  });

  it("生产 + sk_live_ / pk_live_：放行（正式 key 就该用在生产，D2 只管非生产）", () => {
    expect(
      evaluate(true, {
        STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
        STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
      }),
    ).toEqual(OK);
  });
});

describe("报错不回显变量值（共用恶意输入用例集，#119）", () => {
  // 报错数组必须与规则表里的固定文案完全相等：值被回显（控制字符、
  // 反斜杠、外站地址、近形字符……）都会让等值比较变红。
  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "生产 + PAYMENT_GATEWAY=$label",
    (_label, value) => {
      const verdict = evaluate(true, { PAYMENT_GATEWAY: value });

      // 空串和只有空白按没配算（放行）；其余一律拒绝。
      const expected = value.trim() === "" ? OK : { ok: false, errors: [PAYMENT_FAKE_SWITCH_MESSAGE] };
      expect(verdict).toEqual(expected);
    },
  );

  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "非生产 + STRIPE_SECRET_KEY=sk_live_$label",
    (_label, value) => {
      const verdict = evaluate(false, { STRIPE_SECRET_KEY: `sk_live_${value}` });

      expect(verdict).toEqual({ ok: false, errors: [LIVE_SECRET_MESSAGE] });
    },
  );
});

describe("assertExternalServices", () => {
  it("判定通过时不抛错", () => {
    expect(() =>
      assertExternalServices({ production: true, env: { PAYMENT_GATEWAY: "" } }),
    ).not.toThrow();
  });

  it("判定不通过时抛 Error：以固定文案开头，逐行列出全部报错", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: false,
        env: {
          STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
          STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
        },
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${LIVE_SECRET_MESSAGE}\n` +
        `- ${LIVE_PUBLISHABLE_MESSAGE}`,
    );
  });
});
