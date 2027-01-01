// 进程内外部服务桩（#1358，#1302 的 E2）的测试：真连接 127.0.0.1 的桩，
// 走 fetch 断言它的 HTTP 契约；另有一组让真实的接线（getServerAddressLookup）
// 和真实的 AddressFinder 适配器打到桩上，证明 e2e / smoke:prod 配上
// addressFinderEnv(stub) 之后「补全照常组装、上游一律失败」——这正是 e2e
// 里「候选为 0、手填地址照常往下走」的前提。补全不再按是否配置开关
//（#1360：缺 key 启动就报错），这组变量是让进程起得来的前提。
// googleTranslateEnv(stub) 配上后翻译开启、请求打到桩并失败（只显示原文）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeServerAddressLookup,
  getServerAddressLookup,
} from "../app/address/address-lookup.server";
import { parseApiBaseUrl } from "../app/config/api-base-url";
import { TranslateError } from "../app/translate/google-translator";
import {
  closeServerTranslator,
  getServerTranslator,
} from "../app/translate/translator.server";
import {
  addressFinderEnv,
  type ExternalApiRouteHandler,
  googleTranslateEnv,
  routeStripePaymentIntents,
  startExternalApiStub,
  type ExternalApiStub,
  routeStripeRefunds,
} from "./external-api-stub";

let stub: ExternalApiStub;

beforeEach(async () => {
  stub = await startExternalApiStub();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  closeServerAddressLookup();
  closeServerTranslator();
  await stub.close();
});

/** 控制路由 GET /__stub/request-bodies 的 JSON（没校验形状，断言里逐项比）。 */
function readRequestBodies(): Promise<unknown> {
  return request("GET", "/__stub/request-bodies").then((response) =>
    response.json(),
  );
}

/** POST / PUT / PATCH 以外不带请求体（fetch 不允许 GET 带体）。 */
function request(
  method: "GET" | "POST" | "PUT" | "DELETE",
  pathAndQuery: string,
  body?: string,
): Promise<Response> {
  return fetch(stub.baseUrl + pathAndQuery, {
    method,
    body: method === "GET" || method === "DELETE" ? undefined : body,
  });
}

describe("外部服务桩：没注册路由的请求（上游不可用）", () => {
  it.each([
    ["GET", "/api/nz/address/autocomplete"],
    ["POST", "/language/translate/v2"],
    ["PUT", "/anything/nested"],
  ] as const)("%s 任何路径都回 503，响应体是固定文案", async (method, path) => {
    const response = await request(method, path, "request body");
    expect(response.status).toBe(503);
    expect(await response.text()).toBe(
      "外部服务桩：这个路径没有注册路由，按上游不可用回 503",
    );
  });

  it("响应体不回显查询串：查询参数里有 key 也不带出来", async () => {
    const response = await request(
      "GET",
      "/api/nz/address/autocomplete?key=fake-key&q=1+Queen+St",
    );
    const body = await response.text();
    expect(body).not.toContain("fake-key");
    expect(body).not.toContain("1+Queen");
  });
});

describe("外部服务桩：记录收到的请求", () => {
  it("只记 pathname，不记查询串", async () => {
    await request(
      "GET",
      "/api/nz/address/autocomplete?secret=not-recorded&q=1+Queen",
    );
    await request("GET", "/api/nz/address/metadata?pxid=1");
    expect(stub.requests).toEqual([
      "/api/nz/address/autocomplete",
      "/api/nz/address/metadata",
    ]);
    expect(JSON.stringify(stub.requests)).not.toContain("not-recorded");
  });

  it("控制路由 GET /__stub/requests 返回记录的 JSON 数组", async () => {
    await request("GET", "/api/nz/address/autocomplete?q=1");
    const response = await request("GET", "/__stub/requests");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(await response.json()).toEqual(["/api/nz/address/autocomplete"]);
  });

  it("控制路径下的请求不记录：读多少次记录都不变", async () => {
    await request("GET", "/api/nz/address/autocomplete?q=1");
    await request("GET", "/__stub/requests");
    await request("GET", "/__stub/request-bodies");
    await request("GET", "/__stub/requests");
    await request("GET", "/__stub/request-bodies");
    expect(stub.requests).toEqual(["/api/nz/address/autocomplete"]);
    expect(await readRequestBodies()).toEqual([
      { method: "GET", pathname: "/api/nz/address/autocomplete", body: "" },
    ]);
  });

  it("控制路由 GET /__stub/request-bodies：每条请求的方法、pathname 和原始请求体（utf8；GET 是空串）", async () => {
    const refundForm =
      "payment_intent=pi_fake_1&amount=12000&metadata[ledgerEntryId]=le-1";
    await request("POST", "/v1/refunds", refundForm);
    await request("POST", "/language/translate/v2", "q=héllo+Saint+Lô");
    await request("GET", "/api/nz/address/metadata?pxid=1");
    const response = await request("GET", "/__stub/request-bodies");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(await response.json()).toEqual([
      { method: "POST", pathname: "/v1/refunds", body: refundForm },
      { method: "POST", pathname: "/language/translate/v2", body: "q=héllo+Saint+Lô" },
      { method: "GET", pathname: "/api/nz/address/metadata", body: "" },
    ]);
  });

  it("控制路径下只认两个控制路由的 GET：其余回 404，同样不记录、不回 503", async () => {
    const postRequests = await request("POST", "/__stub/requests", "{}");
    expect(postRequests.status).toBe(404);
    const postBodies = await request("POST", "/__stub/request-bodies", "{}");
    expect(postBodies.status).toBe(404);
    const unknownResponse = await request("GET", "/__stub/reset");
    expect(unknownResponse.status).toBe(404);
    expect(stub.requests).toEqual([]);
    expect(await readRequestBodies()).toEqual([]);
  });
});

describe("外部服务桩：route 注册的路由", () => {
  it("注册后请求交给它处理：状态码、Content-Type、响应体原样返回", async () => {
    stub.route("/api/nz/address/autocomplete", ({ url }) => ({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ echoed: url.searchParams.get("q") }),
    }));
    const response = await request(
      "GET",
      "/api/nz/address/autocomplete?q=1+Queen+St",
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ echoed: "1 Queen St" });
  });

  it("处理函数拿得到方法、查询参数和请求体的字节", async () => {
    const body = new TextEncoder().encode("héllo\u0000");
    const handler = vi.fn<ExternalApiRouteHandler>(() => ({ body: "ok" }));
    stub.route("/language/translate/v2", handler);
    await fetch(stub.baseUrl + "/language/translate/v2?alt=json", {
      method: "POST",
      body,
    });
    expect(handler).toHaveBeenCalledTimes(1);
    const received = handler.mock.calls[0]?.[0];
    expect(received?.method).toBe("POST");
    expect(received?.url.searchParams.get("alt")).toBe("json");
    expect(Buffer.from(received?.body ?? []).equals(Buffer.from(body))).toBe(
      true,
    );
  });

  it("不写 status 时回 200", async () => {
    stub.route("/ok", () => ({ body: "fine" }));
    const response = await request("GET", "/ok");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("fine");
  });

  it("只对注册的那个 pathname 生效：别的路径照旧 503", async () => {
    stub.route("/api/nz/address/autocomplete", () => ({ body: "{}" }));
    expect((await request("GET", "/api/nz/address/autocomplete?q=1")).status).toBe(200);
    expect(
      (await request("GET", "/api/nz/address/autocomplete/extra")).status,
    ).toBe(503);
    expect((await request("GET", "/api/nz/address/metadata?pxid=1")).status).toBe(503);
  });

  it("注册路由的请求同样记入 requests", async () => {
    stub.route("/api/nz/address/autocomplete", () => ({ body: "{}" }));
    await request("GET", "/api/nz/address/autocomplete?q=1");
    expect(stub.requests).toEqual(["/api/nz/address/autocomplete"]);
  });

  it("处理函数抛错时回 500，桩不崩：之后的请求照常处理", async () => {
    stub.route("/boom", () => {
      throw new Error("handler blew up, message must not leak");
    });
    const response = await request("GET", "/boom");
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("外部服务桩：路由处理函数抛错");
    expect(stub.requests).toEqual(["/boom"]);
    expect((await request("GET", "/other")).status).toBe(503);
  });
});

describe("外部服务桩：routeStripeRefunds 注册的退款路由", () => {
  /** Stripe SDK 发退款时的请求体形状（form 编码，metadata 是带方括号的键）。 */
  const refundForm =
    "payment_intent=pi_fake_1&amount=12000&metadata[ledgerEntryId]=le-1";

  it("注册后 POST /v1/refunds 回 Stripe 形状的成功退款：amount、payment_intent 取自请求体，id 自增", async () => {
    routeStripeRefunds(stub);
    const first = await request("POST", "/v1/refunds", refundForm);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("application/json");
    expect(await first.json()).toEqual({
      id: "re_e2e_1",
      object: "refund",
      status: "succeeded",
      amount: 12_000,
      payment_intent: "pi_fake_1",
      created: expect.any(Number),
    });
    const second = await request(
      "POST",
      "/v1/refunds",
      "payment_intent=pi_fake_1&amount=630&metadata[ledgerEntryId]=le-2",
    );
    expect(await second.json()).toEqual({
      id: "re_e2e_2",
      object: "refund",
      status: "succeeded",
      amount: 630,
      payment_intent: "pi_fake_1",
      created: expect.any(Number),
    });
  });

  it("请求体能读出：控制路由按到达顺序给出 method、pathname、原始请求体", async () => {
    routeStripeRefunds(stub);
    await request("POST", "/v1/refunds", refundForm);
    // 读记录的两个控制路由自己不计入：读了几次，读到的还是那一条退款请求。
    expect(await readRequestBodies()).toEqual([
      { method: "POST", pathname: "/v1/refunds", body: refundForm },
    ]);
    await request("GET", "/__stub/requests");
    expect(await readRequestBodies()).toEqual([
      { method: "POST", pathname: "/v1/refunds", body: refundForm },
    ]);
    expect(stub.requests).toEqual(["/v1/refunds"]);
  });

  it("没有 routeStripeRefunds 时 /v1/refunds 照旧 503（上游不可用）", async () => {
    const response = await request("POST", "/v1/refunds", refundForm);
    expect(response.status).toBe(503);
  });
});

describe("外部服务桩：按退款号查单笔（#2197）", () => {
  /** 控制路由 POST /__stub/stripe-refunds 登记一笔退款。 */
  function registerRefund(refund: {
    id: string;
    payment_intent: string;
    amount: number;
    status: string;
  }): Promise<Response> {
    return request("POST", "/__stub/stripe-refunds", JSON.stringify(refund));
  }

  it("登记后 GET /v1/refunds/<id> 回 Stripe 形状的退款对象：字段照登记的原样", async () => {
    const registered = {
      id: "re_e2e_reg_1",
      payment_intent: "pi_fake_1",
      amount: 12_000,
      status: "succeeded",
    };
    const registration = await registerRefund(registered);
    expect(registration.status).toBe(200);

    const response = await request("GET", `/v1/refunds/${registered.id}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(await response.json()).toEqual({
      object: "refund",
      ...registered,
    });
  });

  it("没登记的退款号回 404 resource_missing（网关映射成「退款不存在」），不落 503", async () => {
    await registerRefund({
      id: "re_e2e_reg_2",
      payment_intent: "pi_fake_1",
      amount: 630,
      status: "succeeded",
    });
    const response = await request("GET", "/v1/refunds/re_e2e_other");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { type: "invalid_request_error", code: "resource_missing" },
    });
  });

  it("控制 POST 登记不计入请求记录：记录里只有登记后的那次 GET", async () => {
    await registerRefund({
      id: "re_e2e_reg_3",
      payment_intent: "pi_fake_2",
      amount: 12_630,
      status: "succeeded",
    });
    await request("GET", "/v1/refunds/re_e2e_reg_3");
    expect(stub.requests).toEqual(["/v1/refunds/re_e2e_reg_3"]);
  });

  it("按号查单笔只接 GET；注册了 routeStripeRefunds 时未登记的号仍回 404，POST 带号的路径不被接住（#2236 代理验收补充）", async () => {
    routeStripeRefunds(stub);
    const missing = await request("GET", "/v1/refunds/re_e2e_unregistered");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: { type: "invalid_request_error", code: "resource_missing" },
    });
    // POST 带号的路径不是按号查单笔，也不是整段 /v1/refunds：照旧 503
    const posted = await request(
      "POST",
      "/v1/refunds/re_e2e_unregistered",
      JSON.stringify({ amount: 100 }),
    );
    expect(posted.status).toBe(503);
  });

  it("请求体缺字段或类型不对回 400，不登记", async () => {
    const bad = await registerRefund({
      id: "re_e2e_reg_4",
      payment_intent: "pi_fake_1",
      amount: 12_000,
      status: "",
    });
    expect(bad.status).toBe(400);
    const broken = await request("POST", "/__stub/stripe-refunds", "not json");
    expect(broken.status).toBe(400);
    expect((await request("GET", "/v1/refunds/re_e2e_reg_4")).status).toBe(404);
  });
});

describe("外部服务桩：登记退款回 pending 的 PaymentIntent（#2977）", () => {
  /** 控制路由 POST /__stub/stripe-refund-pending-intents 的原始请求体。 */
  function registerPendingIntent(body: string): Promise<Response> {
    return request("POST", "/__stub/stripe-refund-pending-intents", body);
  }

  it("登记后 POST /v1/refunds 对它回 pending、created 是当前秒，别的 PaymentIntent 仍回 succeeded", async () => {
    routeStripeRefunds(stub);
    const registered = await registerPendingIntent(
      JSON.stringify({ paymentIntentId: "pi_fake_pending_1" }),
    );
    expect(registered.status).toBe(200);
    expect(await registered.json()).toEqual({
      paymentIntentId: "pi_fake_pending_1",
    });

    const before = Math.floor(Date.now() / 1000);
    const pending = await request(
      "POST",
      "/v1/refunds",
      "payment_intent=pi_fake_pending_1&amount=12000",
    );
    expect(pending.status).toBe(200);
    const refund = (await pending.json()) as Record<string, unknown>;
    expect(refund).toEqual({
      id: "re_e2e_1",
      object: "refund",
      status: "pending",
      amount: 12_000,
      payment_intent: "pi_fake_pending_1",
      created: expect.any(Number),
    });
    // created 是秒级时间戳：派发侧乱序守卫拿它当 pending 事件的时间，
    // 比它早的确认事件会被当旧事件丢掉，所以必须是登记时的当前秒。
    const created = (refund as { created: number }).created;
    expect(created).toBeGreaterThanOrEqual(before);
    expect(created).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));

    const other = await request(
      "POST",
      "/v1/refunds",
      "payment_intent=pi_fake_pending_other&amount=630",
    );
    expect((await other.json()) as { status: string }).toEqual({
      id: "re_e2e_2",
      object: "refund",
      status: "succeeded",
      amount: 630,
      payment_intent: "pi_fake_pending_other",
      created: expect.any(Number),
    });
  });

  it("请求体非 JSON / 缺字段 / 非字符串 / 空串回 400，不登记：之后该 PaymentIntent 仍回 succeeded", async () => {
    routeStripeRefunds(stub);
    for (const body of [
      "not json",
      JSON.stringify({}),
      JSON.stringify({ paymentIntentId: 42 }),
      JSON.stringify({ paymentIntentId: "" }),
    ]) {
      expect((await registerPendingIntent(body)).status).toBe(400);
    }
    const refund = await request(
      "POST",
      "/v1/refunds",
      "payment_intent=pi_fake_pending_2&amount=12000",
    );
    expect(((await refund.json()) as { status: string }).status).toBe(
      "succeeded",
    );
  });
});

describe("外部服务桩：routeStripePaymentIntents 注册的 PaymentIntent 路由（#1994）", () => {
  /** Stripe SDK 建 Top-up 意图时的请求体形状（form 编码，metadata 是带方括号的键）。 */
  const intentForm =
    "amount=3150&currency=nzd&transfer_group=job-1&" +
    "metadata[jobId]=job-1&metadata[topUpId]=tu-1&allowed_payment_method_types[0]=card";

  it("注册后 POST /v1/payment_intents 回 Stripe 形状的 requires_payment_method 意图：amount、currency、metadata 取自请求体，id 自增", async () => {
    routeStripePaymentIntents(stub);
    const first = await request("POST", "/v1/payment_intents", intentForm);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("application/json");
    expect(await first.json()).toEqual({
      id: "pi_e2e_1",
      object: "payment_intent",
      amount: 3150,
      currency: "nzd",
      status: "requires_payment_method",
      client_secret: "cs_e2e_1_secret",
      // metadata.jobId / metadata[topUpId] 原样带回（toPaymentIntentInfo
      // 缺 jobId 会抛错）；allowed_payment_method_types 不是 metadata，不收。
      metadata: { jobId: "job-1", topUpId: "tu-1" },
      transfer_group: "job-1",
    });
    const second = await request(
      "POST",
      "/v1/payment_intents",
      "amount=630&currency=nzd&metadata[jobId]=job-2",
    );
    const secondIntent = await second.json();
    expect(secondIntent).toMatchObject({
      id: "pi_e2e_2",
      amount: 630,
      metadata: { jobId: "job-2" },
    });
  });

  // #3726：Organization 名义的离线扣款请求带 confirm=true 与 pm_e2e_ok_
  // 前缀的 payment_method 时回 processing，让 e2e 里发布的 Job 停在
  // pendingPayment、页面显示 "Processing payment"（没有 webhook）。
  it("confirm=true 且 payment_method 以 pm_e2e_ok_ 开头时回 processing：其余字段照旧取自请求体，按号查到的也是 processing", async () => {
    routeStripePaymentIntents(stub);
    const created = await request(
      "POST",
      "/v1/payment_intents",
      "amount=50000&currency=nzd&transfer_group=job-org&" +
        "confirm=true&payment_method=pm_e2e_ok_3726&" +
        "metadata[jobId]=job-org",
    );
    expect(created.status).toBe(200);
    const intent = (await created.json()) as {
      id: string;
      status: string;
      amount: number;
      client_secret: string;
      metadata: Record<string, string>;
    };
    expect(intent.status).toBe("processing");
    expect(intent.amount).toBe(50000);
    expect(intent.metadata).toEqual({ jobId: "job-org" });
    expect(intent.client_secret).toMatch(/^cs_e2e_\d+_secret$/);
    const fetched = await request("GET", `/v1/payment_intents/${intent.id}`);
    expect((await fetched.json()) as { status: string }).toMatchObject({
      status: "processing",
    });
  });

  it("不带 confirm、或 payment_method 不带 pm_e2e_ok_ 前缀时照旧回 requires_payment_method：分支只按约定开启", async () => {
    routeStripePaymentIntents(stub);
    const withoutConfirm = await request(
      "POST",
      "/v1/payment_intents",
      "amount=3150&currency=nzd&payment_method=pm_e2e_ok_3726&" +
        "metadata[jobId]=job-a",
    );
    expect(
      ((await withoutConfirm.json()) as { status: string }).status,
    ).toBe("requires_payment_method");
    const otherMethod = await request(
      "POST",
      "/v1/payment_intents",
      "amount=3150&currency=nzd&confirm=true&payment_method=pm_e2e3722&" +
        "metadata[jobId]=job-b",
    );
    expect(
      ((await otherMethod.json()) as { status: string }).status,
    ).toBe("requires_payment_method");
  });

  it("限流金额（#3510）先于 processing 分支：命中登记金额的 confirm 请求也回 429、不建意图", async () => {
    routeStripePaymentIntents(stub);
    await request(
      "POST",
      "/__stub/stripe-rate-limited-amounts",
      JSON.stringify({ amount: 35107 }),
    );
    const limited = await request(
      "POST",
      "/v1/payment_intents",
      "amount=35107&currency=nzd&confirm=true&" +
        "payment_method=pm_e2e_ok_3726&metadata[jobId]=job-rl",
    );
    expect(limited.status).toBe(429);
    expect(stub.stripePaymentIntents.size).toBe(0);
  });

  it("建出的意图按号可查：GET /v1/payment_intents/<id> 原样应答 POST 存下的那份", async () => {
    routeStripePaymentIntents(stub);
    const created = await request("POST", "/v1/payment_intents", intentForm);
    const { id } = (await created.json()) as { id: string };
    const fetched = await request("GET", `/v1/payment_intents/${id}`);
    expect(fetched.status).toBe(200);
    expect(await fetched.json()).toEqual({
      id: "pi_e2e_1",
      object: "payment_intent",
      amount: 3150,
      currency: "nzd",
      status: "requires_payment_method",
      client_secret: "cs_e2e_1_secret",
      metadata: { jobId: "job-1", topUpId: "tu-1" },
      transfer_group: "job-1",
    });
  });

  it("没存过的意图号回 404 resource_missing，不落 503（付款页 loader 把网关错误降级成「暂时无法付款」）", async () => {
    routeStripePaymentIntents(stub);
    const missing = await request("GET", "/v1/payment_intents/pi_e2e_missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: { type: "invalid_request_error", code: "resource_missing" },
    });
  });

  it("按号查只接 GET：POST 带号的路径不是创建桩，照旧 503", async () => {
    routeStripePaymentIntents(stub);
    const posted = await request(
      "POST",
      "/v1/payment_intents/pi_e2e_1",
      "amount=100",
    );
    expect(posted.status).toBe(503);
  });

  it("没有 routeStripePaymentIntents 时：POST 照旧 503（主服务收款关着，走不到），按号查没存过的号回 404 resource_missing", async () => {
    const created = await request("POST", "/v1/payment_intents", intentForm);
    expect(created.status).toBe(503);
    const fetched = await request("GET", "/v1/payment_intents/pi_e2e_missing");
    expect(fetched.status).toBe(404);
    expect(await fetched.json()).toEqual({
      error: { type: "invalid_request_error", code: "resource_missing" },
    });
  });

  it("意图按桩实例隔离：别的桩建过的号，新桩上查不到", async () => {
    routeStripePaymentIntents(stub);
    await request("POST", "/v1/payment_intents", intentForm);
    // 同进程先后起的多个桩（beforeEach 每个用例一个）：新桩的 Map 是空的。
    const fresh = await startExternalApiStub();
    try {
      const fetched = await fetch(
        fresh.baseUrl + "/v1/payment_intents/pi_e2e_1",
      );
      expect(fetched.status).toBe(404);
    } finally {
      await fresh.close();
    }
  });
});

describe("外部服务桩：登记创建 PaymentIntent 持续限流的金额（#3510）", () => {
  /** 控制路由 POST /__stub/stripe-rate-limited-amounts 的原始请求体。 */
  function registerRateLimitedAmount(body: string): Promise<Response> {
    return request("POST", "/__stub/stripe-rate-limited-amounts", body);
  }

  /** 创建请求体：351.07 → 35107 分（e2e 用的不常见价格）。 */
  const limitedForm =
    "amount=35107&currency=nzd&transfer_group=job-rl&metadata[jobId]=job-rl";

  it("登记金额后 POST /v1/payment_intents 一律回 429 rate_limit_error、不带 Stripe-Should-Retry、不建意图；重复登记无副作用、登记后一直有效", async () => {
    routeStripePaymentIntents(stub);
    // 重复登记（e2e 中英文两轮会各登记一次）：Set，无副作用。
    await registerRateLimitedAmount(JSON.stringify({ amount: 35107 }));
    const registered = await registerRateLimitedAmount(
      JSON.stringify({ amount: 35107 }),
    );
    expect(registered.status).toBe(200);
    expect(await registered.json()).toEqual({ amount: 35107 });

    // #3414 的重试装饰器共试 3 次，每次尝试都要被拦。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const limited = await request("POST", "/v1/payment_intents", limitedForm);
      expect(limited.status).toBe(429);
      // 不带 Stripe-Should-Retry：带上 SDK 每次尝试内部还会再重试。
      expect(limited.headers.get("stripe-should-retry")).toBeNull();
      expect(await limited.json()).toEqual({
        error: {
          type: "rate_limit_error",
          message: "Too many requests hit the external-api stub.",
        },
      });
    }
    // 被拦的请求没建出意图。
    expect(stub.stripePaymentIntents.size).toBe(0);
    // 被拦的创建请求仍进记录（e2e 的 stubPaymentIntentAmounts 读的就是它）。
    const bodies = (await readRequestBodies()) as {
      method: string;
      pathname: string;
    }[];
    expect(
      bodies.filter(
        (item) =>
          item.method === "POST" && item.pathname === "/v1/payment_intents",
      ),
    ).toHaveLength(3);
  });

  it("没登记的金额照旧回 200 建意图（默认行为不变），登记是按金额命中、与别的字段无关", async () => {
    routeStripePaymentIntents(stub);
    await registerRateLimitedAmount(JSON.stringify({ amount: 35107 }));
    const ok = await request(
      "POST",
      "/v1/payment_intents",
      "amount=3150&currency=nzd&transfer_group=job-1&metadata[jobId]=job-1",
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ id: "pi_e2e_1", amount: 3150 });
    expect(stub.stripePaymentIntents.size).toBe(1);
  });

  it("控制路由请求体非 JSON / 缺字段 / 类型不对 / 非正整数回 400，不登记：该金额之后仍回 200", async () => {
    routeStripePaymentIntents(stub);
    for (const body of [
      "not json",
      JSON.stringify({}),
      JSON.stringify({ amount: "35107" }),
      JSON.stringify({ amount: 351.07 }),
      JSON.stringify({ amount: 0 }),
      JSON.stringify({ amount: -1 }),
    ]) {
      expect((await registerRateLimitedAmount(body)).status).toBe(400);
    }
    // 一条都没登记上：创建请求照旧 200。
    const created = await request("POST", "/v1/payment_intents", limitedForm);
    expect(created.status).toBe(200);
  });

  it("DELETE 控制路由清空登记：之后同一金额恢复回 200 建意图", async () => {
    routeStripePaymentIntents(stub);
    await registerRateLimitedAmount(JSON.stringify({ amount: 35107 }));
    expect((await request("POST", "/v1/payment_intents", limitedForm)).status).toBe(429);
    const cleared = await request("DELETE", "/__stub/stripe-rate-limited-amounts", "");
    expect(cleared.status).toBe(200);
    expect(stub.rateLimitedAmounts.size).toBe(0);
    expect((await request("POST", "/v1/payment_intents", limitedForm)).status).toBe(200);
  });

  it("限流登记按桩实例隔离：别的桩登记过的金额，新桩照旧建意图", async () => {
    routeStripePaymentIntents(stub);
    await registerRateLimitedAmount(JSON.stringify({ amount: 35107 }));
    // 同进程先后起的多个桩（beforeEach 每个用例一个）：新桩的 Set 是空的。
    const fresh = await startExternalApiStub();
    try {
      routeStripePaymentIntents(fresh);
      const created = await fetch(fresh.baseUrl + "/v1/payment_intents", {
        method: "POST",
        body: limitedForm,
      });
      expect(created.status).toBe(200);
    } finally {
      await fresh.close();
    }
  });
});

describe("外部服务桩：生命周期", () => {
  it("baseUrl 是 127.0.0.1 上的 http 地址", () => {
    const url = new URL(stub.baseUrl);
    expect(url.protocol).toBe("http:");
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname).toBe("/");
  });

  it("close 可以重复调；关掉后不再监听", async () => {
    await stub.close();
    await expect(stub.close()).resolves.toBeUndefined();
    await expect(request("GET", "/__stub/requests")).rejects.toThrow();
  });
});

describe("addressFinderEnv", () => {
  it("三个值都不是空串（生产组装把空串当成「没配」），上游地址就是桩", () => {
    const env = addressFinderEnv(stub);
    expect(env.ADDRESSFINDER_KEY.length).toBeGreaterThan(0);
    expect(env.ADDRESSFINDER_SECRET.length).toBeGreaterThan(0);
    expect(env.ADDRESSFINDER_SECRET).not.toBe(env.ADDRESSFINDER_KEY);
    expect(env.ADDRESSFINDER_API_BASE).toBe(stub.baseUrl);
    // 接线处原样过 parseApiBaseUrl（先 trim）：桩地址必须被它放行。
    expect(
      parseApiBaseUrl(
        "ADDRESSFINDER_API_BASE",
        env.ADDRESSFINDER_API_BASE.trim(),
      )?.origin,
    ).toBe(stub.baseUrl);
  });

  it("配上这组变量后补全组装成功：真实适配器打到桩，两个端点都得到 { ok: false }", async () => {
    const env = addressFinderEnv(stub);
    for (const [name, value] of Object.entries(env)) {
      vi.stubEnv(name, value);
    }
    const lookup = getServerAddressLookup();
    // 组装成功、走的是真适配器：下面的 stub.requests 断言证明两个请求
    // 真的打到了桩上。
    expect(await lookup.suggest("1 Queen")).toEqual({ ok: false });
    expect(await lookup.details("pxid-1")).toEqual({ ok: false });
    // 桩收到了两个上游请求，记录里没有查询串里的 key 和地址。
    expect(stub.requests).toEqual([
      "/api/nz/address/autocomplete",
      "/api/nz/address/metadata",
    ]);
  });
});

describe("googleTranslateEnv", () => {
  it("两个值都不是空串（空串 Key 按没配置、服务拒绝启动），上游地址就是桩", () => {
    const env = googleTranslateEnv(stub);
    expect(env.GOOGLE_TRANSLATE_API_KEY.length).toBeGreaterThan(0);
    expect(env.GOOGLE_TRANSLATE_API_BASE).toBe(stub.baseUrl);
    // 接线处原样过 parseApiBaseUrl（先 trim）：桩地址必须被它放行。
    expect(
      parseApiBaseUrl(
        "GOOGLE_TRANSLATE_API_BASE",
        env.GOOGLE_TRANSLATE_API_BASE.trim(),
      )?.origin,
    ).toBe(stub.baseUrl);
  });

  it("配上这组变量后翻译开启：真实适配器打到桩的 /language/translate/v2，桩回 503、翻译失败", async () => {
    const env = googleTranslateEnv(stub);
    for (const [name, value] of Object.entries(env)) {
      vi.stubEnv(name, value);
    }
    // getServerTranslator 只返回 Translator：缺 Key 在这里就抛错（#1361），
    // 没有「返回 null、翻译关闭」的形态。
    const translator = getServerTranslator();
    // 桩对没注册路由的请求一律 503：适配器抛只带状态码的 TranslateError，
    // 页面据此只显示原文（createContentTranslator 兜住）。
    await expect(translator.translate("Hello", "zh-CN")).rejects.toMatchObject({
      name: "TranslateError",
      status: 503,
    });
    // 桩收到了翻译请求：记录里只有 pathname，没有请求头里的 Key。
    expect(stub.requests).toEqual(["/language/translate/v2"]);
  });
});
