// 记录调用的假支付网关（#466 从 fakes.ts 拆出；#515 扩展收款三方法）。

import { randomUUID } from "node:crypto";

import type { Cents } from "../money";
import type {
  CreatePaymentIntentInput,
  PaymentGateway,
  PaymentIntentInfo,
  RefundInput,
} from "../ports";

export interface ChargeCall {
  requesterId: string;
  amount: Cents;
}

export interface PayoutCall {
  workerId: string;
  amount: Cents;
}

/** 已生效的退款（同一 idempotencyKey 的重放不重复记录）。 */
export interface RefundCall {
  paymentIntentId: string;
  amount: Cents;
  idempotencyKey: string;
  reference: string;
}

/**
 * 记录调用、可配置让下一次 charge / createPaymentIntent 失败的假支付网关。
 * 收款意图按 jobId 去重实现幂等，与 Stripe 的幂等键语义对齐：同键不同
 * 参数（金额）的重放抛错而不是静默返回旧意图。
 */
export class FakePaymentGateway implements PaymentGateway {
  readonly charges: ChargeCall[] = [];
  readonly payouts: PayoutCall[] = [];
  readonly paymentIntents: PaymentIntentInfo[] = [];
  readonly refunds: RefundCall[] = [];
  private shouldFailNextCharge = false;
  private shouldFailNextPaymentIntent = false;
  private nextReference = 1;

  /** 让下一次 charge 抛错，用于测失败路径。 */
  failNextCharge(): void {
    this.shouldFailNextCharge = true;
  }

  /** 让下一次 createPaymentIntent 抛错，用于测失败路径。 */
  failNextPaymentIntent(): void {
    this.shouldFailNextPaymentIntent = true;
  }

  async charge(
    requesterId: string,
    amount: Cents,
  ): Promise<{ reference: string }> {
    if (this.shouldFailNextCharge) {
      this.shouldFailNextCharge = false;
      throw new Error("payment gateway charge failed");
    }
    this.charges.push({ requesterId, amount });
    return { reference: `charge-${this.nextReference++}` };
  }

  async payout(
    workerId: string,
    amount: Cents,
  ): Promise<{ reference: string }> {
    this.payouts.push({ workerId, amount });
    return { reference: `payout-${this.nextReference++}` };
  }

  async createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<PaymentIntentInfo> {
    if (this.shouldFailNextPaymentIntent) {
      this.shouldFailNextPaymentIntent = false;
      throw new Error("payment gateway createPaymentIntent failed");
    }
    const existing = this.paymentIntents.find(
      (intent) => intent.jobId === input.jobId,
    );
    if (existing) {
      if (existing.amount !== input.amount) {
        throw new Error(
          `payment intent for job ${input.jobId} already exists with amount ${existing.amount}, got ${input.amount}`,
        );
      }
      return { ...existing };
    }
    // 意图 id 不走 nextReference 自增：e2e / seed-demo 每次组装都 new 一个
    // 本类，跨实例的自增会从头数，同一个库里第二次发布就撞
    // job_payments.payment_intent_id 的唯一约束。真实网关的意图 id 本就
    // 全局唯一（约束按这个语义建），fake 用随机后缀对齐（#694）。
    const id = `pi_fake_${randomUUID()}`;
    const intent: PaymentIntentInfo = input.customer
      ? // 离线扣款已确认：停在 processing 模拟异步结算，测试用 succeed(id)
        // 推进到 succeeded（ADR 0010：离线扣卡可能被要求验证、失败）
        {
          id,
          jobId: input.jobId,
          amount: input.amount,
          status: "processing",
          clientSecret: null,
        }
      : {
          id,
          jobId: input.jobId,
          amount: input.amount,
          status: "requires_payment_method",
          clientSecret: `${id}_secret_fake`,
        };
    this.paymentIntents.push(intent);
    return { ...intent };
  }

  async getPaymentIntent(id: string): Promise<PaymentIntentInfo> {
    return { ...this.findIntent(id) };
  }

  async findSucceededPaymentIntentByJob(
    jobId: string,
  ): Promise<PaymentIntentInfo | undefined> {
    // 兜底对账（#1033）用。Fake 每个 Job 至多一条意图
    //（createPaymentIntent 按 jobId 去重），没有成功的就 undefined。
    const intent = this.paymentIntents.find(
      (item) => item.jobId === jobId && item.status === "succeeded",
    );
    return intent === undefined ? undefined : { ...intent };
  }

  /** 把收款意图标记为 succeeded（模拟付款成功）。 */
  async succeed(id: string): Promise<void> {
    this.setStatus(id, "succeeded");
  }

  /** 把收款意图标记为 canceled（模拟付款被取消 / 失败终态）。 */
  async fail(id: string): Promise<void> {
    this.setStatus(id, "canceled");
  }

  async refund(input: RefundInput): Promise<{ reference: string }> {
    const intent = this.findIntent(input.paymentIntentId);
    const replay = this.refunds.find(
      (refund) => refund.idempotencyKey === input.idempotencyKey,
    );
    if (replay) {
      if (
        replay.paymentIntentId !== input.paymentIntentId ||
        replay.amount !== input.amount
      ) {
        throw new Error(
          `idempotency key ${input.idempotencyKey} already used for a different refund`,
        );
      }
      return { reference: replay.reference };
    }
    if (intent.status !== "succeeded") {
      throw new Error(
        `payment intent ${input.paymentIntentId} is ${intent.status}, only succeeded intents can be refunded`,
      );
    }
    const refunded = this.refunds
      .filter((refund) => refund.paymentIntentId === input.paymentIntentId)
      .reduce((sum, refund) => sum + refund.amount, 0);
    if (refunded + input.amount > intent.amount) {
      throw new Error(
        `refund exceeds paid amount: ${refunded + input.amount} > ${intent.amount}`,
      );
    }
    const reference = `refund-${this.nextReference++}`;
    this.refunds.push({
      paymentIntentId: input.paymentIntentId,
      amount: input.amount,
      idempotencyKey: input.idempotencyKey,
      reference,
    });
    return { reference };
  }

  private findIntent(id: string): PaymentIntentInfo {
    const intent = this.paymentIntents.find((item) => item.id === id);
    if (!intent) {
      throw new Error(`payment intent not found: ${id}`);
    }
    return intent;
  }

  private setStatus(id: string, status: PaymentIntentInfo["status"]): void {
    const intent = this.findIntent(id);
    intent.status = status;
  }
}
