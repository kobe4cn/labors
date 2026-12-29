// #3414（#3341 第 1 部分）：createPaymentIntent 遇网关限流（429）的
// 有限退避重试。stripe-node 23.3.0 在 Node 下 maxNetworkRetries 默认 2
// （PlatformFunctions.getDefaultMaxNetworkRetries），但 _shouldRetry 按
// 状态码只重试断连、409、5xx，不按 429 重试；只有响应带
// Stripe-Should-Retry: true 时才会连 429 也重试（最多 2 次，每次约
// 0.5s）。装饰器接在服务端网关上（buildServerPaymentGateway 的真实
// Stripe 分支）；假网关不包，测试用 failNextPaymentIntents 直接控制。
// 退避在当前请求里 await 等待：不起后台定时器、不在进程内记状态（多
// 实例约束），装饰器自身总等待约 600ms。

import type {
  CreatePaymentIntentInput,
  PaymentGateway,
  PaymentIntentInfo,
} from "./ports/payments";
import { isGatewayRateLimitedError } from "./ports/payments";

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_DELAYS_MS = [200, 400];

export interface CreateIntentRetryOptions {
  /** 总尝试次数（含第一次），默认 3。 */
  attempts?: number;
  /** 第 i 次失败与第 i+1 次尝试之间的间隔毫秒，默认 [200, 400]。 */
  delaysMs?: number[];
  /** 测试注入：退避等待，默认全局 setTimeout。 */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * 给 gateway 的 createPaymentIntent 包上限流退避，其余方法原样转发。
 * 只在网关明确回答「限流」（GatewayRateLimitedError）时重试：卡错误、
 * 幂等冲突是业务结果，重试没有意义；其他网关故障照旧立即抛出。每次
 * 都原样转发同一个 input——幂等键是 jobId（ADR 0010），换键会建出第二
 * 张意图。重试全部失败时抛最后一次的错误（#3415 接失败提示与入口）。
 */
export function withCreateIntentRetry(
  gateway: PaymentGateway,
  opts: CreateIntentRetryOptions = {},
): PaymentGateway {
  const attempts = opts.attempts ?? DEFAULT_ATTEMPTS;
  const delaysMs = opts.delaysMs ?? DEFAULT_DELAYS_MS;
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));

  async function createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<PaymentIntentInfo> {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await gateway.createPaymentIntent(input);
      } catch (error) {
        if (attempt === attempts || !isGatewayRateLimitedError(error)) {
          throw error;
        }
        // 日志只带 jobId 和错误名，不写 message（可能带网关细节）
        console.error(
          `createPaymentIntent rate limited, retrying job ${input.jobId}: ${error.name}`,
        );
        await sleep(delaysMs[attempt - 1] ?? 0);
      }
    }
    // 循环内 attempt === attempts 时必抛，到不了这里
    throw new Error("unreachable");
  }

  return {
    payout: (...args) => gateway.payout(...args),
    createPaymentIntent,
    createTopUpPaymentIntent: (...args) =>
      gateway.createTopUpPaymentIntent(...args),
    getPaymentIntent: (...args) => gateway.getPaymentIntent(...args),
    cancelPaymentIntent: (...args) => gateway.cancelPaymentIntent(...args),
    findSucceededPaymentIntentByJob: (...args) =>
      gateway.findSucceededPaymentIntentByJob(...args),
    refund: (...args) => gateway.refund(...args),
    getRefund: (...args) => gateway.getRefund(...args),
    listRefunds: (...args) => gateway.listRefunds(...args),
    createCustomer: (...args) => gateway.createCustomer(...args),
    createSetupIntent: (...args) => gateway.createSetupIntent(...args),
    getSetupIntent: (...args) => gateway.getSetupIntent(...args),
    getPaymentMethodSummary: (...args) =>
      gateway.getPaymentMethodSummary(...args),
    getPaymentMethodCustomerId: (...args) =>
      gateway.getPaymentMethodCustomerId(...args),
    detachPaymentMethod: (...args) => gateway.detachPaymentMethod(...args),
  };
}
