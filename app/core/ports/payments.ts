// 支付网关端口（#466 从 ports.ts 拆出；#515 扩展收款三方法）。

import type { Cents } from "../money";

/** 离线扣款用的已保存付款方式（Organization 共享卡，ADR 0010）。 */
export interface SavedPaymentMethod {
  customerId: string;
  paymentMethodId: string;
}

export interface CreatePaymentIntentInput {
  jobId: string;
  amount: Cents;
  /**
   * 带 customer 时按离线扣款创建并立即确认（off_session + confirm，
   * ADR 0010：Member 以 Organization 名义发布 Job 时扣共享付款方式）。
   */
  customer?: SavedPaymentMethod;
}

export interface RefundInput {
  paymentIntentId: string;
  amount: Cents;
  idempotencyKey: string;
}

/**
 * PaymentIntent 的对外信息。status 是 Stripe PaymentIntent 状态里
 * 与本平台流程相关的子集（不含手动 capture 的 requires_capture），
 * Fake 使用同一套值。
 */
export interface PaymentIntentInfo {
  id: string;
  jobId: string;
  amount: Cents;
  status:
    | "requires_payment_method"
    | "requires_confirmation"
    | "requires_action"
    | "processing"
    | "succeeded"
    | "canceled";
  /** 客户端确认用；离线扣款（off_session）不需要，为 null。 */
  clientSecret: string | null;
}

/** 支付网关：真实实现涉及真实资金，红线外另票处理；Core 只面对接口。 */
export interface PaymentGateway {
  charge(requesterId: string, amount: Cents): Promise<{ reference: string }>;
  payout(workerId: string, amount: Cents): Promise<{ reference: string }>;

  /**
   * 创建收款意图，幂等键就是 jobId：同一个 Job 重复创建返回同一个
   * PaymentIntent（Stripe 幂等键缓存 24 小时，#515）。
   */
  createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<PaymentIntentInfo>;

  getPaymentIntent(id: string): Promise<PaymentIntentInfo>;

  /** 按给定金额部分退款；同一 idempotencyKey 重放不重复退款。 */
  refund(input: RefundInput): Promise<{ reference: string }>;
}
