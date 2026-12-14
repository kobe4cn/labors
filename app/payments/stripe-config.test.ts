// evaluateStripeCollection（#1179 生产收款开关的配置判定）的判定顺序与
// 每条判断：缺密钥 → 未知前缀 → 模式不一致 → 测试密钥（可显式放行）→
// 缺回调密钥。每条判断去掉后至少一条用例变红。纯函数不读环境，入参由
// 调用方 trim（空串传 undefined），用例直接写 undefined 模拟没配。
import { describe, expect, it } from "vitest";

import { evaluateStripeCollection } from "./stripe-config";

const base = {
  secret: "sk_live_live",
  publishable: "pk_live_live",
  webhookSecret: "whsec_live",
  allowTestKeys: false,
};

describe("evaluateStripeCollection", () => {
  it("缺 secret 或缺 publishable：missing-keys，variable 指向缺的那个", () => {
    expect(evaluateStripeCollection({ ...base, secret: undefined })).toEqual({
      available: false,
      reason: "missing-keys",
      variable: "STRIPE_SECRET_KEY",
    });
    expect(
      evaluateStripeCollection({ ...base, publishable: undefined }),
    ).toEqual({
      available: false,
      reason: "missing-keys",
      variable: "STRIPE_PUBLISHABLE_KEY",
    });
    // 两个都缺：报 secret（优先级高）。
    expect(
      evaluateStripeCollection({
        publishable: undefined,
        webhookSecret: undefined,
        allowTestKeys: false,
      }),
    ).toEqual({
      available: false,
      reason: "missing-keys",
      variable: "STRIPE_SECRET_KEY",
    });
  });

  it("前缀既非 live 也非 test（sk_、pk_ 都算）：unknown-key-format，variable 指向坏的那个（secret 先查）", () => {
    expect(evaluateStripeCollection({ ...base, secret: "sk_hello_world" })).toEqual(
      {
        available: false,
        reason: "unknown-key-format",
        variable: "STRIPE_SECRET_KEY",
      },
    );
    expect(
      evaluateStripeCollection({ ...base, publishable: "pk-hello" }),
    ).toEqual({
      available: false,
      reason: "unknown-key-format",
      variable: "STRIPE_PUBLISHABLE_KEY",
    });
    // 两个都坏：报 secret。
    expect(
      evaluateStripeCollection({
        ...base,
        secret: "not-a-key",
        publishable: "also-not",
      }),
    ).toEqual({
      available: false,
      reason: "unknown-key-format",
      variable: "STRIPE_SECRET_KEY",
    });
  });

  it("两个方向的模式不一致：mode-mismatch，variable 报 STRIPE_SECRET_KEY（网关模式跟着 secret 走）", () => {
    expect(
      evaluateStripeCollection({ ...base, publishable: "pk_test_test" }),
    ).toEqual({
      available: false,
      reason: "mode-mismatch",
      variable: "STRIPE_SECRET_KEY",
    });
    expect(evaluateStripeCollection({ ...base, secret: "sk_test_test" })).toEqual(
      {
        available: false,
        reason: "mode-mismatch",
        variable: "STRIPE_SECRET_KEY",
      },
    );
  });

  it("都是测试密钥、没放行：test-key，variable 报 STRIPE_SECRET_KEY（含 pk_test 的一对）", () => {
    expect(
      evaluateStripeCollection({
        ...base,
        secret: "sk_test_test",
        publishable: "pk_test_test",
      }),
    ).toEqual({
      available: false,
      reason: "test-key",
      variable: "STRIPE_SECRET_KEY",
    });
  });

  it("测试密钥 + 放行 + 配了回调密钥：可用，testMode: true", () => {
    expect(
      evaluateStripeCollection({
        ...base,
        secret: "sk_test_test",
        publishable: "pk_test_test",
        allowTestKeys: true,
      }),
    ).toEqual({ available: true, testMode: true });
  });

  it("缺回调密钥（undefined）：missing-webhook-secret，live 与放行的测试密钥两个方向都挡", () => {
    expect(evaluateStripeCollection({ ...base, webhookSecret: undefined })).toEqual(
      {
        available: false,
        reason: "missing-webhook-secret",
        variable: "STRIPE_WEBHOOK_SECRET",
      },
    );
    expect(
      evaluateStripeCollection({
        ...base,
        secret: "sk_test_test",
        publishable: "pk_test_test",
        allowTestKeys: true,
        webhookSecret: undefined,
      }),
    ).toEqual({
      available: false,
      reason: "missing-webhook-secret",
      variable: "STRIPE_WEBHOOK_SECRET",
    });
  });

  it("全 live 配齐回调密钥：可用，testMode: false", () => {
    expect(evaluateStripeCollection(base)).toEqual({
      available: true,
      testMode: false,
    });
  });
});
