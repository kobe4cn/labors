// 记录调用的假支付网关（#466 从 fakes.ts 拆出；#515 扩展收款三方法；
// #1122 加绑定付款方式的 SetupIntent 操作与离线扣款结果旋钮；#1341 加
// refund 失败旋钮；#1474 退款记录带账本分录 id，同键换了它按参数不同
// 抛错；#1986 加 Top-up 的意图创建与取消，首次付款与兜底查询都跳过
// Top-up 的意图；#1987 同键不同参数的冲突归到端口的
// GatewayIdempotencyConflictError；#2091 加网关外退款造数
// seedExternalRefund 与按退款号取退款 getRefund；#2127 同 topUpId 换了
// jobId 同样按冲突抛错，端口返回值去掉内部记录的 topUpId、与 Stripe
// 同形（publicIntent）；#2131 加按收款意图列退款的 listRefunds，重放核对
// 用；#3414 加按次数的 createPaymentIntent 失败旋钮
// failNextPaymentIntents（限流退避重试的单测用）；#3776 拒绝旋钮注入的
// 网关拒绝按幂等键缓存，同一个键重放拿回同一个错误（同 Stripe）。

import { randomUUID } from "node:crypto";

import type { Cents } from "../money";
import {
  GatewayIdempotencyConflictError,
  isRefundBalanceInsufficientError,
  isRefundRejectedError,
  RefundAlreadyCompletedError,
  SetupIntentNotFoundError,
} from "../ports";
import type {
  CancelPaymentIntentResult,
  CreatePaymentIntentInput,
  CreateTopUpPaymentIntentInput,
  GatewayRefundInfo,
  GatewayRefundStatus,
  PaymentGateway,
  PaymentIntentInfo,
  PaymentMethodSummary,
  RefundInput,
  RefundResult,
  SetupIntentInfo,
} from "../ports";

export interface PayoutCall {
  workerId: string;
  amount: Cents;
}

/**
 * 拒绝旋钮注入的错误是不是网关明确答复的拒绝（4xx）：拒绝、平台余额
 * 不足、已全额退款。只有这类按幂等键缓存；普通 Error 模拟的是请求没
 * 送到网关（网络错误），没有可重放的响应
 */
function isGatewayRejection(error: Error): boolean {
  return (
    isRefundRejectedError(error) ||
    isRefundBalanceInsufficientError(error) ||
    error instanceof RefundAlreadyCompletedError
  );
}

/** 已生效的退款（同一 idempotencyKey 的重放不重复记录）。 */
export interface RefundCall {
  paymentIntentId: string;
  amount: Cents;
  idempotencyKey: string;
  /** 对应的账本分录 id；没有分录的退款路径为 null（网关侧不写 metadata）。 */
  ledgerEntryId: string | null;
  reference: string;
}

/**
 * refund() 返回的网关侧创建时间（#2945）：固定值，与派发时钟无关，
 * 测试据此断言 pending 事件的 at 来自网关而不是规则时钟。
 */
export const FAKE_REFUND_CREATED_AT = new Date("2026-12-08T00:30:00.000Z");

/** Fake 里记下的绑定（#1122）：SetupIntent 与挂上的付款方式摘要。 */
interface FakeSetupIntent {
  id: string;
  clientSecret: string;
  customerId: string;
  status: SetupIntentInfo["status"];
  paymentMethodId?: string;
}

/**
 * Fake 里记下的收款意图：Top-up 的意图（#1986）额外带 topUpId。首次
 * 付款的去重与 findSucceededPaymentIntentByJob 都按它跳过 Top-up 的
 * 意图——两者按不同键去重，不能互相命中。
 */
interface FakePaymentIntent extends PaymentIntentInfo {
  /** 只有 Top-up 的意图有。 */
  topUpId?: string;
}

/**
 * 记录调用、可配置让下一次 createPaymentIntent 失败的假支付网关。
 * 收款意图按 jobId（首次付款）与 topUpId（Top-up，#1986）两套键分别去重
 * 实现幂等，与 Stripe 的幂等键语义对齐：同键不同参数（金额）的重放抛错
 * 而不是静默返回旧意图。
 */
export class FakePaymentGateway implements PaymentGateway {
  readonly payouts: PayoutCall[] = [];
  readonly paymentIntents: FakePaymentIntent[] = [];
  readonly refunds: RefundCall[] = [];
  /** customerId → organizationId（网关侧 metadata 的对应物）。 */
  readonly customers = new Map<string, string>();
  readonly setupIntents = new Map<string, FakeSetupIntent>();
  /**
   * 已知付款方式的摘要。解绑不从 Map 删除：Stripe 的 detach 之后
   * 仍可按 id retrieve 到摘要，只是不能再用于扣款。
   */
  readonly paymentMethods = new Map<string, PaymentMethodSummary>();
  /** 付款方式 id → 当前挂着的 Customer；解绑即删除（#1243）。 */
  private readonly paymentMethodCustomers = new Map<string, string>();
  private failNextPaymentIntentsRemaining = 0;
  private nextPaymentIntentFailure: Error | undefined;
  /** #1122 的离线扣款旋钮：只作用于下一次带 customer 的创建。 */
  private nextOffSessionDeclineCode: string | undefined;
  private nextOffSessionRequiresAction = false;
  private nextRefundError: Error | undefined;

  /** nextRefundPending 的旋钮状态：只作用一次（#2945）。 */
  private nextRefundPendingOnce = false;
  /** rejectRefundsFor 的旋钮状态：按 PaymentIntent 持续生效（#3633）。 */
  private readonly refundRejections = new Map<string, Error>();
  /**
   * 按幂等键缓存的网关拒绝（#3776）：Stripe 在 API 开始执行后缓存结果，
   * 400 错误也算，之后 24 小时内同一个键重放拿回同一个错误——即使平台
   * 已经充值。拒绝旋钮抛出的是网关明确答复的拒绝时记在这里；模拟网络
   * 错误的普通 Error 没有「网关已执行」这回事，不记。expireIdempotencyKeys
   * 连它一起清
   */
  private readonly cachedRefundErrors = new Map<string, Error>();
  /**
   * 各 PaymentIntent 被拒的 refund() 调用次数（含跨轮重试）：被拒的调用
   * 不往 refunds 记（没有退款对象），「只调了网关几次」靠它断言。
   */
  readonly refundRejectionAttempts = new Map<string, number>();
  private nextReference = 1;
  /**
   * 网关上的退款，按退款号（#2091）：refund() 发出的与
   * seedExternalRefund 造的网关外退款都记在这里，getRefund 查它，按
   * paymentIntentId 过滤就是 listRefunds（#2131）。平台退款带
   * ledgerEntryId（对应真实网关的退款 metadata），网关外的没有。
   * refunds 数组记的是调用记录（含幂等键），这里是网关侧的读回视图，
   * 两者分开记。
   */
  private readonly refundsById = new Map<string, GatewayRefundInfo>();

  /**
   * 让前 n 次 createPaymentIntent 抛错（#3414，测限流退避重试用）：
   * 传 error 时抛它（如端口的 GatewayRateLimitedError），不传抛普通
   * Error。抛错的那几次不建意图——模拟请求没被网关受理。
   */
  failNextPaymentIntents(n: number, error?: Error): void {
    this.failNextPaymentIntentsRemaining = n;
    this.nextPaymentIntentFailure = error;
  }

  /** 让下一次 createPaymentIntent 抛错，用于测失败路径。 */
  failNextPaymentIntent(): void {
    this.failNextPaymentIntents(1);
  }

  /**
   * 让下一次 refund 抛错（#1341），用于测失败路径：传 error 时抛它
   * （如端口的 RefundAlreadyCompletedError），不传抛普通 Error。抛错的那
   * 一次不往 refunds 记——模拟请求没被网关受理。只作用一次。
   */
  failNextRefund(error?: Error): void {
    this.nextRefundError = error ?? new Error("payment gateway refund failed");
  }

  /**
   * 让某个 PaymentIntent 的 refund 持续抛给定的错误（#3633），模拟
   * Stripe 明确拒绝创建退款（卡错误、参数错误这类重试也不会过的拒绝）：
   * 命中时抛 error、不往 refunds 记（请求被拒，没有退款对象）。与只作用
   * 一次的 failNextRefund 不同，它跨轮持续生效——测「拒绝后不再重试」
   * 用。clearRefundRejections() 清除。
   */
  rejectRefundsFor(paymentIntentId: string, error: Error): void {
    this.refundRejections.set(paymentIntentId, error);
  }

  /** 清掉 rejectRefundsFor 的全部拒绝（如 Operator 处理后重派成功）。 */
  clearRefundRejections(): void {
    this.refundRejections.clear();
  }

  /**
   * 让下一次 refund() 回 `status: "pending"`（#2945）：模拟 Stripe 受理
   * 退款但还没到账。网关侧 refundsById 也记成 pending，getRefund /
   * listRefunds 读回一致。只作用一次；不设时 refund() 回 succeeded。
   */
  nextRefundPending(): void {
    this.nextRefundPendingOnce = true;
  }

  /**
   * 让下一次离线扣款（带 customer 的 createPaymentIntent）按发卡行
   * 拒绝收场：状态 requires_payment_method + 给定错误码，不抛
   * （#1122：被拒是业务结果，网络错误才抛）。只作用一次。
   */
  declineNextOffSessionPayment(code: string): void {
    this.nextOffSessionDeclineCode = code;
  }

  /**
   * 让下一次离线扣款被发卡行要求验证。与 Stripe 适配器同形：创建返回
   * requires_action + declineCode "authentication_required"，
   * getPaymentIntent 读回网关上的真实状态 requires_payment_method + 同一
   * 错误码。只作用一次；与 declineNextOffSessionPayment 同时设置时被拒
   * 优先，一次扣款把两个旋钮都清掉。
   */
  requireActionNextOffSessionPayment(): void {
    this.nextOffSessionRequiresAction = true;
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
    if (this.failNextPaymentIntentsRemaining > 0) {
      this.failNextPaymentIntentsRemaining -= 1;
      throw (
        this.nextPaymentIntentFailure ??
        new Error("payment gateway createPaymentIntent failed")
      );
    }
    const existing = this.paymentIntents.find(
      (intent) =>
        intent.jobId === input.jobId &&
        // Top-up 的意图按 topUpId 另去重（#1986），不算同一 Job 的首次付款
        intent.topUpId === undefined,
    );
    if (existing) {
      if (existing.amount !== input.amount) {
        throw new Error(
          `payment intent for job ${input.jobId} already exists with amount ${existing.amount}, got ${input.amount}`,
        );
      }
      // 幂等重放：Stripe 原样重放第一次的结果（含被拒的 402 错误），
      // 适配器再按同一规则归一，所以要求验证的重放也回 requires_action
      return input.customer
        ? offSessionView(publicIntent(existing))
        : publicIntent(existing);
    }
    // 意图 id 不走 nextReference 自增：e2e / seed-demo 每次组装都 new 一个
    // 本类，跨实例的自增会从头数，同一个库里第二次发布就撞
    // job_payments.payment_intent_id 的唯一约束。真实网关的意图 id 本就
    // 全局唯一（约束按这个语义建），fake 用随机后缀对齐（#694）。
    const id = `pi_fake_${randomUUID()}`;
    const intent: PaymentIntentInfo = input.customer
      ? // 离线扣款已确认（off_session + confirm）。旋钮造被拒 / 要求
        // 验证的结果（以状态返回，不抛，#1122）；否则停在 processing
        // 模拟异步结算，测试用 succeed(id) 推进到 succeeded（ADR 0010：
        // 离线扣卡可能被要求验证、失败）
        {
          id,
          jobId: input.jobId,
          amount: input.amount,
          clientSecret: null,
          ...this.takeOffSessionOutcome(),
        }
      : {
          id,
          jobId: input.jobId,
          amount: input.amount,
          status: "requires_payment_method",
          clientSecret: `${id}_secret_fake`,
        };
    this.paymentIntents.push(intent);
    return input.customer ? offSessionView(intent) : { ...intent };
  }

  /**
   * 为 Top-up 建收款意图（#1986）：按 topUpId 去重，与首次付款互不命中
   * （createPaymentIntent 那边也跳过带 topUpId 的意图）。同 topUpId 换了
   * 参数（金额、jobId）按「同键不同参数」抛错，与 Stripe 幂等键
   * `topup:<topUpId>` 的语义对齐（#2127）。
   */
  async createTopUpPaymentIntent(
    input: CreateTopUpPaymentIntentInput,
  ): Promise<PaymentIntentInfo> {
    const existing = this.paymentIntents.find(
      (intent) => intent.topUpId === input.topUpId,
    );
    if (existing) {
      if (existing.amount !== input.amount || existing.jobId !== input.jobId) {
        // 同键不同参数（#1987）：归到端口的 GatewayIdempotencyConflictError，
        // 与 Stripe 适配器的口径一致，调用方用一种 instanceof 分辨冲突
        throw new GatewayIdempotencyConflictError();
      }
      return publicIntent(existing);
    }
    // 意图 id 的形状与首次付款一致（随机后缀，见 createPaymentIntent 里
    // 的注释）；在线付款，不确认，停在 requires_payment_method
    const id = `pi_fake_${randomUUID()}`;
    const intent: FakePaymentIntent = {
      id,
      jobId: input.jobId,
      topUpId: input.topUpId,
      amount: input.amount,
      status: "requires_payment_method",
      clientSecret: `${id}_secret_fake`,
    };
    this.paymentIntents.push(intent);
    return publicIntent(intent);
  }

  async getPaymentIntent(id: string): Promise<PaymentIntentInfo> {
    return publicIntent(this.findIntent(id));
  }

  async cancelPaymentIntent(id: string): Promise<CancelPaymentIntentResult> {
    const intent = this.findIntent(id);
    // 已扣款成功的取消不了：业务结果交回，不抛未分类的错（#1986），
    // 调用方据此改走退款。状态也不动：钱已经到账
    if (intent.status === "succeeded") {
      return { outcome: "succeeded" };
    }
    intent.status = "canceled";
    return { outcome: "canceled" };
  }

  async findSucceededPaymentIntentByJob(
    jobId: string,
  ): Promise<PaymentIntentInfo | undefined> {
    // 兜底对账（#1033）用。Fake 每个 Job 至多一条首次付款意图
    //（createPaymentIntent 按 jobId 去重），没有成功的就 undefined。
    // Top-up 的意图跳过（#1986）：只有 Top-up 成功不算首次付款成功。
    const intent = this.paymentIntents.find(
      (item) =>
        item.jobId === jobId &&
        item.status === "succeeded" &&
        item.topUpId === undefined,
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

  // #1122：Organization 绑定付款方式的端口（ADR 0010）。Fake 的 Map
  // 只记归属与摘要，不做扣款校验——离线扣款能不能用某个付款方式由
  // 调用方的业务规则（Member 权限、金额上限）决定，网关端口不重复管。

  async createCustomer(input: {
    organizationId: string;
  }): Promise<{ customerId: string }> {
    const customerId = `cus_fake_${randomUUID()}`;
    this.customers.set(customerId, input.organizationId);
    return { customerId };
  }

  async createSetupIntent(customerId: string): Promise<SetupIntentInfo> {
    if (!this.customers.has(customerId)) {
      throw new Error(`customer not found: ${customerId}`);
    }
    const id = `seti_fake_${randomUUID()}`;
    const intent: FakeSetupIntent = {
      id,
      // 与 Stripe 同形：clientSecret 以 intent id 开头（契约用例断言）
      clientSecret: `${id}_secret_fake`,
      customerId,
      status: "requires_payment_method",
    };
    this.setupIntents.set(id, intent);
    return { ...intent };
  }

  async getSetupIntent(id: string): Promise<SetupIntentInfo> {
    return { ...this.findSetupIntent(id) };
  }

  async getPaymentMethodSummary(
    paymentMethodId: string,
  ): Promise<PaymentMethodSummary> {
    return { ...this.findPaymentMethod(paymentMethodId) };
  }

  async detachPaymentMethod(paymentMethodId: string): Promise<void> {
    // 摘要留在 paymentMethods 里：Stripe 解绑后仍可 retrieve（见
    // paymentMethods 的注释），只是不能再用于扣款
    this.findPaymentMethod(paymentMethodId);
    this.paymentMethodCustomers.delete(paymentMethodId);
  }

  async getPaymentMethodCustomerId(
    paymentMethodId: string,
  ): Promise<string | undefined> {
    this.findPaymentMethod(paymentMethodId);
    return this.paymentMethodCustomers.get(paymentMethodId);
  }

  /**
   * 把 SetupIntent 推成 succeeded 并挂上付款方式（模拟客户端完成绑定
   * 授权）。付款方式默认是测试卡，可用参数换成 NZ BECS 等其他形状；
   * 供契约用例和后续绑定票用。
   */
  async completeSetupIntent(
    id: string,
    paymentMethod?: Omit<PaymentMethodSummary, "brand"> & {
      brand?: string;
    },
  ): Promise<void> {
    const intent = this.findSetupIntent(id);
    if (intent.paymentMethodId !== undefined) {
      throw new Error(`setup intent ${id} already completed`);
    }
    const paymentMethodId = `pm_fake_${randomUUID()}`;
    let summary: PaymentMethodSummary;
    if (paymentMethod === undefined || paymentMethod.type === "card") {
      summary = {
        type: "card",
        brand: paymentMethod?.brand ?? "visa",
        last4: paymentMethod?.last4 ?? "4242",
      };
    } else {
      summary = { type: "nz_bank_account", last4: paymentMethod.last4 };
    }
    this.paymentMethods.set(paymentMethodId, summary);
    this.paymentMethodCustomers.set(paymentMethodId, intent.customerId);
    intent.status = "succeeded";
    intent.paymentMethodId = paymentMethodId;
  }

  /**
   * refund() 被网关拒绝：记一次被拒的调用（含重放撞上缓存的那次），
   * 返回要抛的错误。被拒的调用不往 refunds 记——没有退款对象
   */
  private rejectRefund(paymentIntentId: string, error: Error): Error {
    this.refundRejectionAttempts.set(
      paymentIntentId,
      (this.refundRejectionAttempts.get(paymentIntentId) ?? 0) + 1,
    );
    return error;
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    // 失败旋钮先于一切（含幂等重放和缓存拒绝的判断）：模拟网关这次请求
    // 整个没受理，重放撞上它同样是失败，由调用方重试。
    if (this.nextRefundError !== undefined) {
      const error = this.nextRefundError;
      this.nextRefundError = undefined;
      throw error;
    }
    // 这个键上已经缓存过网关的拒绝：同一个键重放拿回同一个错误（#3776），
    // 与拒绝旋钮现在开没开无关
    const cached = this.cachedRefundErrors.get(input.idempotencyKey);
    if (cached !== undefined) {
      throw this.rejectRefund(input.paymentIntentId, cached);
    }
    // 拒绝旋钮同样先于幂等重放的判断：Stripe 对同一笔退款的拒绝是
    // 确定性的，重放撞上它还是被拒。计数在抛错之前。
    const rejection = this.refundRejections.get(input.paymentIntentId);
    if (rejection !== undefined) {
      // 网关明确答复的拒绝（4xx）按幂等键缓存
      if (isGatewayRejection(rejection)) {
        this.cachedRefundErrors.set(input.idempotencyKey, rejection);
      }
      throw this.rejectRefund(input.paymentIntentId, rejection);
    }
    const intent = this.findIntent(input.paymentIntentId);
    // 幂等键已过期（expireIdempotencyKeys）的旧退款不参与重放：同一个
    // 键会新开一笔退款、拿到新退款号，对应 Stripe 24 小时后键失效。
    const replay = this.refunds.find(
      (refund) =>
        refund.idempotencyKey === input.idempotencyKey &&
        !this.expiredRefunds.has(refund),
    );
    if (replay) {
      if (
        replay.paymentIntentId !== input.paymentIntentId ||
        replay.amount !== input.amount ||
        replay.ledgerEntryId !== input.ledgerEntryId
      ) {
        throw new Error(
          `idempotency key ${input.idempotencyKey} already used for a different refund`,
        );
      }
      // 重放返回的是同一笔已存在的退款，status 也从网关侧记录读回
      return this.refundResult(replay.reference);
    }
    if (intent.status !== "succeeded") {
      throw new Error(
        `payment intent ${input.paymentIntentId} is ${intent.status}, only succeeded intents can be refunded`,
      );
    }
    // 失败的退款（failRefund）钱已回到 PaymentIntent 上，不再占可退额度，
    // 与 Stripe 一致
    const refunded = this.refunds
      .filter(
        (refund) =>
          refund.paymentIntentId === input.paymentIntentId &&
          !this.isFailedRefund(refund.reference),
      )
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
      ledgerEntryId: input.ledgerEntryId,
      reference,
    });
    // pending 旋钮在这里消耗：只作用于真正新开的退款（重放读旧记录，
    // 见上面的 replay 分支）
    const pending = this.nextRefundPendingOnce;
    this.nextRefundPendingOnce = false;
    // 网关侧也记一份：refund() 发出的退款同样按 reference 查得到（#2091）。
    // 分录 id 非空时记进 ledgerEntryId（#2131），对应真实网关把
    // RefundInput.ledgerEntryId 写进退款的 metadata；null 的路径整个不写
    const gatewaySide: GatewayRefundInfo = {
      id: reference,
      paymentIntentId: input.paymentIntentId,
      amount: input.amount,
      status: pending ? "pending" : "succeeded",
    };
    if (input.ledgerEntryId !== null) {
      gatewaySide.ledgerEntryId = input.ledgerEntryId;
    }
    this.refundsById.set(reference, gatewaySide);
    return this.refundResult(reference);
  }

  /**
   * 组装 refund() 的返回值（#2945）：status 读网关侧记录、没记到按
   * succeeded 处理；createdAt 取固定时间——真实适配器给的是 Stripe 的
   * refund.created，替身里金额与时间无关紧要，固定值方便断言。
   */
  private refundResult(reference: string): {
    reference: string;
    status: GatewayRefundStatus;
    createdAt: Date;
  } {
    const recorded = this.refundsById.get(reference);
    return {
      reference,
      status: recorded?.status ?? "succeeded",
      createdAt: FAKE_REFUND_CREATED_AT,
    };
  }

  /**
   * 造一笔网关外退款（#2091）：Stripe 后台手工退的那种——不经过本
   * fake 的 refund()，没有幂等键和 metadata。退款号是 Stripe 形状的
   * re_ 开头；不校验 paymentIntentId 是否在本 fake 的意图里，手工退
   * 可能发生在任意一笔收款上。同一个退款号重复造是测试写错了，抛错。
   */
  async seedExternalRefund(input: {
    id: string;
    paymentIntentId: string;
    amount: Cents;
    status: GatewayRefundStatus;
  }): Promise<GatewayRefundInfo> {
    if (!input.id.startsWith("re_")) {
      throw new Error("seedExternalRefund: refund id must start with re_");
    }
    if (this.refundsById.has(input.id)) {
      throw new Error(`seedExternalRefund: refund ${input.id} already exists`);
    }
    const info: GatewayRefundInfo = { ...input };
    this.refundsById.set(input.id, info);
    return { ...info };
  }

  /**
   * 把 refund() 发出的一笔退款改成 failed（#2129）：模拟 Stripe 上退款
   * 后来失败、钱回到 PaymentIntent。之后 refund() 的超额检查不再算它，
   * getRefund 读回 failed。退款号不是 refund() 发出的是测试写错了，抛错。
   */
  failRefund(reference: string): void {
    const refund = this.refundsById.get(reference);
    if (
      refund === undefined ||
      !this.refunds.some((sent) => sent.reference === reference)
    ) {
      throw new Error(`failRefund: refund ${reference} was not issued by refund()`);
    }
    this.refundsById.set(reference, { ...refund, status: "failed" });
  }

  /**
   * 把 refund() 发出的一笔 pending 退款改成 succeeded（#2945）：模拟
   * Stripe 的 refund.updated（succeeded）webhook 到达后网关侧的终态，
   * 给 #2947（确认后补发通知）的测试接续用。退款号不是 refund() 发出的
   * 是测试写错了，抛错；把非 pending 的退款 settle 也是测试写错了，抛错。
   */
  settleRefund(reference: string): void {
    const refund = this.refundsById.get(reference);
    if (
      refund === undefined ||
      !this.refunds.some((sent) => sent.reference === reference)
    ) {
      throw new Error(
        `settleRefund: refund ${reference} was not issued by refund()`,
      );
    }
    if (refund.status !== "pending") {
      throw new Error(
        `settleRefund: refund ${reference} is ${refund.status}, only pending refunds can be settled`,
      );
    }
    this.refundsById.set(reference, { ...refund, status: "succeeded" });
  }

  /** expireIdempotencyKeys 标过期的退款：refund() 的幂等重放不再认它们。 */
  private readonly expiredRefunds = new Set<RefundCall>();

  /**
   * 测试旋钮（#2345）：把到目前为止 refund() 发出的退款的幂等键全部标成
   * 过期，模拟 Stripe 幂等键 24 小时后失效。之后用同一个键调 refund()
   * 会新开一笔退款、生成新的退款号，而不是重放拿回旧退款号。
   */
  expireIdempotencyKeys(): void {
    for (const refund of this.refunds) {
      this.expiredRefunds.add(refund);
    }
    // 按键缓存的拒绝随幂等键一起过期（#3776）
    this.cachedRefundErrors.clear();
  }

  private isFailedRefund(reference: string): boolean {
    const status = this.refundsById.get(reference)?.status;
    return status === "failed" || status === "canceled";
  }

  /**
   * 按退款号取退款（#2091）：网关上没有这个退款号返回 undefined，不抛
   * 错——手工抄进来的退款号抄错是正常输入，不是故障。
   */
  async getRefund(refundId: string): Promise<GatewayRefundInfo | undefined> {
    const refund = this.refundsById.get(refundId);
    return refund === undefined ? undefined : { ...refund };
  }

  // #2131：按收款意图列出全部退款，幂等键过期后重放的核对用。网关外的
  // 退款（seedExternalRefund）一样在列表里；顺序按记录先后，契约用例不
  // 依赖顺序。
  async listRefunds(paymentIntentId: string): Promise<GatewayRefundInfo[]> {
    const refunds: GatewayRefundInfo[] = [];
    for (const refund of this.refundsById.values()) {
      if (refund.paymentIntentId !== paymentIntentId) {
        continue;
      }
      refunds.push({ ...refund });
    }
    return refunds;
  }

  private findIntent(id: string): FakePaymentIntent {
    const intent = this.paymentIntents.find((item) => item.id === id);
    if (!intent) {
      throw new Error(`payment intent not found: ${id}`);
    }
    return intent;
  }

  private findSetupIntent(id: string): FakeSetupIntent {
    const intent = this.setupIntents.get(id);
    if (intent === undefined) {
      // 端口的错误类型（#1317）：与 Stripe 适配器同一个类，core 靠
      // instanceof 把「id 不存在」和网关故障分开。message 不带 id。
      throw new SetupIntentNotFoundError();
    }
    return intent;
  }

  private findPaymentMethod(id: string): PaymentMethodSummary {
    const summary = this.paymentMethods.get(id);
    if (summary === undefined) {
      throw new Error(`payment method not found: ${id}`);
    }
    return summary;
  }

  private setStatus(id: string, status: PaymentIntentInfo["status"]): void {
    const intent = this.findIntent(id);
    intent.status = status;
  }

  /**
   * 取走两个离线扣款旋钮并给出网关上记下的结果：被拒优先，其次要求
   * 验证，默认 processing。两个旋钮一次清掉，不泄漏到下一次扣款；没有
   * 错误码时不写 declineCode 键（与 Stripe 适配器一致）。
   */
  private takeOffSessionOutcome(): Pick<
    PaymentIntentInfo,
    "status" | "declineCode"
  > {
    const declineCode = this.nextOffSessionDeclineCode;
    const requiresAction = this.nextOffSessionRequiresAction;
    this.nextOffSessionDeclineCode = undefined;
    this.nextOffSessionRequiresAction = false;
    if (declineCode !== undefined) {
      return { status: "requires_payment_method", declineCode };
    }
    if (requiresAction) {
      return {
        status: "requires_payment_method",
        declineCode: AUTHENTICATION_REQUIRED,
      };
    }
    return { status: "processing" };
  }
}

/** 发卡行要求验证的错误码（与 Stripe 的 code / decline_code 同值）。 */
const AUTHENTICATION_REQUIRED = "authentication_required";

/**
 * 离线扣款创建的返回值：网关上记的是 requires_payment_method +
 * authentication_required 时归一成 requires_action（同 Stripe 适配器）。
 */
function offSessionView(intent: PaymentIntentInfo): PaymentIntentInfo {
  if (
    intent.status === "requires_payment_method" &&
    intent.declineCode === AUTHENTICATION_REQUIRED
  ) {
    return { ...intent, status: "requires_action" };
  }
  return { ...intent };
}

/**
 * 端口返回值与 Stripe 同形（#2127）：内部记录的 topUpId（去重、兜底查询
 * 按它跳过 Top-up 的意图）是 Fake 的私有实现细节，不带出——调用方要是
 * 能从返回值读到它，写出的就是只在 Fake 上跑得通的代码。契约用例用
 * toEqual 锁住键集合。
 */
function publicIntent(intent: FakePaymentIntent): PaymentIntentInfo {
  const { topUpId: _topUpId, ...info } = intent;
  return info;
}
