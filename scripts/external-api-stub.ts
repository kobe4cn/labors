// 进程内外部服务桩（#1358，#1302 的 E2）：e2e/run.ts 与 scripts/smoke-prod.ts
// 在测试 runner 进程里起它，把外部服务的地址变量（如 ADDRESSFINDER_API_BASE）
// 指过来。CI 与 Sandcastle 沙箱不连外网：e2e / smoke 要按「凭据已配」起
// 生产构建（补全、翻译这些功能才会开启），带假凭据的请求不能真的发到
// AddressFinder、Google 这些上游，所以一律打到这个桩。
//
// 默认对任何请求回 503（上游不可用）：适配器按 ADR 0011 的失败处理退回
// 「不可用」，e2e 的业务结果和凭据没配时一样。需要成功响应的用例
// （#1158 的补全候选）用 route(pathname, handler) 另注册；Stripe 退款
// 接口用 routeStripeRefunds(stub)（#1573），按退款号查单笔由控制路由
// POST /__stub/stripe-refunds 登记后应答（#2197）；Stripe 的 PaymentIntent
// 创建与按号查（#1994）用 routeStripePaymentIntents(stub)；按 PaymentIntent
// 登记「退款回 pending」用控制路由 POST /__stub/stripe-refund-pending-intents
//（#2977）；按金额登记「创建 PaymentIntent 持续回 429」用控制路由
// POST /__stub/stripe-rate-limited-amounts，DELETE 同路径清空（#3510）；AddressFinder 的
// 地址详情用 routeAddressFinderMetadata（scripts/address-finder-stub.ts，#1832）。
//
// 记录（跨进程经控制路由读，见 startExternalApiStub）：每条上游请求的
// 方法、pathname 和原始请求体。仍然不记查询串和请求头——查询串里有
// API key、用户输入的地址，请求头里有 secret。请求体会原样进记录，测试
// 里只按字段取用（例如退款的 payment_intent、amount、metadata），不要
// 把整条记录打进断言输出：别的接口的请求体可能带用户内容。
//
// 这是测试 runner 进程而不是 Web 进程，进程内状态不受「Web 服务多实例」
// 的约束。测试见 scripts/external-api-stub.test.ts。
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

/** 控制路由的路径前缀：这些请求是测试进程来读记录的，不算上游请求。 */
const CONTROL_PREFIX = "/__stub/";
const REQUESTS_PATH = "/__stub/requests";
const REQUEST_BODIES_PATH = "/__stub/request-bodies";

/** 一条上游请求的记录：方法、pathname（不含查询串）和原始请求体。 */
export interface ExternalApiRequestRecord {
  method: string;
  pathname: string;
  /** 原始请求体按 utf8 解码；GET 等不带请求体时是空串。 */
  body: string;
}

export interface ExternalApiRequest {
  method: string;
  /** 请求地址（主机是桩自己的 baseUrl）：pathname、searchParams 直接取。 */
  url: URL;
  /** 请求体的原始字节；GET 等不带请求体的方法时长度为 0。 */
  body: Buffer;
}

export interface ExternalApiResponse {
  /** 不写是 200。 */
  status?: number;
  /** 不写就不带 Content-Type。 */
  contentType?: string;
  body: string | Buffer;
}

export type ExternalApiRouteHandler = (
  request: ExternalApiRequest,
) => ExternalApiResponse | Promise<ExternalApiResponse>;

export interface ExternalApiStub {
  /** `http://127.0.0.1:<端口>`，直接当地址变量的值用。 */
  baseUrl: string;
  /**
   * 收到的上游请求的 pathname（不含查询串、请求头），按到达顺序；控制
   * 路径下的请求不计入。跨进程读它用控制路由 GET /__stub/requests；要
   * 方法、pathname 和请求体用 GET /__stub/request-bodies。
   */
  readonly requests: readonly string[];
  /** 给一个 pathname 注册处理函数（整段相等才算命中），之后的请求交给它。 */
  route(pathname: string, handler: ExternalApiRouteHandler): void;
  /**
   * routeStripePaymentIntents 建出的意图（#1994）：POST /v1/payment_intents
   * 时写入，GET /v1/payment_intents/<id> 的前缀分支按它应答。按桩实例一份
   *（同退款登记的 Map）：同进程先后起的多个桩互不可见。
   */
  readonly stripePaymentIntents: Map<string, StubbedStripePaymentIntent>;
  /**
   * 控制路由登记过「退款回 pending」的 PaymentIntent 号（#2977）：POST
   * /v1/refunds 的 payment_intent 命中它时回 pending，否则照旧 succeeded。
   * 按桩实例一份（同退款登记的 Map）：同进程先后起的多个桩互不可见。
   */
  readonly stripeRefundPendingIntents: Set<string>;
  /**
   * 控制路由登记过「创建持续限流」的金额，单位分（#3510）：POST
   * /v1/payment_intents 的 amount 命中它时回 429 rate_limit_error、不建
   * 意图，没命中照旧。按桩实例一份（同退款登记的 Map）：同进程先后起的
   * 多个桩互不可见。
   */
  readonly rateLimitedAmounts: Set<number>;
  close(): Promise<void>;
}

/**
 * 假的 AddressFinder 凭据和指向桩的上游地址：两个凭据不能是空串——生产
 * 组装把空串当成「没配」，补全就关了。值是固定的假字符串，不校验。
 */
export function addressFinderEnv(stub: ExternalApiStub): {
  ADDRESSFINDER_KEY: string;
  ADDRESSFINDER_SECRET: string;
  ADDRESSFINDER_API_BASE: string;
} {
  return {
    ADDRESSFINDER_KEY: "addressfinder-stub-key",
    ADDRESSFINDER_SECRET: "addressfinder-stub-secret",
    ADDRESSFINDER_API_BASE: stub.baseUrl,
  };
}

/**
 * 假的 Google 翻译 Key 和指向桩的上游地址（#1359，#1302 的 E2）：Key 不能
 * 是空串——空串按没配置，开发和生产都拒绝启动（#1361），所以 e2e 和
 * smoke:prod 必须带上这组变量。桩没给翻译注册路由，请求一律 503：配了
 * Key 但调用失败，页面照常只显示原文、记一行错误日志。值是固定的假
 * 字符串，不校验。
 */
export function googleTranslateEnv(stub: ExternalApiStub): {
  GOOGLE_TRANSLATE_API_KEY: string;
  GOOGLE_TRANSLATE_API_BASE: string;
} {
  return {
    GOOGLE_TRANSLATE_API_KEY: "google-translate-stub-key",
    GOOGLE_TRANSLATE_API_BASE: stub.baseUrl,
  };
}

/** 控制路由登记的一笔 Stripe 退款（#2197）：GET /v1/refunds/<id> 按它应答。 */
interface StubbedStripeRefund {
  id: string;
  payment_intent: string;
  amount: number;
  status: string;
}

/** Stripe 退款号在路径上的前缀：GET /v1/refunds/<id> 是按号查单笔。 */
const STRIPE_REFUND_PATH_PREFIX = "/v1/refunds/";
/** 控制路由：e2e / smoke 用它往桩里登记一笔退款（#2197），不计入记录。 */
const STRIPE_REFUNDS_CONTROL_PATH = "/__stub/stripe-refunds";
/** 控制路由：e2e 用它登记「退款回 pending」的 PaymentIntent（#2977），不计入记录。 */
const STRIPE_REFUND_PENDING_INTENTS_CONTROL_PATH =
  "/__stub/stripe-refund-pending-intents";
/** 控制路由：e2e 用它按金额登记「创建 PaymentIntent 持续回 429」（#3510），不计入记录。 */
const STRIPE_RATE_LIMITED_AMOUNTS_CONTROL_PATH =
  "/__stub/stripe-rate-limited-amounts";

/** Stripe PaymentIntent 号在路径上的前缀：GET /v1/payment_intents/<id> 按号查（#1994）。 */
const STRIPE_PAYMENT_INTENT_PATH_PREFIX = "/v1/payment_intents/";

/**
 * routeStripePaymentIntents 建出的那笔 PaymentIntent（#1994）：字段照
 * Stripe 的形状（snake_case），网关侧 toPaymentIntentInfo 直接读
 * metadata.jobId、status、client_secret。
 */
export interface StubbedStripePaymentIntent {
  id: string;
  object: "payment_intent";
  amount: number;
  currency: string;
  status: string;
  client_secret: string | null;
  metadata: Record<string, string>;
  transfer_group: string | null;
}

/** Stripe 的 metadata 以 metadata[<键>] 进表单请求体；这里只收顶层键。 */
const STRIPE_METADATA_FORM_KEY = /^metadata\[([^\[\]]+)\]$/;

/**
 * 控制路由 POST /__stub/stripe-refunds 的请求体：JSON，四个字段都要有且
 * 类型正确（amount 是正整数，单位分）——登记数据会原样进 GET 应答，形状
 * 不对宁可拒绝，不让网关侧解析到垃圾。回登记好的对象；不合法回 undefined。
 */
function parseStubbedRefund(body: string): StubbedStripeRefund | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const {
    id,
    payment_intent: paymentIntent,
    amount,
    status,
  } = payload as Record<string, unknown>;
  if (
    typeof id !== "string" ||
    id === "" ||
    typeof paymentIntent !== "string" ||
    paymentIntent === "" ||
    typeof amount !== "number" ||
    !Number.isInteger(amount) ||
    amount <= 0 ||
    typeof status !== "string" ||
    status === ""
  ) {
    return undefined;
  }
  return { id, payment_intent: paymentIntent, amount, status };
}

/**
 * 控制路由 POST /__stub/stripe-refund-pending-intents 的请求体（#2977）：
 * JSON，`paymentIntentId` 是非空字符串——登记的只是号，形状不对宁可
 * 拒绝，不让应答分支对着空号乱命中。回这个号；不合法回 undefined。
 */
function parseStubbedPendingRefundIntent(body: string): string | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const { paymentIntentId } = payload as Record<string, unknown>;
  if (typeof paymentIntentId !== "string" || paymentIntentId === "") {
    return undefined;
  }
  return paymentIntentId;
}

/**
 * 控制路由 POST /__stub/stripe-rate-limited-amounts 的请求体（#3510）：
 * JSON，`amount` 是正整数（分，与创建请求体的 amount 同字段名同单位）——
 * 登记的只是这个数，形状不对宁可拒绝，不让 429 分支对着 0、小数或
 * NaN 乱命中。回这个金额；不合法回 undefined。
 */
function parseStubbedRateLimitedAmount(body: string): number | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const { amount } = payload as Record<string, unknown>;
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0) {
    return undefined;
  }
  return amount;
}

/**
 * 让桩应答 Stripe 的退款接口（#1573）：之后 POST /v1/refunds 回一笔 Stripe
 * 形状的退款——amount、payment_intent 取自请求体，id 是每个桩自增的
 * re_e2e_<n>；payment_intent 命中控制路由（#2977）登记的 PaymentIntent 时
 * status 回 pending（受理了还没到账，最终状态靠 refund.updated webhook
 * 推进），否则照旧 succeeded。应答都带 created（当前秒，Stripe 的秒级
 * 时间戳）：派发侧乱序守卫拿它当 pending 事件的时间，不带会都落成
 * now、确认事件早于它就被当旧事件丢掉。测试进程里的 Stripe 网关
 *（createStripeGateway 的 apiBase 指向桩）用它发退款：e2e 是
 * advanceRefunds()。服务进程也指向桩（#2197），收款开关拦住的路径不发
 * refunds.create；不看开关的 webhook 退款（refundFailedJobPayment、
 * refundTopUp）现有 e2e 走不到——将来走到或收款开关打开，也会被这个
 * 桩接住（不会走到真 Stripe）。按退款号查单笔（GET /v1/refunds/<id>，
 * #2197）不在路由表里，由控制路由登记的退款应答。
 */
export function routeStripeRefunds(stub: ExternalApiStub): void {
  let nextId = 0;
  stub.route("/v1/refunds", ({ body }) => {
    const form = new URLSearchParams(body.toString("utf8"));
    const paymentIntent = form.get("payment_intent");
    nextId += 1;
    return {
      contentType: "application/json",
      body: JSON.stringify({
        id: `re_e2e_${nextId}`,
        object: "refund",
        status: stub.stripeRefundPendingIntents.has(paymentIntent ?? "")
          ? "pending"
          : "succeeded",
        amount: Number(form.get("amount")),
        payment_intent: paymentIntent,
        created: Math.floor(Date.now() / 1000),
      }),
    };
  });
}

/**
 * 让桩应答 Stripe 的 PaymentIntent 接口（#1994）：POST /v1/payment_intents
 * 回一笔 requires_payment_method 的意图——amount、currency、transfer_group
 * 取自请求体，metadata[<键>] 原样收进 metadata（metadata.jobId 必须带回，
 * 不然网关侧 toPaymentIntentInfo 抛错），id 是每个桩自增的 pi_e2e_<n>，
 * 建出的意图存进本文件的 stripePaymentIntents；GET /v1/payment_intents/<id>
 * 按号查这笔（前缀分支在 handle 里）。e2e 的收款实例用它们走通 Top-up：
 * 加价 action 建 intent（createTopUpPaymentIntent），付款页 loader 查
 * intent（getPaymentIntent）下发 client secret；到账仍由测试进程调
 * confirmTopUp 模拟 webhook，不在浏览器里确认。请求体 confirm=true 且
 * payment_method 以 pm_e2e_ok_ 开头（#3726 与 e2e 的约定）时回
 * processing——Organization 名义发布的离线扣款走这条分支，Job 停在
 * pendingPayment、页面显示 "Processing payment"，其余请求照旧回
 * requires_payment_method。请求体 amount 命中控制
 * 路由（#3510）登记的金额时，创建请求一律回 429 rate_limit_error、不建
 * 意图（Set：重复登记无副作用，登记后一直有效，重试的每次尝试都拦），
 * 且先于 processing 分支判断。
 * 没注册本函数时 POST 照旧 503——主服务收款关着走不到这条路径，现有
 * 「上游 503」类用例不受影响。
 */
export function routeStripePaymentIntents(stub: ExternalApiStub): void {
  let nextId = 0;
  stub.route("/v1/payment_intents", ({ body }) => {
    const form = new URLSearchParams(body.toString("utf8"));
    // 限流金额（#3510）先于建意图判断：被拦的请求不能留下意图。不带
    // Stripe-Should-Retry——带上 SDK 会在每次尝试内部再重试（最多 2
    // 次），#3414 重试装饰器的 3 次就变成 9 次请求。应答体照 Stripe 的
    // rate_limit_error 形状，网关侧 isRateLimited 按它归一成
    // GatewayRateLimitedError。
    if (stub.rateLimitedAmounts.has(Number(form.get("amount")))) {
      return {
        status: 429,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            type: "rate_limit_error",
            message: "Too many requests hit the external-api stub.",
          },
        }),
      };
    }
    const metadata: Record<string, string> = {};
    for (const [key, value] of form) {
      const match = STRIPE_METADATA_FORM_KEY.exec(key);
      const metadataKey = match?.[1];
      if (metadataKey !== undefined) {
        metadata[metadataKey] = value;
      }
    }
    nextId += 1;
    // #3726：Organization 名义的发布走离线扣款（off_session + confirm）。
    // 按约定开启（confirm=true 且 payment_method 以 pm_e2e_ok_ 开头）回
    // processing：Job 照 Stripe 真实行为停在 pendingPayment 等到账，
    // e2e 里页面显示 "Processing payment"。别的请求照旧——已有 spec 的
    // 「requires_payment_method / paymentFailed」路径不受影响。
    const offlineConfirm =
      form.get("confirm") === "true" &&
      (form.get("payment_method") ?? "").startsWith("pm_e2e_ok_");
    const intent: StubbedStripePaymentIntent = {
      id: `pi_e2e_${nextId}`,
      object: "payment_intent",
      amount: Number(form.get("amount")),
      currency: form.get("currency") ?? "nzd",
      status: offlineConfirm ? "processing" : "requires_payment_method",
      client_secret: `cs_e2e_${nextId}_secret`,
      metadata,
      transfer_group: form.get("transfer_group"),
    };
    stub.stripePaymentIntents.set(intent.id, intent);
    return {
      contentType: "application/json",
      body: JSON.stringify(intent),
    };
  });
}

/**
 * 起桩：监听 127.0.0.1 的随机端口（不对外网暴露）。close() 由调用方在
 * 清理路径上负责调——包括失败和被信号中断的路径，否则 runner 退不干净。
 */
export function startExternalApiStub(): Promise<ExternalApiStub> {
  // 记录只有这一份：requests 和控制路由 GET /__stub/requests 是它的
  // pathname 投影，GET /__stub/request-bodies 给出整条。
  const records: ExternalApiRequestRecord[] = [];
  const routes = new Map<string, ExternalApiRouteHandler>();
  // 控制路由登记的 Stripe 退款（#2197）：桩进程内的 Map——桩是测试进程，
  // 不受「Web 服务多实例」约束。GET /v1/refunds/<id> 按它应答。
  const stripeRefunds = new Map<string, StubbedStripeRefund>();
  // routeStripePaymentIntents 建出的 PaymentIntent（#1994）：同一份给
  // handle 的按号查分支和 POST 路由（经 stub 对象）。
  const stripePaymentIntents = new Map<string, StubbedStripePaymentIntent>();
  // 控制路由登记的「退款回 pending」PaymentIntent（#2977）：同一份给
  // pending 控制分支（经 handle）和退款应答分支（经 stub 对象）。
  const stripeRefundPendingIntents = new Set<string>();
  // 控制路由登记的限流金额（#3510）：同一份给限流控制分支（经 handle）
  // 和创建路由的 429 分支（经 stub 对象闭包读）。
  const rateLimitedAmounts = new Set<number>();
  const server = createServer((req, res) => {
    void handle(
      req,
      res,
      baseUrl,
      records,
      routes,
      stripeRefunds,
      stripePaymentIntents,
      stripeRefundPendingIntents,
      rateLimitedAmounts,
    );
  });
  let closing: Promise<void> | undefined;
  let baseUrl = "";

  return new Promise((resolve, reject) => {
    // 只在 listen 阶段接错误（端口被占等）；起来之后摘掉，真出错就当未捕获
    // 异常暴露出来，不被已经 resolve 的 Promise 吞掉。
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("外部服务桩没有拿到监听端口"));
        return;
      }
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve({
        baseUrl,
        get requests(): readonly string[] {
          return records.map((record) => record.pathname);
        },
        route: (pathname, handler) => {
          routes.set(pathname, handler);
        },
        stripePaymentIntents,
        stripeRefundPendingIntents,
        rateLimitedAmounts,
        // 可以重复调：第二次直接返回第一次的 Promise，不会再碰已经关掉的 server。
        close: () => (closing ??= closeServer(server)),
      });
    });
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  baseUrl: string,
  records: ExternalApiRequestRecord[],
  routes: ReadonlyMap<string, ExternalApiRouteHandler>,
  // 控制路由要往里登记，不能收窄成 ReadonlyMap。
  stripeRefunds: Map<string, StubbedStripeRefund>,
  // routeStripePaymentIntents 往里写建出的意图，同样不能收窄成 ReadonlyMap。
  stripePaymentIntents: Map<string, StubbedStripePaymentIntent>,
  // pending 控制路由要往里登记，同样不能收窄成 ReadonlySet。
  stripeRefundPendingIntents: Set<string>,
  // 限流金额控制路由要往里登记（创建路由经 stub 对象闭包读同一份）。
  rateLimitedAmounts: Set<number>,
): Promise<void> {
  const url = parseUrl(req.url, baseUrl);
  // 控制路由：给另一个进程（Playwright）读请求记录、登记退款用，不计入
  // 记录。控制路径下的其余请求 404（不是上游不可用的 503）。
  if (url !== undefined && url.pathname.startsWith(CONTROL_PREFIX)) {
    if (req.method === "GET" && url.pathname === REQUESTS_PATH) {
      respondJson(
        res,
        records.map((record) => record.pathname),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === REQUEST_BODIES_PATH) {
      respondJson(res, records);
      return;
    }
    // 登记一笔退款（#2197）：读请求体的代码在控制分支之后，这个分支要
    // 自己读。形状不对回 400，不登记。
    if (req.method === "POST" && url.pathname === STRIPE_REFUNDS_CONTROL_PATH) {
      let body: Buffer;
      try {
        body = await readBody(req);
      } catch {
        // 请求体没传完连接就断了：这条连接已经不可用，响应发不出去，直接销毁。
        req.destroy();
        return;
      }
      const refund = parseStubbedRefund(body.toString("utf8"));
      if (refund === undefined) {
        respondJson(res, { error: "invalid refund payload" }, 400);
        return;
      }
      stripeRefunds.set(refund.id, refund);
      respondJson(res, refund);
      return;
    }
    // 登记「退款回 pending」的 PaymentIntent（#2977）：之后 POST
    // /v1/refunds 对它回 pending，别的照旧 succeeded。形状不对回 400，
    // 不登记。
    if (
      req.method === "POST" &&
      url.pathname === STRIPE_REFUND_PENDING_INTENTS_CONTROL_PATH
    ) {
      let body: Buffer;
      try {
        body = await readBody(req);
      } catch {
        // 请求体没传完连接就断了：这条连接已经不可用，响应发不出去，直接销毁。
        req.destroy();
        return;
      }
      const intentId = parseStubbedPendingRefundIntent(body.toString("utf8"));
      if (intentId === undefined) {
        respondJson(res, { error: "invalid paymentIntentId payload" }, 400);
        return;
      }
      stripeRefundPendingIntents.add(intentId);
      respondJson(res, { paymentIntentId: intentId });
      return;
    }
    // 按金额登记「创建 PaymentIntent 持续回 429」（#3510）：之后创建请求
    // 体 amount 命中它就回 429、不建意图。Set 可重复登记、无副作用；登记
    // 后一直有效（#3414 重试的每次尝试都要拦）。形状不对回 400，不登记。
    if (
      req.method === "POST" &&
      url.pathname === STRIPE_RATE_LIMITED_AMOUNTS_CONTROL_PATH
    ) {
      let body: Buffer;
      try {
        body = await readBody(req);
      } catch {
        // 请求体没传完连接就断了：这条连接已经不可用，响应发不出去，直接销毁。
        req.destroy();
        return;
      }
      const amount = parseStubbedRateLimitedAmount(body.toString("utf8"));
      if (amount === undefined) {
        respondJson(res, { error: "invalid amount payload" }, 400);
        return;
      }
      rateLimitedAmounts.add(amount);
      respondJson(res, { amount });
      return;
    }
    // 清空限流登记：e2e 用它恢复正常建意图，并在 afterAll 里收尾，不串到后续用例。
    if (
      req.method === "DELETE" &&
      url.pathname === STRIPE_RATE_LIMITED_AMOUNTS_CONTROL_PATH
    ) {
      rateLimitedAmounts.clear();
      respondJson(res, { cleared: true });
      return;
    }
    res.writeHead(404).end();
    return;
  }

  let body: Buffer;
  try {
    // 先把请求体读完再回：客户端还在发请求体时就回响应，有的客户端会当成
    // 连接被重置。GET 没有请求体，这一步立即结束。
    body = await readBody(req);
  } catch {
    // 请求体没传完连接就断了：这条连接已经不可用，响应发不出去，直接销毁。
    req.destroy();
    return;
  }
  if (url === undefined) {
    // 请求行解析不出地址（极少见）：没有 pathname 可记，也谈不上路由。
    res.writeHead(400).end();
    return;
  }
  // 只记方法、pathname 和请求体：查询串里有 key，请求头里有 secret 和
  // 用户输入的地址，记录会经控制路由读进测试输出，这些都不能进去。
  records.push({
    method: req.method ?? "",
    pathname: url.pathname,
    body: body.toString("utf8"),
  });

  // 按退款号查单笔（GET /v1/refunds/<id>，#2197）：路由表只认整段相等，
  // 管不到带号的路径，在它之前按前缀单独匹配。查不到回 Stripe 的
  // resource_missing——网关把它映射成「退款不存在」（手工抄错的退款号是
  // 正常输入）；不能落到下面的 503，那会被当成上游不可用。只接 GET：
  // POST /v1/refunds（整段）是 routeStripeRefunds 注册的成功桩，照走路由表。
  if (
    req.method === "GET" &&
    url.pathname.startsWith(STRIPE_REFUND_PATH_PREFIX)
  ) {
    const refund = stripeRefunds.get(
      url.pathname.slice(STRIPE_REFUND_PATH_PREFIX.length),
    );
    if (refund === undefined) {
      respondJson(
        res,
        { error: { type: "invalid_request_error", code: "resource_missing" } },
        404,
      );
      return;
    }
    respondJson(res, { object: "refund", ...refund });
    return;
  }

  // 按意图号查单笔（GET /v1/payment_intents/<id>，#1994）：同退款号一段，
  // 路由表只认整段相等，在它之前按前缀单独匹配。应答 POST 时存下的那份；
  // 没存过的号回 Stripe 的 resource_missing（付款页 loader 把网关错误降级
  // 成「暂时无法付款」），不能落到下面的 503，那会被当成上游不可用。只接
  // GET：POST /v1/payment_intents（整段）是 routeStripePaymentIntents 注册
  // 的创建桩，照走路由表。
  if (
    req.method === "GET" &&
    url.pathname.startsWith(STRIPE_PAYMENT_INTENT_PATH_PREFIX)
  ) {
    const intent = stripePaymentIntents.get(
      url.pathname.slice(STRIPE_PAYMENT_INTENT_PATH_PREFIX.length),
    );
    if (intent === undefined) {
      respondJson(
        res,
        { error: { type: "invalid_request_error", code: "resource_missing" } },
        404,
      );
      return;
    }
    respondJson(res, intent);
    return;
  }

  const handler = routes.get(url.pathname);
  if (handler === undefined) {
    res
      .writeHead(503, { "Content-Type": "text/plain; charset=utf-8" })
      .end("外部服务桩：这个路径没有注册路由，按上游不可用回 503");
    return;
  }
  let result: ExternalApiResponse;
  try {
    result = await handler({ method: req.method ?? "", url, body });
  } catch {
    // 处理函数是测试代码，抛错不能带着 runner 进程一起崩；错误信息里可能
    // 有请求内容，不带出来。
    res
      .writeHead(500, { "Content-Type": "text/plain; charset=utf-8" })
      .end("外部服务桩：路由处理函数抛错");
    return;
  }
  const headers: Record<string, string | number> = {
    "Content-Length": Buffer.byteLength(result.body),
  };
  if (result.contentType !== undefined) {
    headers["Content-Type"] = result.contentType;
  }
  res.writeHead(result.status ?? 200, headers).end(result.body);
}

/** 控制路由的应答：JSON（UTF-8），默认 200，Content-Length 按字节算。 */
function respondJson(
  res: ServerResponse,
  payload: unknown,
  status = 200,
): void {
  const body = JSON.stringify(payload);
  res
    .writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    })
    .end(body);
}

/** 请求行里的地址配上桩自己的 origin 来解析；解析不了返回 undefined。 */
function parseUrl(rawUrl: string | undefined, baseUrl: string): URL | undefined {
  if (rawUrl === undefined) return undefined;
  try {
    return new URL(rawUrl, baseUrl);
  } catch {
    return undefined;
  }
}

/** 把请求体读成一个 Buffer；请求体没传完连接就断开时 reject。 */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("close", () => {
      // 正常结束时 end 先于 close；没等到 end 连接就关了，不会再有人 resolve / reject。
      if (!req.complete) {
        reject(new Error("外部服务桩：请求体没传完连接就断了"));
      }
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
    // 服务进程的 fetch 连接池留着 keep-alive 空闲连接时不主动断，不强制
    // 关掉，close 的回调可能一直等不到。
    server.closeAllConnections();
  });
}
