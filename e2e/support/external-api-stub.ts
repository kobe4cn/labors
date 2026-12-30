// 读进程内外部服务桩（scripts/external-api-stub.ts，#1358，#1302 的 E2）
// 的请求记录。桩由 e2e/run.ts 起在 runner 进程里，测试进程是另一个进程：
// 桩地址经 EXTERNAL_API_STUB_URL 传进来，这里读它的控制路由——
// GET /__stub/requests（只有 pathname）和 GET /__stub/request-bodies（方法、
// pathname、原始请求体，#1573 的退款断言用）。记录按到达顺序，没有查询串
// （里面有 API key）和请求头；pathname 可以进测试输出，请求体只按字段
// 取用，不整条打进断言。
// 整场 e2e 串行、共用一个桩，记录跨用例累积：只断言某个用例前后的增量，
// 或者像 stubRefundRequests 那样先按本单的 PaymentIntent 过滤。

import type { ExternalApiRequestRecord } from "../../scripts/external-api-stub";

const stubUrl = process.env.EXTERNAL_API_STUB_URL;
if (!stubUrl) {
  throw new Error(
    "e2e 缺少 EXTERNAL_API_STUB_URL：应由 npm run e2e（e2e/run.ts）注入",
  );
}

/** 读桩的控制路由（GET），解析 JSON；不是 200 直接抛错。 */
async function readControlRoute(path: string): Promise<unknown> {
  const response = await fetch(`${stubUrl}${path}`);
  if (response.status !== 200) {
    throw new Error(`外部服务桩的请求记录读取失败：HTTP ${response.status}`);
  }
  return response.json();
}

/** 桩到目前为止收到的上游请求的 pathname。 */
export async function stubRequests(): Promise<string[]> {
  const payload = await readControlRoute("/__stub/requests");
  if (
    !Array.isArray(payload) ||
    !payload.every((item): item is string => typeof item === "string")
  ) {
    throw new Error("外部服务桩的请求记录不是字符串数组");
  }
  return payload;
}

function isRequestRecord(item: unknown): item is ExternalApiRequestRecord {
  if (typeof item !== "object" || item === null) {
    return false;
  }
  return (
    "method" in item &&
    "pathname" in item &&
    "body" in item &&
    typeof item.method === "string" &&
    typeof item.pathname === "string" &&
    typeof item.body === "string"
  );
}

/** 桩收到的 Stripe 退款请求（POST /v1/refunds）里测试要断言的字段。 */
export interface StubRefundRequest {
  /** 退到哪个 PaymentIntent 上（请求体的 payment_intent）。 */
  paymentIntent: string;
  /** 退款金额，单位分。 */
  amount: number;
  /**
   * 退款分录 id（请求体的 metadata[ledgerEntryId]，#1474）；请求没带
   * metadata 时是 null。
   */
  ledgerEntryId: string | null;
}

/**
 * 桩到目前为止收到的 Stripe 建意图请求（POST /v1/payment_intents）的
 * 金额（请求体的 amount，单位分），按到达顺序。记录跨用例累积：调用方
 * 先取一次基线，发布后按增量断言（整场 e2e 串行，增量就是本单的）。
 */
export async function stubPaymentIntentAmounts(): Promise<number[]> {
  const payload = await readControlRoute("/__stub/request-bodies");
  if (!Array.isArray(payload) || !payload.every(isRequestRecord)) {
    throw new Error(
      "外部服务桩的请求记录不是 { method, pathname, body } 数组",
    );
  }
  return payload
    .filter(
      (item) =>
        item.method === "POST" && item.pathname === "/v1/payment_intents",
    )
    .map((item) => {
      const form = new URLSearchParams(item.body);
      return Number(form.get("amount"));
    });
}

/**
 * 桩到目前为止收到的 Stripe 退款请求（POST /v1/refunds），按到达顺序。
 * 推进规则扫的是整个 e2e 库，别的用例取消、过期过的单的退款也在里面：
 * 调用方先按本单的 PaymentIntent 过滤，再断言数量和字段。
 */
export async function stubRefundRequests(): Promise<StubRefundRequest[]> {
  const payload = await readControlRoute("/__stub/request-bodies");
  if (!Array.isArray(payload) || !payload.every(isRequestRecord)) {
    throw new Error(
      "外部服务桩的请求记录不是 { method, pathname, body } 数组",
    );
  }
  return payload
    .filter((item) => item.method === "POST" && item.pathname === "/v1/refunds")
    .map((item) => {
      // Stripe SDK 把请求编码成 form：metadata 是带方括号的键名
      // （metadata[ledgerEntryId]=…），URLSearchParams 原样取得到。
      const form = new URLSearchParams(item.body);
      return {
        paymentIntent: form.get("payment_intent") ?? "",
        amount: Number(form.get("amount")),
        ledgerEntryId: form.get("metadata[ledgerEntryId]"),
      };
    });
}

/**
 * 往桩里登记一笔 Stripe 退款（控制路由 POST /__stub/stripe-refunds，
 * #2197）：服务进程的 getRefund（运营端「登记网关外退款」按退款号核对）
 * 查这个退款号时会得到这笔退款。登记请求本身不计入桩的请求记录。
 */
export async function registerStubRefund(refund: {
  /** Stripe 退款号（re_ 开头），要本场唯一（全平台一个退款号只能登记一次）。 */
  id: string;
  /** 退款所在的 PaymentIntent：原路径分录要等于这张 Job 首次付款的；
   * 拆分路径分录（#2309）可以是首次付款或分录前已生效的 Top-up 的。 */
  paymentIntent: string;
  /** 退款金额（分）：原路径要等于分录金额；拆分路径要等于
   * min(该 PaymentIntent 当时可退额, 分录剩余金额)。 */
  amount: number;
  status: string;
}): Promise<void> {
  const response = await fetch(`${stubUrl}/__stub/stripe-refunds`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: refund.id,
      payment_intent: refund.paymentIntent,
      amount: refund.amount,
      status: refund.status,
    }),
  });
  if (response.status !== 200) {
    throw new Error(`外部服务桩登记退款失败：HTTP ${response.status}`);
  }
}

/**
 * 往桩里登记一个「退款回 pending」的 PaymentIntent（控制路由 POST
 * /__stub/stripe-refund-pending-intents，#2977）：之后这张单派发退款时，
 * 桩对它的 POST /v1/refunds 回 status pending（其余 PaymentIntent 照旧
 * succeeded）。登记请求本身不计入桩的请求记录。要在取消、推进退款派发
 * 之前调——派发发出去就回 succeeded 了。
 */
export async function registerStubPendingRefundIntent(
  paymentIntentId: string,
): Promise<void> {
  const response = await fetch(
    `${stubUrl}/__stub/stripe-refund-pending-intents`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paymentIntentId }),
    },
  );
  if (response.status !== 200) {
    throw new Error(
      `外部服务桩登记 pending 退款 PaymentIntent 失败：HTTP ${response.status}`,
    );
  }
}

/**
 * 往桩里登记一个「创建 PaymentIntent 持续限流」的金额，单位分（控制路由
 * POST /__stub/stripe-rate-limited-amounts，#3510）：之后 POST
 * /v1/payment_intents 请求体的 amount 命中它时，桩一律回 429
 * rate_limit_error（#3414 重试装饰器的 3 次尝试全拦），别的金额照旧建
 * 意图。登记请求本身不计入桩的请求记录，重复登记无副作用。要在点
 * Post at this price（publish）之前调——发布发出的就是创建请求。
 */
export async function registerStubRateLimitedAmount(
  amountCents: number,
): Promise<void> {
  const response = await fetch(
    `${stubUrl}/__stub/stripe-rate-limited-amounts`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: amountCents }),
    },
  );
  if (response.status !== 200) {
    throw new Error(`外部服务桩登记限流金额失败：HTTP ${response.status}`);
  }
}

/** 清空桩里登记的限流金额（DELETE /__stub/stripe-rate-limited-amounts，#3510）：之后建意图恢复正常。 */
export async function clearStubRateLimitedAmounts(): Promise<void> {
  const response = await fetch(
    `${stubUrl}/__stub/stripe-rate-limited-amounts`,
    { method: "DELETE" },
  );
  if (response.status !== 200) {
    throw new Error(`外部服务桩清空限流金额失败：HTTP ${response.status}`);
  }
}
