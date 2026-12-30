// parseStripeEvent 的单元测试（#860）：签名用 SDK 的
// Stripe.webhooks.generateTestHeaderString 造，不需要 Stripe 密钥
// （CI 只用 Fake，不配 STRIPE_*）。事件体手写最小结构——constructEvent
// 验签通过后不校验结构，字段由 parseStripeEvent 自己判型。
import { describe, expect, it } from "vitest";
import Stripe from "stripe";

import {
  isStripeSignatureError,
  isStripeWebhookMalformed,
  parseStripeEvent,
} from "./stripe-webhook.server";
import {
  controlChars,
  emptyAndLong,
  nonStrings,
} from "../test/malicious-inputs";

const SECRET = "whsec_单元测试";

/** 造一份已签名的事件：签名对当前时间生效（默认 tolerance 300 秒）。 */
function signedEvent(
  event: Record<string, unknown>,
  secret: string = SECRET,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): { body: string; signature: string } {
  const body = JSON.stringify(event);
  return {
    body,
    signature: Stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret,
      timestamp: timestampSeconds,
    }),
  };
}

/**
 * 一个 PaymentIntent 事件体（metadata / id / customer / amount /
 * amount_received / currency 可覆盖成缺失形态）。事件体里只出现用例点名的
 * 字段：succeeded 读 amount_received、failed 读 amount（#1400），这里不
 * 让一个字段缺省带出另一个。
 */
function intentEvent(
  type: string,
  overrides: {
    metadata?: unknown;
    id?: unknown;
    customer?: unknown;
    amount?: unknown;
    amountReceived?: unknown;
    currency?: unknown;
    status?: unknown;
  } = {},
): Record<string, unknown> {
  const object: Record<string, unknown> = {
    id: "id" in overrides ? overrides.id : "pi_860",
    metadata:
      "metadata" in overrides ? overrides.metadata : { jobId: "job-860" },
  };
  // 真实 Stripe 事件体里 PaymentIntent 都带 status；缺省不写，让它保持
  //「旧夹具的形状」（#3558：object.status 不参与 intentStatus 的推导）。
  if ("status" in overrides) {
    object.status = overrides.status;
  }
  // undefined 会被 JSON.stringify 丢掉，正好是「customer 缺失」的形态。
  if ("customer" in overrides) {
    object.customer = overrides.customer;
  }
  // 缺省不带金额币种：现有用例靠它锁住「不带金额的事件解析结果不变」
  //（#1126 之前 Stripe 发出的事件、以及这里的手写夹具）。
  if ("amount" in overrides) {
    object.amount = overrides.amount;
  }
  if ("amountReceived" in overrides) {
    object.amount_received = overrides.amountReceived;
  }
  if ("currency" in overrides) {
    object.currency = overrides.currency;
  }
  return {
    id: "evt_860",
    type,
    data: { object },
  };
}

describe("parseStripeEvent：事件类型映射", () => {
  it("payment_intent.succeeded → succeeded，带 metadata.jobId 与 PaymentIntent id", () => {
    const { body, signature } = signedEvent(intentEvent("payment_intent.succeeded"));
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      kind: "succeeded",
      jobId: "job-860",
      paymentIntentId: "pi_860",
    });
  });

  // #1126（#523 决定 1 (c)）：事件带金额与币种，供 Core 在付款记录
  // 没有 intent 时按 metadata.jobId 兜底关联。
  it.each([
    {
      type: "payment_intent.succeeded",
      customer: undefined,
      kind: "succeeded",
    },
    {
      type: "payment_intent.payment_failed",
      customer: "cus_x",
      kind: "failed",
      intentStatus: "requires_payment_method",
    },
    {
      type: "payment_intent.canceled",
      customer: undefined,
      kind: "failed",
      intentStatus: "canceled",
    },
  ])(
    "$type 带 amount、amount_received（最小货币单位）与 currency → $kind，带出 amount 与 currency（#1126）",
    ({ type, customer, kind, intentStatus }) => {
      const { body, signature } = signedEvent(
        intentEvent(type, {
          amount: 10_500,
          amountReceived: 10_500,
          currency: "nzd",
          // undefined 会被 JSON.stringify 丢掉 = 不带 customer
          customer,
        }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind,
        ...(kind === "failed" ? { intentStatus } : {}),
        jobId: "job-860",
        paymentIntentId: "pi_860",
        amount: 10_500,
        currency: "nzd",
        ...(customer === undefined ? {} : { customer }),
      });
    },
  );

  it.each([
    {
      type: "payment_intent.payment_failed",
      intentStatus: "requires_payment_method",
    },
    { type: "payment_intent.canceled", intentStatus: "canceled" },
  ])(
    "$type 带 customer → failed、intentStatus $intentStatus（离线 off_session 扣款，ADR 0010；#3558）",
    ({ type, intentStatus }) => {
      const { body, signature } = signedEvent(
        intentEvent(type, { customer: "cus_x" }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "failed",
        intentStatus,
        jobId: "job-860",
        paymentIntentId: "pi_860",
        customer: "cus_x",
      });
    },
  );

  it.each([
    "charge.succeeded",
    "payment_intent.created",
    "payment_intent.processing",
    "invoice.paid",
    "不是已知事件类型",
  ])("%s → ignored（返回 200 且不碰数据）", (type) => {
    const { body, signature } = signedEvent(intentEvent(type));
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({ kind: "ignored" });
  });
});

// #3558：failed 的 intentStatus 只按事件类型推导，事件体里的
// object.status 不参与——事件体是不可信输入，状态以事件类型为准。
describe("parseStripeEvent：failed 的 intentStatus 只按事件类型推导（#3558）", () => {
  it.each([
    {
      type: "payment_intent.payment_failed",
      intentStatus: "requires_payment_method",
    },
    { type: "payment_intent.canceled", intentStatus: "canceled" },
  ])(
    "$type 的事件体 object.status 写成矛盾的 succeeded → intentStatus 仍是 $intentStatus",
    ({ type, intentStatus }) => {
      const { body, signature } = signedEvent(
        intentEvent(type, { customer: "cus_x", status: "succeeded" }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "failed",
        intentStatus,
        jobId: "job-860",
        paymentIntentId: "pi_860",
        customer: "cus_x",
      });
    },
  );
});

describe("parseStripeEvent：payment_failed 按有无 customer 区分在线 / 离线（#1227）", () => {
  it.each([undefined, null, "", { id: "cus_x" }, 42])(
    "payment_intent.payment_failed 不带 customer 字符串 id（%p，在线付款页）→ ignored：单次被拒不判失败，交给待付款超时对账（#1033）",
    (customer) => {
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.payment_failed", { customer }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "ignored",
      });
    },
  );

  it("payment_intent.payment_failed 带 customer → failed、intentStatus requires_payment_method（离线扣款页面上没人重试，立刻失败）", () => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.payment_failed", { customer: "cus_x" }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      kind: "failed",
      intentStatus: "requires_payment_method",
      jobId: "job-860",
      paymentIntentId: "pi_860",
      customer: "cus_x",
    });
  });

  it.each([undefined, "cus_x"])(
    "payment_intent.canceled customer 是 %p → failed、intentStatus canceled（intent 已取消，等不到成功，不区分在线 / 离线）",
    (customer) => {
      const overrides =
        customer === undefined ? {} : { customer };
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.canceled", overrides),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "failed",
        intentStatus: "canceled",
        jobId: "job-860",
        paymentIntentId: "pi_860",
        ...(customer === undefined ? {} : { customer }),
      });
    },
  );
});

// #1400（#1340 验收后续）：兜底关联（付款记录没有 intent、按
// metadata.jobId 找到本单）时 Core 还要核对事件里的 Stripe Customer 与
// 付款记录上的是不是同一个，所以 succeeded / failed 都把它带出。只在是
// 非空字符串时带：展开后的 Customer 对象本平台不会出现，判型同 #1227。
describe("parseStripeEvent：succeeded / failed 带出 Stripe Customer（#1400）", () => {
  const KIND_BY_TYPE = [
    { type: "payment_intent.succeeded", kind: "succeeded" },
    {
      type: "payment_intent.payment_failed",
      kind: "failed",
      intentStatus: "requires_payment_method",
    },
    { type: "payment_intent.canceled", kind: "failed", intentStatus: "canceled" },
  ];

  it.each(KIND_BY_TYPE)(
    "$type 带 customer → $kind、intentStatus $intentStatus，原样带出 customer",
    ({ type, kind, intentStatus }) => {
      const { body, signature } = signedEvent(
        intentEvent(type, { customer: "cus_x" }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind,
        ...(kind === "failed" ? { intentStatus } : {}),
        jobId: "job-860",
        paymentIntentId: "pi_860",
        customer: "cus_x",
      });
    },
  );

  // 不归一化：Core 与付款记录上的 Customer id 严格相等才算一致，大小写、
  // 首尾空白不同的值带下去只会判不符。
  it.each([
    ["CUS_X", "CUS_X"],
    [" cus_x", " cus_x"],
    ["cus_x ", "cus_x "],
  ])("customer 是 %j → 原样带出、不归一化", (customer) => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", { customer }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      kind: "succeeded",
      jobId: "job-860",
      paymentIntentId: "pi_860",
      customer,
    });
  });

  // 每一种「不是非空字符串」的取值。只列没有 customer 也照常推进的两种
  // 事件：payment_failed 不带 customer 是在线付款的单次被拒，整件事
  // 按 ignored 处理（上面 #1227 的 describe）。
  const NOT_CUSTOMER_ID = [
    { type: "payment_intent.succeeded", kind: "succeeded" },
    { type: "payment_intent.canceled", kind: "failed", intentStatus: "canceled" },
  ].flatMap((row) =>
    [
      { label: "缺失", value: undefined },
      { label: "空串", value: "" },
      // 展开后的 Customer 对象：id 对得上也不带出去，省略
      { label: "展开的 Customer 对象", value: { id: "cus_x" } },
      ...nonStrings,
    ].map((case_) => ({ ...case_, ...row })),
  );

  it.each(NOT_CUSTOMER_ID)(
    "$type 的 customer 是「$label」（不是非空字符串）→ 省略 customer，事件照常是 $kind",
    ({ type, kind, intentStatus, value }) => {
      const { body, signature } = signedEvent(
        intentEvent(type, { customer: value }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind,
        ...(intentStatus === undefined ? {} : { intentStatus }),
        jobId: "job-860",
        paymentIntentId: "pi_860",
      });
    },
  );
});

describe("parseStripeEvent：topUpId 的带出（#1986）", () => {
  // metadata 带 topUpId 的意图是 Top-up 的补付（ADR 0018），路由按它
  // 分派到 Top-up 的推进（#1987）。三种事件都要带：Top-up 到账是
  // succeeded，作废未付是 canceled / payment_failed（离线扣款才会有
  // payment_failed；在线的 Top-up 被拒不判失败）。
  it.each([
    { type: "payment_intent.succeeded", kind: "succeeded" },
    { type: "payment_intent.canceled", kind: "failed", intentStatus: "canceled" },
  ])(
    "$type 的 metadata 带 topUpId → $kind，带出 topUpId",
    ({ type, kind, intentStatus }) => {
      const { body, signature } = signedEvent(
        intentEvent(type, {
          metadata: { jobId: "job-860", topUpId: "topup-1986" },
        }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind,
        ...(intentStatus === undefined ? {} : { intentStatus }),
        jobId: "job-860",
        paymentIntentId: "pi_860",
        topUpId: "topup-1986",
      });
    },
  );

  it("payment_intent.payment_failed 带 customer 与 topUpId → failed，两者都带出", () => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.payment_failed", {
        customer: "cus_x",
        metadata: { jobId: "job-860", topUpId: "topup-1986" },
      }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      kind: "failed",
      intentStatus: "requires_payment_method",
      jobId: "job-860",
      paymentIntentId: "pi_860",
      customer: "cus_x",
      topUpId: "topup-1986",
    });
  });

  // 首次付款的意图 metadata 没有 topUpId：解析结果不出现这个键
  it("metadata 只有 jobId → 不带 topUpId", () => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded"),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      kind: "succeeded",
      jobId: "job-860",
      paymentIntentId: "pi_860",
    });
  });

  // 每一种「不是非空字符串」的取值：只省略 topUpId，事件不判 ignored
  //（jobId 还在，推进照常）。
  it.each([
    { label: "空串", value: "" },
    ...nonStrings,
  ])(
    "metadata.topUpId 是「$label」（不是非空字符串）→ 省略 topUpId，事件照常解析",
    ({ value }) => {
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", {
          metadata: { jobId: "job-860", topUpId: value },
        }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "succeeded",
        jobId: "job-860",
        paymentIntentId: "pi_860",
      });
    },
  );
});

describe("parseStripeEvent：metadata.jobId 与 PaymentIntent id 的判型", () => {
  it("没有 metadata 键、metadata 是 null、jobId 是空串 → ignored", () => {
    for (const metadata of [undefined, null, { jobId: "" }, {}]) {
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", { metadata }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "ignored",
      });
    }
  });

  it.each(nonStrings)("jobId 是非字符串（%s）→ ignored", ({ value }) => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", { metadata: { jobId: value } }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({ kind: "ignored" });
  });

  it.each([undefined, null, ""])("PaymentIntent id 是 %p → ignored", (id) => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", { id }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({ kind: "ignored" });
  });
});

// 不是「非负整数」的金额取值（最小货币单位）。
const NOT_NON_NEGATIVE_INTEGER = [
  { label: "缺失", value: undefined },
  { label: "null", value: null },
  { label: "负数", value: -1 },
  { label: "小数", value: 10_500.5 },
  { label: "数字字符串", value: "10500" },
  { label: "布尔", value: true },
  { label: "对象", value: { amount: 10_500 } },
  { label: "只有一个合法值的数组", value: [10_500] },
  { label: "超出安全整数范围（2^53）", value: Number.MAX_SAFE_INTEGER + 2 },
];

// failed 事件的解析基线（不含金额币种）：intentStatus 按事件类型推导
//（#3558），两种失败事件各一份。
const FAILED_BY_TYPE = {
  "payment_intent.payment_failed": {
    kind: "failed",
    intentStatus: "requires_payment_method",
    jobId: "job-860",
    paymentIntentId: "pi_860",
    customer: "cus_x",
  },
  "payment_intent.canceled": {
    kind: "failed",
    intentStatus: "canceled",
    jobId: "job-860",
    paymentIntentId: "pi_860",
    customer: "cus_x",
  },
} as const;

describe("parseStripeEvent：金额与币种的判型（#1126）", () => {
  // 不带金额的事件（#1126 之前 Stripe 发出的、以及旧夹具）形状不变：
  // 解析结果里不出现 amount / currency 键。
  const WITHOUT_AMOUNT = {
    kind: "succeeded",
    jobId: "job-860",
    paymentIntentId: "pi_860",
  };

  // 金额不是推进的依据（推进只看付款记录的 price / fee），缺失或类型
  // 不对时只省略字段、不判 ignored：否则带 intent 的正常付款事件也会
  // 被丢掉，Stripe 返回 200 后不再重投。succeeded 读 amount_received，
  // 见下面 #1400 的 describe；failed（payment_failed / canceled）仍读
  // amount——失败事件的 amount_received 通常是 0。
  const FAILED_TYPES = [
    "payment_intent.payment_failed",
    "payment_intent.canceled",
  ] as const;

  it.each(FAILED_TYPES.flatMap((type) =>
    NOT_NON_NEGATIVE_INTEGER.map((case_) => ({ ...case_, type })),
  ))(
    "$type 的 amount 是「$label」（不是非负整数）→ 省略 amount，事件照常是 failed",
    ({ type, value }) => {
      const { body, signature } = signedEvent(
        intentEvent(type, { customer: "cus_x", amount: value }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual(
        FAILED_BY_TYPE[type],
      );
    },
  );

  it.each([
    { label: "0", value: 0 },
    { label: "恰好等于价格加 Service Fee", value: 10_500 },
  ])("failed 的 amount 是非负整数（$label）→ 原样带出", ({ value }) => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.payment_failed", {
        customer: "cus_x",
        amount: value,
      }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      ...FAILED_BY_TYPE["payment_intent.payment_failed"],
      amount: value,
    });
  });

  it.each([
    { label: "缺失", value: undefined },
    { label: "空串", value: "" },
    ...nonStrings,
  ])(
    "currency 是「$label」（不是非空字符串）→ 省略 currency，事件照常是 succeeded",
    ({ value }) => {
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", { currency: value }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual(WITHOUT_AMOUNT);
    },
  );

  it.each([
    ["nzd", "nzd"],
    ["NZD", "NZD"],
    [" nzd", " nzd"],
  ])("currency 是字符串 %j → 原样带出、不归一化（Core 只认小写 nzd）", (currency) => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", { currency }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      ...WITHOUT_AMOUNT,
      currency,
    });
  });

  it("只带 amount_received、不带 currency（或反过来）：只带出有的那个", () => {
    const onlyAmount = signedEvent(
      intentEvent("payment_intent.succeeded", { amountReceived: 10_500 }),
    );
    expect(parseStripeEvent(onlyAmount.body, onlyAmount.signature, SECRET)).toEqual({
      ...WITHOUT_AMOUNT,
      amount: 10_500,
    });
    const onlyCurrency = signedEvent(
      intentEvent("payment_intent.succeeded", { currency: "nzd" }),
    );
    expect(
      parseStripeEvent(onlyCurrency.body, onlyCurrency.signature, SECRET),
    ).toEqual({ ...WITHOUT_AMOUNT, currency: "nzd" });
  });
});

// #1400（#1340 验收后续）：succeeded 的实收金额读 amount_received，不读
// amount——自动扣款时两者相等，以后改手动 capture 时 amount 是授权额、
// amount_received 才是实收。缺失或类型不对只省略字段，不回落到 amount
//（回落会把授权额当实收拿去核对）。
describe("parseStripeEvent：succeeded 的金额取 amount_received（#1400）", () => {
  const SUCCEEDED = {
    kind: "succeeded",
    jobId: "job-860",
    paymentIntentId: "pi_860",
  };

  it.each([
    { label: "amount_received 比 amount 少", amount: 99_999, amountReceived: 10_500 },
    { label: "amount_received 比 amount 多", amount: 10_500, amountReceived: 99_999 },
  ])(
    "amount 是 $amount、amount_received 是 $amountReceived（$label）→ 带出的是 amount_received",
    ({ amount, amountReceived }) => {
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", { amount, amountReceived }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        ...SUCCEEDED,
        amount: amountReceived,
      });
    },
  );

  it.each(NOT_NON_NEGATIVE_INTEGER)(
    "amount_received 是「$label」（不是非负整数）、amount 是 10_500 → 省略 amount（不回落到 amount），事件照常是 succeeded",
    ({ value }) => {
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", { amount: 10_500, amountReceived: value }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual(SUCCEEDED);
    },
  );

  it.each([
    { label: "0", value: 0 },
    { label: "恰好等于价格加 Service Fee", value: 10_500 },
  ])("amount_received 是非负整数（$label）、amount 是别的数 → 原样带出", ({ value }) => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", { amount: 1, amountReceived: value }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      ...SUCCEEDED,
      amount: value,
    });
  });
});

/**
 * 一个退款事件体（#2130）：Stripe Refund 对象的最小结构。overrides 里
 * 点名的字段原样写进去（undefined 被 JSON.stringify 丢掉，即缺失形态）。
 */
const REFUND_CREATED_AT = 1_780_000_000;

function refundEvent(
  type: string,
  overrides: {
    id?: unknown;
    paymentIntent?: unknown;
    amount?: unknown;
    status?: unknown;
    metadata?: unknown;
    created?: unknown;
  } = {},
): Record<string, unknown> {
  return {
    id: "evt_2130",
    type,
    created: "created" in overrides ? overrides.created : REFUND_CREATED_AT,
    data: {
      object: {
        object: "refund",
        id: "id" in overrides ? overrides.id : "re_2130",
        payment_intent:
          "paymentIntent" in overrides ? overrides.paymentIntent : "pi_2130",
        amount: "amount" in overrides ? overrides.amount : 1_500,
        status: "status" in overrides ? overrides.status : "succeeded",
        metadata: "metadata" in overrides ? overrides.metadata : {},
      },
    },
  };
}

function parseRefund(event: Record<string, unknown>) {
  const { body, signature } = signedEvent(event);
  return parseStripeEvent(body, signature, SECRET);
}

describe("parseStripeEvent：退款事件（#2130）", () => {
  it("refund.created 不带 metadata.ledgerEntryId → refund，不带 ledgerEntryId，at 取 event.created", () => {
    expect(parseRefund(refundEvent("refund.created"))).toEqual({
      kind: "refund",
      refundId: "re_2130",
      paymentIntentId: "pi_2130",
      amount: 1_500,
      status: "succeeded",
      at: new Date(REFUND_CREATED_AT * 1000),
    });
  });

  it("metadata.ledgerEntryId 是非空字符串 → 带出 ledgerEntryId", () => {
    expect(
      parseRefund(
        refundEvent("refund.updated", {
          status: "pending",
          metadata: { ledgerEntryId: "le-1" },
        }),
      ),
    ).toEqual({
      kind: "refund",
      refundId: "re_2130",
      paymentIntentId: "pi_2130",
      amount: 1_500,
      status: "pending",
      ledgerEntryId: "le-1",
      at: new Date(REFUND_CREATED_AT * 1000),
    });
  });

  it.each(nonStrings.filter((c) => c.value !== undefined))(
    "metadata.ledgerEntryId 不是字符串（$label）→ 不带 ledgerEntryId（按平台外记）",
    ({ value }) => {
      const parsed = parseRefund(
        refundEvent("refund.created", { metadata: { ledgerEntryId: value } }),
      );
      expect(parsed).toMatchObject({ kind: "refund", refundId: "re_2130" });
      expect(parsed).not.toHaveProperty("ledgerEntryId");
    },
  );

  it.each(["failed", "canceled", "requires_action"] as const)(
    "refund.failed / refund.updated 的 status 原样带出：%s",
    (status) => {
      expect(
        parseRefund(refundEvent("refund.failed", { status })),
      ).toMatchObject({ kind: "refund", status });
    },
  );

  it("charge.refunded 等别的退款相关事件 → ignored", () => {
    expect(parseRefund(refundEvent("charge.refunded"))).toEqual({
      kind: "ignored",
    });
  });

  it("退款事件不要求 metadata.jobId（退款对象上没有）", () => {
    expect(parseRefund(refundEvent("refund.created"))).toMatchObject({
      kind: "refund",
    });
  });
});

describe("parseStripeEvent：退款事件体逐字段判型（#2130）", () => {
  const ignored = { kind: "ignored" };

  describe("退款 id", () => {
    it.each(nonStrings)("非字符串（$label）→ ignored", ({ value }) => {
      expect(parseRefund(refundEvent("refund.created", { id: value }))).toEqual(
        ignored,
      );
    });
    it.each(emptyAndLong)("$label → ignored（裸值与 re_ 前缀后）", ({ value }) => {
      expect(parseRefund(refundEvent("refund.created", { id: value }))).toEqual(
        ignored,
      );
      expect(
        parseRefund(refundEvent("refund.created", { id: `re_${value}` })),
      ).toEqual(ignored);
    });
    it.each(controlChars)("$label → ignored（夹在 re_ 之后也挡）", ({ value }) => {
      expect(
        parseRefund(refundEvent("refund.created", { id: `re_${value}` })),
      ).toEqual(ignored);
      expect(
        parseRefund(refundEvent("refund.created", { id: `re_a${value}b` })),
      ).toEqual(ignored);
    });
    it("不以 re_ 开头（pyr_、ch_）→ ignored", () => {
      for (const id of ["pyr_123", "ch_123", "RE_123"]) {
        expect(parseRefund(refundEvent("refund.created", { id }))).toEqual(
          ignored,
        );
      }
    });
  });

  describe("payment_intent", () => {
    it.each(nonStrings)("非字符串（$label）→ ignored", ({ value }) => {
      expect(
        parseRefund(refundEvent("refund.created", { paymentIntent: value })),
      ).toEqual(ignored);
    });
    it("展开成对象（{ id: 'pi_…' }）也只认字符串 → ignored", () => {
      expect(
        parseRefund(
          refundEvent("refund.created", { paymentIntent: { id: "pi_2130" } }),
        ),
      ).toEqual(ignored);
    });
    it.each(emptyAndLong)("$label → ignored（裸值与 pi_ 前缀后）", ({ value }) => {
      expect(
        parseRefund(refundEvent("refund.created", { paymentIntent: value })),
      ).toEqual(ignored);
      expect(
        parseRefund(
          refundEvent("refund.created", { paymentIntent: `pi_${value}` }),
        ),
      ).toEqual(ignored);
    });
    it.each(controlChars)("$label → ignored（夹在 pi_ 之后也挡）", ({ value }) => {
      expect(
        parseRefund(
          refundEvent("refund.created", { paymentIntent: `pi_a${value}b` }),
        ),
      ).toEqual(ignored);
    });
  });

  describe("amount", () => {
    it.each([
      { label: "0", value: 0 },
      { label: "负数", value: -1 },
      { label: "小数", value: 1.5 },
      { label: "超出安全整数", value: 2 ** 53 },
      { label: "数字字符串", value: "1500" },
      // nonStrings 里的数字 42 本身是合法的正整数，不算恶意输入
      ...nonStrings.filter((c) => typeof c.value !== "number"),
    ])("$label → ignored", ({ value }) => {
      expect(
        parseRefund(refundEvent("refund.created", { amount: value })),
      ).toEqual(ignored);
    });
  });

  describe("status", () => {
    it.each(nonStrings)("非字符串（$label）→ ignored", ({ value }) => {
      expect(
        parseRefund(refundEvent("refund.created", { status: value })),
      ).toEqual(ignored);
    });
    it.each([...emptyAndLong, ...controlChars])("$label → ignored", ({ value }) => {
      expect(
        parseRefund(refundEvent("refund.created", { status: value })),
      ).toEqual(ignored);
    });
    it("不在 GatewayRefundStatus 里（大小写不同、带空格、未知值）→ ignored", () => {
      for (const status of ["Succeeded", " failed", "failed ", "refunded"]) {
        expect(
          parseRefund(refundEvent("refund.created", { status })),
        ).toEqual(ignored);
      }
    });
  });

  describe("event.created", () => {
    it.each([
      { label: "0", value: 0 },
      { label: "负数", value: -1 },
      { label: "小数", value: 1.5 },
      { label: "数字字符串", value: "1780000000" },
      // nonStrings 里的数字 42 本身是合法的正整数，不算恶意输入
      ...nonStrings.filter((c) => typeof c.value !== "number"),
    ])("$label → ignored", ({ value }) => {
      expect(
        parseRefund(refundEvent("refund.created", { created: value })),
      ).toEqual(ignored);
    });
  });

  it("data.object 不是对象 → ignored", () => {
    const event = refundEvent("refund.created");
    event.data = { object: "re_2130" };
    expect(parseRefund(event)).toEqual(ignored);
  });
});

/** 捕获 run 抛出的错误（不抛就返回 undefined），供 isStripeSignatureError 断言。 */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("parseStripeEvent：验签失败", () => {
  it("用别的 secret 造的签名 → 抛 StripeSignatureVerificationError", () => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded"),
      "whsec_别人的密钥",
    );
    expect(() => parseStripeEvent(body, signature, SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
  });

  it("缺 stripe-signature 头（null）→ 抛验签错，isStripeSignatureError 认得它", () => {
    const { body } = signedEvent(intentEvent("payment_intent.succeeded"));
    expect(() => parseStripeEvent(body, null, SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
    expect(
      isStripeSignatureError(thrownBy(() => parseStripeEvent(body, null, SECRET))),
    ).toBe(true);
  });

  it("头格式不是 t=…,v1=… → 抛验签错", () => {
    const { body } = signedEvent(intentEvent("payment_intent.succeeded"));
    expect(() => parseStripeEvent(body, "garbage", SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
  });

  it("时间戳过期（now 往前推 301 秒以上，默认 tolerance 300 秒）→ 抛验签错", () => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded"),
      SECRET,
      Math.floor(Date.now() / 1000) - 301,
    );
    expect(() => parseStripeEvent(body, signature, SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
  });

  it("空请求体 → 抛验签错", () => {
    const { signature } = signedEvent(intentEvent("payment_intent.succeeded"));
    expect(() => parseStripeEvent("", signature, SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
  });

  it("isStripeSignatureError：普通 Error 不是验签错", () => {
    expect(isStripeSignatureError(new Error("别的错误"))).toBe(false);
  });
});

/** 给任意原始字符串造签名（不经过 JSON.stringify）：坏体用例用。 */
function signedRaw(
  rawBody: string,
  secret: string = SECRET,
): { body: string; signature: string } {
  return {
    body: rawBody,
    signature: Stripe.webhooks.generateTestHeaderString({
      payload: rawBody,
      secret,
      timestamp: Math.floor(Date.now() / 1000),
    }),
  };
}

// 签名合法但结构错误（#3304 RFD-002）：constructEvent 验签通过后不校验
// 结构——体不是 JSON 的 SyntaxError、事件壳没有 data（SDK 只做壳提取，
// data === undefined 照样构造成功）、data 不是对象（下面的 .object 会
// TypeError 冒成 500）都要包成 StripeWebhookMalformedError，让路由回
// 400 让 Stripe 停止重投，而不是 500。验签错必须原样抛、不被误包——
// 那半边在上面「验签失败」的 describe。
describe("parseStripeEvent：签名合法但结构错误（#3304 RFD-002）", () => {
  it("体不是 JSON → 抛 StripeWebhookMalformedError（cause 保留 SyntaxError），不是验签错", () => {
    const { body, signature } = signedRaw("not-json{{");

    const thrown = thrownBy(() => parseStripeEvent(body, signature, SECRET));

    expect(isStripeWebhookMalformed(thrown)).toBe(true);
    expect((thrown as Error).name).toBe("StripeWebhookMalformedError");
    expect((thrown as Error).cause).toBeInstanceOf(SyntaxError);
    expect(isStripeSignatureError(thrown)).toBe(false);
  });

  it("合法 JSON 但事件壳没有 data → 抛 StripeWebhookMalformedError", () => {
    const { body, signature } = signedRaw(
      JSON.stringify({
        id: "evt_860",
        type: "payment_intent.succeeded",
        object: "event",
      }),
    );

    const thrown = thrownBy(() => parseStripeEvent(body, signature, SECRET));

    expect(isStripeWebhookMalformed(thrown)).toBe(true);
    expect((thrown as Error).name).toBe("StripeWebhookMalformedError");
    expect(isStripeSignatureError(thrown)).toBe(false);
  });

  it("data 不是对象（字符串）→ 抛 StripeWebhookMalformedError", () => {
    const { body, signature } = signedRaw(
      JSON.stringify({
        id: "evt_860",
        type: "payment_intent.succeeded",
        object: "event",
        data: "nope",
      }),
    );

    const thrown = thrownBy(() => parseStripeEvent(body, signature, SECRET));

    expect(isStripeWebhookMalformed(thrown)).toBe(true);
    expect((thrown as Error).name).toBe("StripeWebhookMalformedError");
    expect(isStripeSignatureError(thrown)).toBe(false);
  });

  it.each([
    { label: "体为 JSON null", raw: "null" },
    { label: "体为数组", raw: "[]" },
    { label: "体为数字", raw: "42" },
    { label: "体为字符串", raw: '"evt_x"' },
  ])(
    "$label → 抛 StripeWebhookMalformedError，不是验签错",
    ({ raw }) => {
      const { body, signature } = signedRaw(raw);

      const thrown = thrownBy(() => parseStripeEvent(body, signature, SECRET));

      expect(isStripeWebhookMalformed(thrown)).toBe(true);
      expect((thrown as Error).name).toBe("StripeWebhookMalformedError");
      expect(isStripeSignatureError(thrown)).toBe(false);
    },
  );
});
