// 支付网关端口（#466 从 ports.ts 拆出；#515 扩展收款三方法；#1033 加
// 按 Job 找已扣款意图的兜底查询；#1122 加 Organization 绑定付款方式的
// SetupIntent 操作与离线扣款结果，ADR 0010；#1317 加 SetupIntent 不存在
// 的错误类型；#1341 加「已全额退款」的错误类型；#1474 退款带账本分录 id；
// #1986 加 Top-up 的收款意图创建、取消与兜底查询的 Top-up 排除，ADR 0018；
// #2091 加按退款号取退款 getRefund，退款对账用；#2131 加按收款意图列
// 退款的 listRefunds，幂等键过期后重放的核对用）。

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

/**
 * 为 Top-up 建收款意图的输入（#1986，ADR 0018）：Price Change 加价与
 * Variation 的补付用一次新的付款完成，走在线付款页，不从存好的卡上
 * 离线扣款，所以没有 CreatePaymentIntentInput 的 customer 字段。
 */
export interface CreateTopUpPaymentIntentInput {
  /** 这笔 Top-up 所属的 Job：进网关侧 metadata 与 transfer_group，对账用。 */
  jobId: string;
  /**
   * 这笔 Top-up 的 id：幂等键按它固定（`topup:<topUpId>`），同一个
   * topUpId 重复创建返回同一个 PaymentIntent；与首次付款的幂等键
   * （jobId）空间不同，同一 Job 的两笔意图互不命中。
   */
  topUpId: string;
  amount: Cents;
}

export interface RefundInput {
  paymentIntentId: string;
  amount: Cents;
  idempotencyKey: string;
  /**
   * 这笔退款对应的账本分录 id，网关侧记在退款的 metadata 里，用来对账
   * （#1474）：幂等键有时效（Stripe 24 小时），过期后的重放网关不再认
   * 键、会真的再退一次，到时候靠它查出重复退款。没有分录的退款路径
   * （失败后到账的全额退款，钱从没入账）传 null，网关侧不写 metadata，
   * 对账靠幂等键。必填而不是可选：漏传要由 typecheck 报错。
   */
  ledgerEntryId: string | null;
}

/**
 * 网关意图（PaymentIntent / SetupIntent）的状态：Stripe 状态里与本平台
 * 流程相关的子集（不含手动 capture 的 requires_capture）。Stripe 两边
 * 状态同名同义，两个接口共用这一份定义，Fake 使用同一套值。
 */
export type GatewayIntentStatus =
  | "requires_payment_method"
  | "requires_confirmation"
  | "requires_action"
  | "processing"
  | "succeeded"
  | "canceled";

/**
 * PaymentIntent 的对外信息。status 是 Stripe PaymentIntent 状态里
 * 与本平台流程相关的子集（不含手动 capture 的 requires_capture），
 * Fake 使用同一套值。
 */
export interface PaymentIntentInfo {
  id: string;
  jobId: string;
  amount: Cents;
  status: GatewayIntentStatus;
  /** 客户端确认用；离线扣款（off_session）不需要，为 null。 */
  clientSecret: string | null;
  /**
   * 离线扣款被发卡行拒绝时的错误码（只取 Stripe 的 decline_code，没有时
   * 取 code，不取 message）。状态联合不新增「失败」值：被拒就是 Stripe
   * 原样的 requires_payment_method + declineCode（#1122 决定 A）。
   * 发卡行要求验证时，带 customer 的 createPaymentIntent 返回
   * requires_action + declineCode "authentication_required"；之后
   * getPaymentIntent 读回的是网关上的真实状态 requires_payment_method
   * + 同一个 declineCode（Stripe 离线扣款要求验证时意图就停在这个状态）。
   */
  declineCode?: string;
}

/**
 * 取消收款意图的结果（#1986）：canceled 是取消成功，意图进 canceled
 * 终态；succeeded 是意图已经扣款成功、取消不了——这是业务结果不是
 * 异常，不抛未分类的错，调用方据此改走 refund（ADR 0018：到账时已经
 * 不能生效的 Top-up 自动退回）。网关自己的故障（网络、鉴权等）照旧
 * 原样抛。
 */
export type CancelPaymentIntentResult =
  | { outcome: "canceled" }
  | { outcome: "succeeded" };

/**
 * SetupIntent 的对外信息。status 与 PaymentIntentInfo 取同一套相关子集
 * （Stripe 两边状态同名同义），Fake 使用同一套值。
 */
export interface SetupIntentInfo {
  id: string;
  /** 客户端（Stripe Elements）确认绑定付款方式用。 */
  clientSecret: string;
  customerId: string;
  status: GatewayIntentStatus;
  /** 绑定完成（succeeded）后有值：挂到 Customer 上的付款方式 id。 */
  paymentMethodId?: string;
}

/**
 * 已保存付款方式的对外摘要：只有品牌与末 4 位。完整 PaymentMethod 带
 * 账单地址、指纹等敏感字段，不出端口（#1122）。
 */
export interface PaymentMethodSummary {
  type: "card" | "nz_bank_account";
  /** 卡品牌（Stripe 的小写串，如 visa）；银行账户没有品牌。 */
  brand?: string;
  /** 卡号 / 银行账号的末 4 位。 */
  last4: string;
}

/**
 * Stripe Refund 的状态全集（与 SDK 的 Refund.Status 同名同义）。getRefund
 * 不筛状态：退款对账要看网关上这笔退款现在到底是什么状态，pending /
 * failed 原样交回调用方，不像 findSucceededPaymentIntentByJob 只找
 * succeeded。
 */
export type GatewayRefundStatus =
  | "succeeded"
  | "pending"
  | "failed"
  | "canceled"
  | "requires_action";

/**
 * getRefund / listRefunds 读回的退款信息（#2091）：金额单位分；
 * paymentIntentId 是这笔退款退的是哪笔收款意图（Stripe 的
 * payment_intent，统一取 id）。
 */
export interface GatewayRefundInfo {
  id: string;
  paymentIntentId: string;
  amount: Cents;
  status: GatewayRefundStatus;
  /**
   * 退款 metadata 里的账本分录 id（#2131）：退款派发发出的退款网关侧都
   * 带（#1474），listRefunds 读回时据此认出「这笔退款是规则退的」；没有
   * 这个 metadata 的退款（网关外退款、没有分录的路径）不带这个字段。
   */
  ledgerEntryId?: string;
}

/** 支付网关：真实实现涉及真实资金，红线外另票处理；Core 只面对接口。 */
/** PaymentGateway.refund 的返回值；字段含义见 refund 的注释（#2945）。 */
export interface RefundResult {
  reference: string;
  status?: GatewayRefundStatus;
  createdAt?: Date;
}

export interface PaymentGateway {
  payout(workerId: string, amount: Cents): Promise<{ reference: string }>;

  /**
   * 创建收款意图，幂等键就是 jobId：同一个 Job 重复创建返回同一个
   * PaymentIntent（Stripe 幂等键缓存 24 小时，#515）。
   */
  createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<PaymentIntentInfo>;

  /**
   * 为 Top-up 创建收款意图（#1986，ADR 0018）。幂等键按 Top-up 固定
   * （`topup:<topUpId>`）：同一个 topUpId 重复创建（重试、重放）返回
   * 同一个 PaymentIntent，与首次付款的幂等键（jobId）空间不同，同一
   * Job 的 Top-up 意图与首次付款意图互不命中。metadata 同时带 jobId
   * 与 topUpId：jobId 是网关读回意图的必要字段，topUpId 供 webhook 按
   * Top-up 分派（#1987）。在线付款：只开卡、不 confirm，客户端凭
   * clientSecret 在付款页完成。
   */
  createTopUpPaymentIntent(
    input: CreateTopUpPaymentIntentInput,
  ): Promise<PaymentIntentInfo>;

  getPaymentIntent(id: string): Promise<PaymentIntentInfo>;

  /**
   * 取消收款意图（#1986）：Top-up 作废（还没付，Job 已被 Grab、已取消，
   * ADR 0018）时取消意图。结果见 CancelPaymentIntentResult：「意图已经
   * 扣款成功」交回 succeeded 而不抛未分类的错，调用方据此改走 refund；
   * 已 canceled 的意图重复取消照样回 canceled。
   */
  cancelPaymentIntent(id: string): Promise<CancelPaymentIntentResult>;

  /**
   * 按 metadata.jobId 找该 Job 名下已扣款成功（succeeded）的
   * PaymentIntent；没有（从未创建、或还没有一条成功）返回 undefined。
   * 带 metadata.topUpId 的意图不算（#1986）：那是 Top-up 的补付，不是
   * 首次付款，把它当首次付款找回会重复记账。给待付款超时对账的兜底用
   * （#1033）：succeeded webhook 比 setJobPaymentIntent 落库先到时，
   * 付款记录上还没有 intent id，靠它把已扣款的意图找回来补记。真实
   * 实现走 Stripe Search API，数据可查有约 1 分钟延迟——只用于超时
   * 兜底，不用于读后即写的强一致流程。
   */
  findSucceededPaymentIntentByJob(
    jobId: string,
  ): Promise<PaymentIntentInfo | undefined>;

  /**
   * 按给定金额部分退款；同一 idempotencyKey 重放不重复退款。网关以
   * 「这笔已全额退款」拒绝时抛 RefundAlreadyCompletedError（#1341：
   * 幂等键有时效，Stripe 24 小时，过期后的重放网关不再认键）；网络、
   * 鉴权这些网关自己的故障照旧原样抛，不归成「已退款」。
   *
   * ledgerEntryId 非 null 时网关侧把分录 id 写进退款的 metadata，对账用
   * （#1474：幂等键过期后靠它查出重复退款）；传 null 时不写 metadata。
   * 它也是退款参数的一部分：同一幂等键换了它，按「参数不同」抛错，不能
   * 当成重放返回旧的 reference。
   *
   * status 是网关退款当前的状态（#2945）：Stripe 当场受理但还没到账时
   * 回 pending（requires_action 也算没到账）。可选是为了不动现有测试
   * 替身：适配器没给出 status 的一律按 succeeded 处理（当场已到账）。
   * createdAt 是网关侧退款创建时间：pending 事件的 at 用它而不是调用方
   * 的时钟，晚到的 refund.updated 事件才不会被打成乱序丢掉（#2945）。
   */
  refund(input: RefundInput): Promise<RefundResult>;

  /**
   * 按 Stripe 退款号取退款（#2091，退款对账 1/5）：对账入口拿 Stripe
   * 后台手工退的退款号核对——退款在不在、退的是哪笔收款意图、金额
   * 多少、现在什么状态。只读，不带幂等键；真实适配器不缓存退款（多
   * 实例约束），每次都读网关。refund() 发出的退款同样按它的 reference
   * 查得到。网关上没有这个退款号时返回 undefined 而不抛错：手工抄进来
   * 的退款号抄错是正常输入，不是故障；网关自己的故障（网络、鉴权等）
   * 照旧原样抛，不归成「不存在」。
   */
  getRefund(refundId: string): Promise<GatewayRefundInfo | undefined>;

  /**
   * 列出这笔收款意图上的全部退款（#2131，退款派发对账 6/6）：幂等键
   * 过期后重放、网关答「已全额退款」时，派发规则向网关查这笔收款实际
   * 已退了多少（succeeded / pending 的金额之和），和账上核对后决定补落
   * 记录还是告警停手。列表接口强一致（Search 数据可查有约 1 分钟延迟，
   * 对账不能用），真实实现翻页取全：少一页就是把「对得上」错报成
   * 「对不上」。只读，不缓存退款（多实例约束）；网关自己的故障（网络、
   * 鉴权等）照旧原样抛，调用方据此把「核对不了」和「对不上账」分开。
   */
  listRefunds(paymentIntentId: string): Promise<GatewayRefundInfo[]>;

  /**
   * 为 Organization 建网关侧的 Customer（ADR 0010：每个 Organization 一个
   * Customer），网关侧 metadata 记 organizationId。去重由调用方负责：
   * Customer 是否已存在调用方自己查，不能靠本方法。真实适配器带按
   * Organization 固定的幂等键 `org-customer:${organizationId}`（#1317），
   * 并发 / 重试时网关回同一个 Customer；幂等键有时效（Stripe 24 小时），
   * 只用来少留空 Customer，不是长期的去重。
   */
  createCustomer(input: { organizationId: string }): Promise<{
    customerId: string;
  }>;

  /**
   * 给 Customer 建 SetupIntent（usage off_session，付款方式限卡与
   * NZ BECS Direct Debit）：客户端凭 clientSecret 完成绑定授权，之后
   * 平台才能用挂上的付款方式离线扣款（ADR 0010）。
   */
  createSetupIntent(customerId: string): Promise<SetupIntentInfo>;

  /**
   * 读 SetupIntent 的绑定进度：状态、归属 Customer、挂上的付款方式。
   * id 在网关上不存在时抛 SetupIntentNotFoundError；网关自己的故障
   * （网络、鉴权等）照旧原样抛，不归成「不存在」。
   */
  getSetupIntent(id: string): Promise<SetupIntentInfo>;

  /** 读付款方式的对外摘要（品牌、末 4 位）；不透传敏感字段。 */
  getPaymentMethodSummary(paymentMethodId: string): Promise<PaymentMethodSummary>;

  /**
   * 付款方式当前挂在哪个 Customer 上；已解绑（或从未挂上）返回
   * undefined（#1243）。确认绑定时用它核对：Stripe 的 SetupIntent 在
   * 付款方式解绑后仍是 succeeded，只看 SetupIntent 会把已解绑的付款
   * 方式写回来。
   */
  getPaymentMethodCustomerId(
    paymentMethodId: string,
  ): Promise<string | undefined>;

  /**
   * 解绑付款方式（Organization 管理员解除绑定用，ADR 0010）。解绑后
   * Stripe 侧仍可按 id 读到摘要，但不能再用于扣款。
   */
  detachPaymentMethod(paymentMethodId: string): Promise<void>;
}

/**
 * getSetupIntent 要读的 SetupIntent 在网关上不存在（#1317）。只有网关
 * 明确回答「没有这一条」才抛它；网络故障、鉴权失败这些网关自己的故障
 * 照旧原样抛，好让调用方把「调用方给错了 id」和「网关出故障」分开
 * （前者是 400，后者不是）。message 不带 id：路由层会把错误记进日志。
 * 内存版与真实适配器共用，调用方用 instanceof 判断。
 */
export class SetupIntentNotFoundError extends Error {
  constructor() {
    super("getSetupIntent: setup intent not found");
    this.name = "SetupIntentNotFoundError";
  }
}

/**
 * refund 要退的那笔已经全额退过了（#1341）：只有网关明确回答「已全额
 * 退款」才抛它；网络故障、鉴权失败这些网关自己的故障照旧原样抛，好让
 * 调用方把「钱已经退了」和「退款没成功、要重试」分开——前者该回 200
 * 停止重投，后者该回 5xx。内存版与真实适配器共用，调用方用 instanceof
 * 判断。
 */
export class RefundAlreadyCompletedError extends Error {
  constructor() {
    super("refund: payment already fully refunded");
    this.name = "RefundAlreadyCompletedError";
  }
}

/**
 * createCustomer / createSetupIntent 遇到网关的幂等冲突（#1366，两位
 * Organization 管理员并发发起绑定时，Stripe 对后到的请求回 409）：只有
 * 网关明确回答「幂等键冲突」才抛它；网络故障、鉴权失败这些网关自己的
 * 故障照旧原样抛。真实 stripe-node 对 409 抛的是 StripeAPIError（只有
 * 400 / 404 才是 StripeIdempotencyError），error.name 都是 "Error"，调用方没法
 * 分辨，由适配器按 rawType "idempotency_error" 转成它。
 * message 是固定文案、不带 cus_/seti_ 等 id：路由层会把错误记进日志。
 * 调用方用 instanceof 判断。
 */
export class GatewayIdempotencyConflictError extends Error {
  constructor() {
    super("payments gateway: idempotency conflict");
    this.name = "GatewayIdempotencyConflictError";
  }
}

/**
 * createPaymentIntent 遇到网关限流（#3414，#3341 第 1 部分）：只有网关
 * 明确回答「请求太多」（Stripe 对 429 抛 StripeRateLimitError）才抛它；
 * 卡错误、幂等冲突这些业务结果走各自的分支，网络故障、鉴权失败这些
 * 其他网关故障照旧原样抛。真实 stripe-node 下 error.name 是 "Error"，
 * 由适配器按错误子类 / rawType 转成它。限流时请求没被受理，按同一
 * 幂等键重试安全（withCreateIntentRetry，ADR 0010）。
 * message 是固定文案、不带 jobId：路由层会把错误记进日志。
 */
export class GatewayRateLimitedError extends Error {
  constructor() {
    super("payments gateway: rate limited");
    this.name = "GatewayRateLimitedError";
  }
}

/**
 * 判断是否网关限流：instanceof 失效时按 name 兜底，理由与
 * isPaymentLimitExceededError 相同（路由测试 vi.resetModules() 会让两边
 * 各持一份模块实例），name 全仓唯一。
 */
export function isGatewayRateLimitedError(
  error: unknown,
): error is GatewayRateLimitedError {
  if (error instanceof GatewayRateLimitedError) {
    return true;
  }
  return error instanceof Error && error.name === "GatewayRateLimitedError";
}

/**
 * refund 被 Stripe 明确拒绝（#3633，#3631 拆 1）：网关受理了请求但明确
 * 回答「这笔不能退」——卡错误（StripeCardError）与参数类错误
 * （StripeInvalidRequestError，「已全额退款」除外，那走
 * RefundAlreadyCompletedError；「平台余额不足」也除外，那走
 * RefundBalanceInsufficientError）。拒绝不因重试改变，调用方当「网关同步
 * 返回 failed」处理，不再重试；连接故障、限流、5xx、幂等冲突与其他
 * 未知错误不归成它（照旧原样抛、下一轮重试）。
 * message 是固定文案、不带 intent id：路由层会把错误记进日志。code 是
 * Stripe 的错误码（如 card_declined），只供对账查询。
 * 内存版与真实适配器共用，调用方用 instanceof 判断。
 */
export class RefundRejectedError extends Error {
  constructor(readonly code?: string) {
    super("refund: gateway rejected creating the refund");
    this.name = "RefundRejectedError";
  }
}

/**
 * 判断是否网关明确拒绝退款：instanceof 失效时按 name 兜底，理由与
 * isGatewayRateLimitedError 相同。
 */
export function isRefundRejectedError(
  error: unknown,
): error is RefundRejectedError {
  if (error instanceof RefundRejectedError) {
    return true;
  }
  return error instanceof Error && error.name === "RefundRejectedError";
}

/**
 * 平台在网关的余额不足（#3776）：Stripe 对 refund 回 balance_insufficient
 * （HTTP 400 的 StripeInvalidRequestError）。它形式上是 invalid_request，
 * 但原因是暂时的——平台账户充值后就能退——所以不算拒绝：调用方按可重试
 * 处理（走指数退避），首次遇到打一次运营告警。
 *
 * 不继承 RefundRejectedError：调用方先判 isRefundRejectedError，继承了
 * 会被当成拒绝、直接转失败。message 是固定文案、不带 intent id；code 是
 * Stripe 的错误码，只供对账查询。
 */
export class RefundBalanceInsufficientError extends Error {
  constructor(readonly code?: string) {
    super("refund: platform balance is insufficient");
    this.name = "RefundBalanceInsufficientError";
  }
}

/**
 * 判断是否网关回「平台余额不足」：instanceof 失效时按 name 兜底，理由与
 * isGatewayRateLimitedError 相同。
 */
export function isRefundBalanceInsufficientError(
  error: unknown,
): error is RefundBalanceInsufficientError {
  if (error instanceof RefundBalanceInsufficientError) {
    return true;
  }
  return (
    error instanceof Error && error.name === "RefundBalanceInsufficientError"
  );
}
