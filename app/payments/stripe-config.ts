/**
 * 生产收款开关的配置判定（#1179，#1118 拆 1/3）：把「生产能不能开收款」
 * 抽成纯函数。入参由调用方从环境读好（去掉首尾空白，空串传 undefined），
 * 本模块不读 process.env（conventions：NODE_ENV 只在 env.server.ts），
 * 也不管开发环境——dev 恒可用，由调用方分支。
 *
 * 判定顺序：缺密钥 → 前缀既非 live 也非 test（unknown-key-format）→
 * 两密钥模式不一致（mode-mismatch）→ 测试密钥（test-key；调用方传
 * allowTestKeys=true 放行，预发布用，#1118 人的拍板）→ 缺回调密钥
 * （missing-webhook-secret：回调推不动付款会卡在 pendingPayment，配了
 * 密钥也不许开）。测试密钥、模式不一致、未知前缀属于「配错了」，调用方
 * 要发一次运营告警——告警只带 variable 和 reason，绝不带密钥值；
 * missing-keys / missing-webhook-secret 只是没配全，不发告警。
 *
 * variable 的取值约定：指向要修的那个变量。secret 先查（网关按 secret
 * 建，模式也跟着 secret 走），所以 test-key 与 mode-mismatch 都报
 * STRIPE_SECRET_KEY；unknown-key-format 报坏前缀的那一个。
 */

export type StripeKeyName =
  "STRIPE_SECRET_KEY" | "STRIPE_PUBLISHABLE_KEY" | "STRIPE_WEBHOOK_SECRET";

export type StripeCollectionEnv = {
  /** STRIPE_SECRET_KEY；undefined 当没配（调用方已 trim、空串已归一）。 */
  secret?: string;
  publishable?: string;
  webhookSecret?: string;
  /** 只有显式放行（调用方按「严格等于 "true"」判）才允许测试密钥。 */
  allowTestKeys: boolean;
};

export type StripeCollectionEvaluation =
  | { available: true; testMode: boolean }
  | {
      available: false;
      reason:
        | "missing-keys"
        | "unknown-key-format"
        | "mode-mismatch"
        | "test-key"
        | "missing-webhook-secret";
      variable?: StripeKeyName;
    };

type KeyMode = "live" | "test";

function keyMode(
  key: string,
  livePrefix: string,
  testPrefix: string,
): KeyMode | undefined {
  if (key.startsWith(livePrefix)) {
    return "live";
  }
  if (key.startsWith(testPrefix)) {
    return "test";
  }
  return undefined;
}

export function evaluateStripeCollection(
  env: StripeCollectionEnv,
): StripeCollectionEvaluation {
  const { secret, publishable, webhookSecret, allowTestKeys } = env;
  if (secret === undefined) {
    return {
      available: false,
      reason: "missing-keys",
      variable: "STRIPE_SECRET_KEY",
    };
  }
  if (publishable === undefined) {
    return {
      available: false,
      reason: "missing-keys",
      variable: "STRIPE_PUBLISHABLE_KEY",
    };
  }
  const secretMode = keyMode(secret, "sk_live_", "sk_test_");
  const publishableMode = keyMode(publishable, "pk_live_", "pk_test_");
  if (secretMode === undefined) {
    return {
      available: false,
      reason: "unknown-key-format",
      variable: "STRIPE_SECRET_KEY",
    };
  }
  if (publishableMode === undefined) {
    return {
      available: false,
      reason: "unknown-key-format",
      variable: "STRIPE_PUBLISHABLE_KEY",
    };
  }
  if (secretMode !== publishableMode) {
    return {
      available: false,
      reason: "mode-mismatch",
      variable: "STRIPE_SECRET_KEY",
    };
  }
  if (secretMode === "test" && !allowTestKeys) {
    return {
      available: false,
      reason: "test-key",
      variable: "STRIPE_SECRET_KEY",
    };
  }
  if (webhookSecret === undefined) {
    return {
      available: false,
      reason: "missing-webhook-secret",
      variable: "STRIPE_WEBHOOK_SECRET",
    };
  }
  return { available: true, testMode: secretMode === "test" };
}
