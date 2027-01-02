// /payments/stripe/webhook action 的契约测试（#860）：mock 掉
// marketplace.server（InMemoryRepository 组装、不包 withInstantPayment，
// Job 才会停在 pendingPayment 等 webhook 推进），签名用 SDK 的
// generateTestHeaderString 造，不需要 Stripe 密钥。写法照
// app/routes/requester.jobs.new.test.ts 与 app/routes/logout.test.ts。
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import Stripe from "stripe";

import type { Route } from "./+types/payments.stripe.webhook";
import { FakeClock, FakeNotifier, FakePaymentGateway, FakeSmsSender, InMemoryPhotoStore, InMemoryRepository } from "../core/fakes";
import { PRESET_CATEGORIES, serviceFeeFor } from "../core/category";
import { DEFAULT_FEE_RATES } from "../core/fee-rates";
// 发布路径的支付手续费保持 0（#2959 前的口径）：webhook 记账断言按两笔
// 造（seed 的记录 paymentFee 缺省 0 本就不写第三笔）；三项合计由
// marketplace.test.ts 的 #2959 用例专测。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";
import { createMarketplace, type Marketplace } from "../core/marketplace";
import type { Job, NewJob, Organization, SavedPaymentMethod } from "../core/ports";
import { RefundAlreadyCompletedError } from "../core/ports";
import { refundDispatchRule } from "../core/refund-dispatch";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  slashBackslash,
} from "../test/malicious-inputs";

const WEBHOOK_SECRET = "whsec_路由测试";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  clock: undefined as FakeClock | undefined,
  // 断言「发没发通知」要拿到 mock 里现建的 FakeNotifier 实例，放进
  // state 才读得到；beforeEach 重置，避免用例间串记录。
  notifier: undefined as FakeNotifier | undefined,
  // BECS 用例（#524）发布前要经网关给组织绑付款方式，网关实例同样放进
  // state：action 和测试里拿到的是同一个。
  payments: undefined as FakePaymentGateway | undefined,
}));

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  // 503 用例要证明「读不到 STRIPE_WEBHOOK_SECRET 就拒绝」，不能被本地
  // .env（开发者联调时写过 whsec_...）干扰：existsSync 一律当没有 .env。
  existsSync: () => false,
}));

// 退款事件（#2130）不经 Marketplace，路由直接拿 getServerRepository()
// 写 gateway_refund_events：同样指到 state.repo，测试里读得到。
vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
  };
});

vi.mock("../core/marketplace.server", async () => {
  const {
    FakeClock,
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  return {
    // 故意不包 withInstantPayment（#693）：webhook 才是待付款 Job 的推进方。
    getServerMarketplace: () =>
      createMarketplace({
        clock: (state.clock ??= new FakeClock(
          new Date("2027-01-10T08:00:00.000Z"),
        )),
        repo: (state.repo ??= new InMemoryRepository()),
        payments: (state.payments ??= new FakePaymentGateway()),
        notifier: (state.notifier ??= new FakeNotifier()),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
    // #2947：退款事件补发 jobRefunded 也从这里拿 notifier，与
    // getServerMarketplace 里建的是同一个共享实例
    getServerNotifier: () => (state.notifier ??= new FakeNotifier()),
  };
});

async function loadRoute() {
  vi.resetModules();
  return import("./payments.stripe.webhook");
}

/** 照 marketplace.test.ts 的 awaitingPaymentJob（#859 describe）抄的待付款 Job。 */
function awaitingPaymentJob(requesterId: string): NewJob {
  return {
    requesterId,
    title: "Move a piano",
    description: { text: "Piano downstairs.", lang: "en" },
    price: 10_000,
    timeWindow: {
      start: new Date("2026-12-09T08:00:00.000Z"),
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
    // 故意传 open：saveJobAwaitingPayment 不看传入的 status
    status: "open" as const,
    publishedAt: new Date("2026-12-08T08:00:00.000Z"),
  };
}

/**
 * 造一张停在 pendingPayment、付款记录没有 intent 的 Job（#1126：离线
 * 扣款时 intent id 存库失败留下的形状），返回 jobId。price 10_000、
 * fee 500，应付 10_500。customer：付款记录发布那一刻存的 Organization
 * 付款方式（ADR 0010，离线扣款才有；#1400 兜底关联时与事件核对），缺省
 * 不带。
 */
async function seedJobWithoutIntent(
  customer?: SavedPaymentMethod,
): Promise<string> {
  const job = await state.repo!.saveJobAwaitingPayment(
    awaitingPaymentJob("r1"),
    { price: 10_000, fee: 500, ...(customer === undefined ? {} : { customer }) },
  );
  return job.id;
}

/**
 * 兜底用例里事件带的 Stripe Customer（cus_x）在付款记录上的样子：离线
 * 扣款的意图都带 Customer，记录与事件两边一致时才走得上兜底（#1400）。
 */
const SAVED_CUSTOMER: SavedPaymentMethod = {
  customerId: "cus_x",
  paymentMethodId: "pm_x",
};

/** 造一张停在 pendingPayment、付款记录带 intent 的 Job，返回 jobId。 */
async function seedAwaitingPaymentJob(
  paymentIntentId = "pi_860",
): Promise<string> {
  const jobId = await seedJobWithoutIntent();
  await state.repo!.setJobPaymentIntent(jobId, paymentIntentId);
  return jobId;
}

/** #1126 拆 2/2 用的事件 intent id（网关上那条「抛错了但其实扣成了」的意图）。 */
const FAILED_THEN_PAID_INTENT = "pi_1341";

/**
 * 造出「离线扣款时网关抛错（#1125）、钱实际扣成了」的形状（#1126 拆
 * 2/2）：Job 已是 paymentFailed、原因 gateway_error、付款记录没有
 * intent，网关上那条意图（10_500）已扣款成功。返回 jobId。
 * 必须在 loadRoute / serverMarketplace 之前调：先把 state.payments 赋值，
 * action 里拿到的才是这一个网关，才断言得了它的 refunds。
 */
async function seedJobFailedAfterGatewayError(): Promise<string> {
  state.payments ??= new FakePaymentGateway();
  const jobId = await seedJobWithoutIntent(SAVED_CUSTOMER);
  await state.repo!.settleJobPayment(jobId, "failed", [], "gateway_error");
  state.payments!.paymentIntents.push({
    id: FAILED_THEN_PAID_INTENT,
    jobId,
    amount: 10_500,
    status: "succeeded",
    clientSecret: null,
  });
  return jobId;
}

/** 一个 PaymentIntent 事件体（构造原始字节与签名用；customer 缺省不带 = 在线）。 */
function intentEvent(
  type: string,
  jobId: string,
  paymentIntentId = "pi_860",
  customer?: string,
  charged?: {
    amount?: unknown;
    /** 显式传（含 undefined）时事件体里的 amount_received 就用它，不再跟着 amount 走。 */
    amountReceived?: unknown;
    currency?: unknown;
  },
  /** metadata 带 topUpId 是 Top-up 的补付意图（#1986）：路由按它分派（#1987）。 */
  topUpId?: string,
): Record<string, unknown> {
  const object: Record<string, unknown> = {
    id: paymentIntentId,
    metadata: { jobId, ...(topUpId !== undefined ? { topUpId } : {}) },
  };
  if (customer !== undefined) {
    object.customer = customer;
  }
  // #1126：amount / currency 缺省不带（旧事件、旧夹具的形状）
  if (charged?.amount !== undefined) {
    object.amount = charged.amount;
    // #1400：succeeded 的实收金额读 amount_received。给了 amount 时缺省
    // 同时设成同一个值（自动扣款时两者相等）；要用别的值、或让事件不
    // 带 amount_received，显式传 amountReceived（undefined = 不带）。
    if (!("amountReceived" in charged)) {
      object.amount_received = charged.amount;
    }
  }
  if (charged?.amountReceived !== undefined) {
    object.amount_received = charged.amountReceived;
  }
  if (charged?.currency !== undefined) {
    object.currency = charged.currency;
  }
  return {
    id: "evt_860",
    type,
    data: { object },
  };
}

/** 读 mock 里现建的 notifier（没建说明该用例根本没触发 mock，先红）。 */
function notifiedNotifier(): FakeNotifier {
  // 不用 instanceof：loadRoute 每次 resetModules，mock 里动态 import 的
  // fakes 是另一份模块实例，类标识不同。
  expect(state.notifier).toBeDefined();
  return state.notifier!;
}

/** 测试里直接拿 Marketplace：和 action 里的 getServerMarketplace() 共用 state 里的 repo、notifier 和网关（都经 mock）。 */
async function serverMarketplace(): Promise<Marketplace> {
  const { getServerMarketplace } = await import("../core/marketplace.server");
  return getServerMarketplace();
}

/**
 * 以 Organization 名义发布用的夹具（#524，ADR 0010；写法同
 * marketplace.test.ts 的 orgWithMembers）：creator、admin2 是管理员，m1
 * 是经办的普通 Member。给组织绑一个 NZ BECS Direct Debit 付款方式
 * （Customer → SetupIntent → 完成授权），再保存预置 Category 供
 * publishJob 用。serviceFee 是 10_000 按生效全局费率（general-repair
 * 预置跟随全局（#2884），5% + $0）算出的 Service Fee，供账本断言。
 */
async function seedOrgWithBecsPaymentMethod(): Promise<{
  org: Organization;
  customer: SavedPaymentMethod;
  serviceFee: number;
}> {
  const repo = state.repo!;
  const members = [
    { id: "creator", phone: "+64210000010", role: "admin" },
    { id: "admin2", phone: "+64210000011", role: "admin" },
    { id: "m1", phone: "+64210000012", role: "member" },
  ] as const;
  for (const member of members) {
    await repo.createUser({
      id: member.id,
      phone: member.phone,
      role: "requester",
    });
  }
  const org = await repo.createOrganizationWithAdmin(
    { name: "Acme Ltd", nzbn: "1234567890123", createdAt: new Date("2026-12-01T08:00:00.000Z") },
    "creator",
  );
  for (const member of members.slice(1)) {
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: member.id,
      role: member.role,
    });
  }
  const generalRepair = PRESET_CATEGORIES.find(
    (category) => category.id === "general-repair",
  );
  assert(generalRepair !== undefined);
  await repo.saveCategory(generalRepair);

  // 必须先拿过一次 Marketplace，网关实例才建出来（见 mock 里的 state.payments）。
  expect(state.payments).toBeDefined();
  const gateway = state.payments!;
  const { customerId } = await gateway.createCustomer({
    organizationId: org.id,
  });
  await repo.setOrganizationStripeCustomer(org.id, customerId);
  const setupIntent = await gateway.createSetupIntent(customerId);
  await gateway.completeSetupIntent(setupIntent.id, {
    type: "nz_bank_account",
    last4: "0000",
  });
  const paymentMethodId = (await gateway.getSetupIntent(setupIntent.id))
    .paymentMethodId;
  assert(paymentMethodId !== undefined);
  await repo.setOrganizationPaymentMethod(org.id, paymentMethodId, null);
  return {
    org,
    customer: { customerId, paymentMethodId },
    serviceFee: serviceFeeFor(10_000, DEFAULT_FEE_RATES.serviceFee),
  };
}

/**
 * m1 以 Organization 名义、用组织绑好的 NZ BECS 付款方式发布一张 Job
 * （#524）。发布页还不能选 Organization 名义（#1128），所以直接调命令
 * 层；Fake 的离线扣款默认停在 processing（BECS 延迟到账），Job 落在
 * pendingPayment 等 webhook 推进。
 */
async function publishBecsJobAsOrganization(): Promise<{
  marketplace: Marketplace;
  org: Organization;
  customer: SavedPaymentMethod;
  serviceFee: number;
  job: Job;
  paymentIntentId: string;
}> {
  const marketplace = await serverMarketplace();
  const { org, customer, serviceFee } = await seedOrgWithBecsPaymentMethod();
  const job = await marketplace.publishJob({
    requesterId: org.id,
    publishedBy: "m1",
    title: "Move a piano",
    description: { text: "Piano downstairs.", lang: "en" },
    price: 10_000,
    categoryId: "general-repair",
    // mock 里的 FakeClock 是 2027-01-10T08:00Z，窗口必须在它之后
    timeWindow: {
      start: new Date("2027-01-11T08:00:00.000Z"),
      end: new Date("2027-01-11T12:00:00.000Z"),
    },
    customer,
  });
  const payment = await state.repo!.getJobPayment(job.id);
  assert(payment?.paymentIntentId !== undefined);
  return {
    marketplace,
    org,
    customer,
    serviceFee,
    job,
    paymentIntentId: payment.paymentIntentId,
  };
}

/** 对事件体签名，返回可重复投递的原始字节 + 签名头（重放复用同一份）。 */
function signedEvent(event: Record<string, unknown>): {
  body: string;
  signature: string;
} {
  // 带缩进：真实的 Stripe 请求体是缩进格式，先 parse 再重新序列化
  // 会改变字节、验签失败——用缩进体锁住「必须用原始字节验签」。
  const body = JSON.stringify(event, null, 2);
  return {
    body,
    signature: Stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret: WEBHOOK_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
    }),
  };
}

function postWebhook(
  body: string,
  signature: string | null,
): Route.ActionArgs {
  return {
    request: new Request("http://x/payments/stripe/webhook", {
      method: "POST",
      body,
      headers: signature === null ? {} : { "stripe-signature": signature },
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

async function callAction(
  route: typeof import("./payments.stripe.webhook"),
  body: string,
  signature: string | null,
): Promise<Response> {
  return (await route.action(postWebhook(body, signature))) as Response;
}

/** 告警行的断言辅助（#2067）：console.error 的每次调用拼回一行。 */
function alertLines(alert: Mock<typeof console.error>): string[] {
  return alert.mock.calls.map((call) => call.join(" "));
}

beforeEach(async () => {
  const repo = new InMemoryRepository();
  await useZeroPaymentFee(repo);
  state.repo = repo;
  state.clock = undefined;
  state.notifier = undefined;
  state.payments = undefined;
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/**
 * 验签失败的告警断言（#1032）：console.error 恰好调一次、只打一行
 * `[ops-alert] stripe-webhook-signature-invalid`；leaked 里列出不能出现
 * 在这一行里的内容——签名头和事件体的字段（体里可能有账单地址、邮箱，
 * #860 Watch out）。将来要给这条告警加字段时，这些断言先红，提醒别把
 * 不可信内容放进去。
 */
function expectSignatureAlert(alert: Mock, leaked: readonly string[]): void {
  expect(alert).toHaveBeenCalledTimes(1);
  const line = alert.mock.calls[0].join(" ");
  expect(line).toBe("[ops-alert] stripe-webhook-signature-invalid");
  expect(line).not.toContain("\n");
  for (const piece of leaked) {
    expect(line).not.toContain(piece);
  }
}

describe("POST /payments/stripe/webhook：验签通过的事件", () => {
  it("succeeded：Job 转 open、按付款记录记两笔账（Secured Amount + Service Fee）", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, CHARGED),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    expect(
      (await state.repo!.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:r1", `SECURED:${jobId}`, 10_000, "Secured Amount"],
      ["REQUESTER:r1", "FEE", 500, "Service Fee"],
    ]);
  });

  it("同一个 succeeded 事件重放两次：两次都 200，账本仍只有两笔（幂等靠状态条件转移）", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, CHARGED),
    );
    await callAction(route, body, signature);
    const replay = await callAction(route, body, signature);

    expect(replay.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
  });

  it.each([
    {
      type: "payment_intent.payment_failed",
      reason: "card_declined",
    },
    {
      type: "payment_intent.canceled",
      reason: "payment_canceled",
    },
  ])(
    "$type 带 customer（离线 off_session 扣款）：Job 转 paymentFailed、写原因码 $reason（#3558）、不记账、发一条 jobPaymentFailed 通知",
    async ({ type, reason }) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob();

      const { body, signature } = signedEvent(
        intentEvent(type, jobId, "pi_860", "cus_x"),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
      expect(await state.repo!.getJobPayment(jobId)).toMatchObject({
        status: "failed",
        failureReason: reason,
      });
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      // 离线扣款页面上没人重试，要立刻失败并通知（#1227）；顺带锁住
      // 「恰好一条」，让上面的通知断言在行为改动时会变红。
      expect(notifiedNotifier().items).toHaveLength(1);
    },
  );

  it("在线付款单次被拒（payment_failed 无 customer）：200、Job 仍 pendingPayment、不记账、不发通知；随后同一 intent 的 succeeded 到达，Job 转 open、账本只记一次（#1227）", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const failed = signedEvent(intentEvent("payment_intent.payment_failed", jobId));
    const response = await callAction(route, failed.body, failed.signature);

    expect(response.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    // ignored 路径不碰任何命令，notifier 可能根本没被现建；不为空即发过
    // 通知（离线用例对规模恰一条的断言保证这条能变红）。
    expect(state.notifier?.items ?? []).toEqual([]);

    // 发单方留在付款页重试并付成功：恢复逻辑不额外写代码——ignored
    // 不碰 Job，confirmJobPayment 从 pendingPayment 正常转移。
    const succeeded = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, CHARGED),
    );
    const retry = await callAction(route, succeeded.body, succeeded.signature);

    expect(retry.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    // Secured Amount + Service Fee 两笔，证明账本只记一次。
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
  });

  it("乱序恢复（#519 决定 A，离线带 customer）：failed 先到、succeeded 后到，Job 转回 open、记两笔账", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const failed = signedEvent(
      intentEvent("payment_intent.payment_failed", jobId, "pi_860", "cus_x"),
    );
    await callAction(route, failed.body, failed.signature);
    expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");

    const succeeded = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, CHARGED),
    );
    await callAction(route, succeeded.body, succeeded.signature);

    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
  });

  it.each([
    { label: "未知事件类型", event: { id: "evt_860", type: "charge.succeeded", data: { object: { id: "ch_1", metadata: { jobId: "job-x" } } } } },
    { label: "找不到 Job 的 jobId", event: intentEvent("payment_intent.succeeded", "0e4d1b02-0000-4000-8000-000000000000") },
    { label: "metadata.jobId 缺失", event: { id: "evt_860", type: "payment_intent.succeeded", data: { object: { id: "pi_860", metadata: {} } } } },
  ])("忽略 $label：200，Job 不动、账本空", async ({ event }) => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const { body, signature } = signedEvent(event);
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it.each([
    ...controlChars,
    ...slashBackslash,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
  ])(
    "恶意 jobId（$label）：200（不是 5xx）、Job 不动、账本空",
    async ({ value }) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob();

      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", value),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    },
  );

  it.each([
    ["payment_intent.succeeded"],
    ["payment_intent.payment_failed"],
  ])(
    "%s 但 PaymentIntent 不是付款记录上的那个（pi_other）：200、一行 payment-intent-mismatch 运营告警（#1034），Job 仍 pendingPayment、账本空",
    async (type) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob("pi_860");
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedEvent(
        intentEvent(type, jobId, "pi_other", "cus_x"),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      // #1034：对不上时发运营告警而不是普通日志，整行只有 jobId、
      // intentId、callback 三个字段（写法同 expectSignatureAlert）
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0].join(" ")).toBe(
        `[ops-alert] payment-intent-mismatch jobId=${jobId} intentId=pi_other callback=${
          type === "payment_intent.succeeded" ? "succeeded" : "failed"
        }`,
      );
    },
  );

  it.each([
    ["payment_intent.succeeded"],
    ["payment_intent.payment_failed"],
  ])(
    "%s 推进时仓储出错：action 抛错（框架回 500，Stripe 重投），不吞成 200 或 400",
    async (type) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob();
      vi.spyOn(state.repo!, "getJobPayment").mockRejectedValue(
        new Error("数据库连接断开"),
      );

      const { body, signature } = signedEvent(
        intentEvent(type, jobId, "pi_860", "cus_x"),
      );
      await expect(callAction(route, body, signature)).rejects.toThrow(
        "数据库连接断开",
      );
    },
  );
});

/** #1126 的事件金额币种：与 seedJobWithoutIntent 的 price 10_000 + fee 500 一致。 */
const CHARGED = { amount: 10_500, currency: "nzd" };

// SYS-041：intent 一致的 succeeded 也核对金额币种——金额少 1 分或币种
// 不同的事件不能确认收款、不能记账，与 intent 不一致同一处理（打
// payment-intent-mismatch 后回 200 不重试）。
describe("POST /payments/stripe/webhook：intent 一致也核对金额币种（SYS-041）", () => {
  it.each([
    {
      label: "金额差 1 分",
      charged: { amount: CHARGED.amount - 1, currency: "nzd" },
    },
    { label: "币种是 aud", charged: { amount: CHARGED.amount, currency: "aud" } },
    { label: "事件不带金额币种", charged: {} },
  ])(
    "succeeded、intent 一致但$label：200、Job 仍 pendingPayment、账本空（没有 3 行分录），只打一行 payment-intent-mismatch（callback=succeeded）",
    async ({ charged }) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob();
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, charged),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      // 整行只有 jobId、intentId、callback 三个字段，与 intent 不一致
      // 的用例同一行文案（金额、币种和事件体不进告警）。
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0].join(" ")).toBe(
        `[ops-alert] payment-intent-mismatch jobId=${jobId} intentId=pi_860 callback=succeeded`,
      );
    },
  );

  it("succeeded、intent 一致且金额币种一致：照常确认——Job 转 open、按付款记录记两笔账、不打告警", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, CHARGED),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    expect(
      (await state.repo!.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:r1", `SECURED:${jobId}`, 10_000, "Secured Amount"],
      ["REQUESTER:r1", "FEE", 500, "Service Fee"],
    ]);
    expect(alert).not.toHaveBeenCalled();
  });
});

describe("POST /payments/stripe/webhook：付款记录没有 intent 时按事件金额币种兜底关联（#1126）", () => {
  it("兜底 succeeded：事件带 metadata.jobId、amount 10_500、currency nzd → 200、付款记录补上 intent、Job 转 open、按付款记录记两笔账，不发告警", async () => {
    const route = await loadRoute();
    const jobId = await seedJobWithoutIntent();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_1126", undefined, CHARGED),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBe(
      "pi_1126",
    );
    expect((await state.repo!.getJobPayment(jobId))?.status).toBe("succeeded");
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    expect(
      (await state.repo!.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:r1", `SECURED:${jobId}`, 10_000, "Secured Amount"],
      ["REQUESTER:r1", "FEE", 500, "Service Fee"],
    ]);
    // 正常确认不发 jobPaymentSucceeded；兜底成功也不发告警
    expect(state.notifier?.items ?? []).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  });

  it.each(["payment_intent.payment_failed", "payment_intent.canceled"])(
    "兜底 %s 带 customer（离线 off_session 扣款）：200、付款记录补上 intent、Job 转 paymentFailed、不记账、发一条 jobPaymentFailed 通知，不发告警",
    async (type) => {
      const route = await loadRoute();
      const jobId = await seedJobWithoutIntent(SAVED_CUSTOMER);
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedEvent(
        intentEvent(type, jobId, "pi_1126", "cus_x", CHARGED),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBe(
        "pi_1126",
      );
      expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expect(
        notifiedNotifier().items.map((n) => ({ userId: n.userId, event: n.event })),
      ).toEqual([
        { userId: "r1", event: { kind: "jobPaymentFailed", jobId } },
      ]);
      expect(alert).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: "金额比 price + fee 少 1 分", charged: { amount: 10_499, currency: "nzd" }, jobStatus: "pendingPayment" as const },
    { label: "金额只等于 Job 价格、没算 Service Fee", charged: { amount: 10_000, currency: "nzd" }, jobStatus: "pendingPayment" as const },
    { label: "金额是数字字符串", charged: { amount: "10500", currency: "nzd" }, jobStatus: "pendingPayment" as const },
    { label: "币种是 aud", charged: { amount: 10_500, currency: "aud" }, jobStatus: "pendingPayment" as const },
    { label: "只带金额、不带币种", charged: { amount: 10_500 }, jobStatus: "pendingPayment" as const },
    { label: "事件不带金额币种", charged: undefined, jobStatus: "pendingPayment" as const },
    { label: "Job 已是 open", charged: { amount: 10_500, currency: "nzd" }, jobStatus: "open" as const },
    // 原因不是 gateway_error（如在线建 intent 时网关抛错）：#1126 拆 2/2
    // 的自动退款只认 gateway_error，这一行照旧只告警
    { label: "Job 已是 paymentFailed、原因不是 gateway_error", charged: { amount: 10_500, currency: "nzd" }, jobStatus: "paymentFailed" as const },
  ].flatMap((row) =>
    ["payment_intent.succeeded", "payment_intent.payment_failed"].map(
      (type) => ({ ...row, type }),
    ),
  ))(
    "$type 但$label：200、不推进（状态和账本不变）、不补写 intent、不退款，只打一行 payment-fallback-mismatch",
    async ({ type, charged, jobStatus }) => {
      const route = await loadRoute();
      // 事件带 cus_x：付款记录也存同一个 Stripe Customer，不符的原因只剩
      // label 写的那一项（#1400 的核对另有一组用例）
      const jobId = await seedJobWithoutIntent(SAVED_CUSTOMER);
      if (jobStatus !== "pendingPayment") {
        // 绕过命令层直接改状态：造出「记录没有 intent、Job 已不在
        // pendingPayment」的数据形状
        await state.repo!.settleJobPayment(
          jobId,
          jobStatus === "open" ? "succeeded" : "failed",
          [],
        );
      }
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedEvent(
        intentEvent(type, jobId, "pi_1126", "cus_x", charged),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe(jobStatus);
      // 已是 open 的那张在造数据时没记账：账本从头到尾是空的
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
      expect(state.notifier?.items ?? []).toEqual([]);
      // 只告警、不退款（#1126 拆 2/2）：网关一笔 refund 都没收到。不写
      // `?? []`——网关实例没建出来时也要红，不能空过
      expect(state.payments?.refunds).toEqual([]);
      // 整行精确相等：jobId、intentId 与 callback（succeeded 表示钱已扣、
      // 运营要退款），不写金额、币种（写法同 #1034 的用例）
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0].join(" ")).toBe(
        `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1126 callback=${
          type === "payment_intent.succeeded" ? "succeeded" : "failed"
        }`,
      );
    },
  );

  it.each(allMaliciousStrings)(
    "兜底路径上的恶意 currency（$label）：200、Job 不动、账本空，一行 payment-fallback-mismatch 里不出现这段输入",
    async ({ value }) => {
      const route = await loadRoute();
      const jobId = await seedJobWithoutIntent();
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", jobId, "pi_1126", undefined, {
          amount: 10_500,
          currency: value,
        }),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0].join(" ")).toBe(
        `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1126 callback=succeeded`,
      );
    },
  );

  // #1400（#1340 验收后续）：succeeded 的兜底金额核对用 amount_received
  //（实收），不用 amount（授权额）。自动扣款时两者相等；以后改手动
  // capture 时会不同，所以用两者不同的事件端到端锁住。
  it("兜底 succeeded 的 amount 是 99_999、amount_received 是 10_500（与付款记录一致）：200、补写 intent、Job 转 open、账本按付款记录记 10_000 + 500，不发告警", async () => {
    const route = await loadRoute();
    const jobId = await seedJobWithoutIntent();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_1400", undefined, {
        amount: 99_999,
        amountReceived: 10_500,
        currency: "nzd",
      }),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBe("pi_1400");
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    expect(
      (await state.repo!.listLedgerEntries()).map((e) => [e.to, e.amount]),
    ).toEqual([
      [`SECURED:${jobId}`, 10_000],
      ["FEE", 500],
    ]);
    expect(alert).not.toHaveBeenCalled();
  });

  it.each([
    { label: "amount_received 是 99_999", amountReceived: 99_999 },
    // 只带 amount、不带 amount_received：按缺金额处理，不回落到 amount
    { label: "amount_received 缺失", amountReceived: undefined },
  ])(
    "兜底 succeeded 的 amount 是 10_500、但$label：200、不推进、不补写 intent、账本空、不发通知，只打一行 payment-fallback-mismatch",
    async ({ amountReceived }) => {
      const route = await loadRoute();
      const jobId = await seedJobWithoutIntent();
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", jobId, "pi_1400", undefined, {
          amount: 10_500,
          amountReceived,
          currency: "nzd",
        }),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
      expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expect(state.notifier?.items ?? []).toEqual([]);
      expect(alert.mock.calls).toEqual([
        [
          `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1400 callback=succeeded`,
        ],
      ]);
    },
  );

  // #1400（#1340 验收后续）：兜底关联（含 #1341 的失败后到账退款分支）
  // 时事件里的 Stripe Customer 要与付款记录上的一致，金额币种都对也不
  // 放行。路由把解析出的 customer 原样交给 Core，这一层不做判断。
  it.each([
    {
      label: "succeeded 兜底",
      type: "payment_intent.succeeded",
      refundBranch: false,
      jobStatus: "pendingPayment",
      callback: "succeeded",
    },
    {
      label: "failed 兜底",
      type: "payment_intent.payment_failed",
      refundBranch: false,
      jobStatus: "pendingPayment",
      callback: "failed",
    },
    {
      label: "gateway_error 的 paymentFailed 收到 succeeded（失败后到账退款分支）",
      type: "payment_intent.succeeded",
      refundBranch: true,
      jobStatus: "paymentFailed",
      callback: "succeeded",
    },
  ])(
    "$label：事件的 Stripe Customer 与付款记录上的不同 → 200、Job 状态不变、不补写 intent、不退款、不记账、不发通知，只打一行 payment-fallback-mismatch（callback=$callback）",
    async ({ type, refundBranch, jobStatus, callback }) => {
      // 两种形状都要先造数据再 loadRoute：退款分支的 seed 要先把网关放进
      // state，action 里拿到的才是同一个网关
      const jobId = refundBranch
        ? await seedJobFailedAfterGatewayError()
        : await seedJobWithoutIntent(SAVED_CUSTOMER);
      const route = await loadRoute();
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedEvent(
        intentEvent(
          type,
          jobId,
          refundBranch ? FAILED_THEN_PAID_INTENT : "pi_1400",
          "cus_other",
          CHARGED,
        ),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe(jobStatus);
      expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expect(notifiedNotifier().items).toEqual([]);
      expect(state.payments?.refunds).toEqual([]);
      // 整行精确相等：只有 jobId、intentId 与 callback，两边的 Customer 值不出现
      expect(alert.mock.calls).toEqual([
        [
          `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=${
            refundBranch ? FAILED_THEN_PAID_INTENT : "pi_1400"
          } callback=${callback}`,
        ],
      ]);
    },
  );

  it.each(allMaliciousStrings)(
    "兜底路径上的恶意 customer（$label）：200、Job 不动、账本空，一行 payment-fallback-mismatch 里不出现这段输入",
    async ({ value }) => {
      const jobId = await seedJobWithoutIntent(SAVED_CUSTOMER);
      const route = await loadRoute();
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", jobId, "pi_1400", value, CHARGED),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
      expect(alert.mock.calls).toEqual([
        [
          `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=pi_1400 callback=succeeded`,
        ],
      ]);
    },
  );

  it.each([
    ["payment_intent.succeeded"],
    ["payment_intent.payment_failed"],
  ])(
    "付款记录已有别的 intent：$type 事件的金额币种都对也不兜底，仍是一行 payment-intent-mismatch，Job 不动、账本空",
    async (type) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob("pi_860");
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedEvent(
        intentEvent(type, jobId, "pi_other", "cus_x", CHARGED),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBe("pi_860");
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0].join(" ")).toBe(
        `[ops-alert] payment-intent-mismatch jobId=${jobId} intentId=pi_other callback=${
          type === "payment_intent.succeeded" ? "succeeded" : "failed"
        }`,
      );
    },
  );

  it("同一个兜底 succeeded 事件重放两次：两次都 200，账本仍只有两笔，不发告警", async () => {
    const route = await loadRoute();
    const jobId = await seedJobWithoutIntent();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_1126", undefined, CHARGED),
    );
    expect((await callAction(route, body, signature)).status).toBe(200);
    const replay = await callAction(route, body, signature);

    expect(replay.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
    expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBe(
      "pi_1126",
    );
    expect(alert).not.toHaveBeenCalled();
  });

  it("同一个兜底 failed 事件重放两次：两次都 200，Job 仍 paymentFailed、账本空，jobPaymentFailed 通知只发一次，不发告警", async () => {
    const route = await loadRoute();
    const jobId = await seedJobWithoutIntent(SAVED_CUSTOMER);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.payment_failed", jobId, "pi_1126", "cus_x", CHARGED),
    );
    expect((await callAction(route, body, signature)).status).toBe(200);
    const replay = await callAction(route, body, signature);

    expect(replay.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    // 恰好一条：重放不重复通知
    expect(notifiedNotifier().items).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });
});

/** Top-up 补付的意图 id（setTopUpPaymentIntent 补写、事件带回的要一致）。 */
const TOP_UP_INTENT = "pi_topup_1987";

/** seedOpenJobWithTopUp 的 Top-up 三项合计：amount 2_000 + fee 100（paymentFee 0）。 */
const TOP_UP_CHARGED = { amount: 2_100, currency: "nzd" };

/**
 * 造一张已付款 open 的 Job（price 10_000，首次付款两笔分录在账上）
 * 加一笔 pending 的 Price Change Top-up（newPrice 12_000 = 10_000 +
 * 2_000，fee 100，intent 已补写），返回各 id。
 */
async function seedOpenJobWithTopUp(): Promise<{
  jobId: string;
  topUpId: string;
}> {
  const job = await state.repo!.saveJobAwaitingPayment(
    awaitingPaymentJob("r1"),
    { price: 10_000, fee: 500 },
  );
  await state.repo!.settleJobPayment(job.id, "succeeded", [
    {
      at: new Date(),
      from: "REQUESTER:r1",
      to: `SECURED:${job.id}`,
      amount: 10_000,
      jobId: job.id,
      memo: "Secured Amount",
    },
    {
      at: new Date(),
      from: "REQUESTER:r1",
      to: "FEE",
      amount: 500,
      jobId: job.id,
      memo: "Service Fee",
    },
  ]);
  const topUp = await state.repo!.savePendingTopUp({
    jobId: job.id,
    kind: "price_change",
    newPrice: 12_000,
    amount: 2_000,
    fee: 100,
  });
  await state.repo!.setTopUpPaymentIntent(topUp.id, TOP_UP_INTENT);
  return { jobId: job.id, topUpId: topUp.id };
}

/**
 * seedOpenJobWithTopUp 之后让补付到账生效（#3782）：发一条带 topUpId 的
 * payment_intent.succeeded（路由分派 confirmTopUp），补付转 applied，返回
 * 生效时间 appliedAt（标 refunded 之后也不变，#3779）。
 */
async function seedAppliedTopUpJob(
  route: typeof import("./payments.stripe.webhook"),
): Promise<{ jobId: string; topUpId: string; appliedAt: Date }> {
  const seeded = await seedOpenJobWithTopUp();
  const { body, signature } = signedEvent(
    intentEvent(
      "payment_intent.succeeded",
      seeded.jobId,
      TOP_UP_INTENT,
      undefined,
      TOP_UP_CHARGED,
      seeded.topUpId,
    ),
  );
  expect((await callAction(route, body, signature)).status).toBe(200);
  const topUp = await state.repo!.getTopUp(seeded.topUpId);
  // 造数 precondition：补付确实生效了，且带生效时间
  assert(topUp?.status === "applied" && topUp.appliedAt !== undefined);
  return { ...seeded, appliedAt: topUp.appliedAt };
}

// Top-up 的分派（#1987，ADR 0018）：metadata 带 topUpId 的意图是 Top-up
// 的补付（#1986 解析带出），路由按它分派——succeeded 调 confirmTopUp，
// 不再落进首次付款的 confirmJobPayment（Top-up 的 intent 不在 Job 的
// 付款记录上，落进去只会误报 payment-intent-mismatch）；failed /
// canceled 直接忽略：Top-up 的钱没到账、Job 价格没变，作废由 Requester
// 放弃或 #1990 处理，不调 failJobPayment。
describe("POST /payments/stripe/webhook：带 topUpId 的事件分派到 Top-up（#1987）", () => {
  it("带 topUpId 的 succeeded：分派 confirmTopUp——Job 改价、追加两笔、Top-up applied，回 200，不打 payment-intent-mismatch", async () => {
    const route = await loadRoute();
    const { jobId, topUpId } = await seedOpenJobWithTopUp();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent(
        "payment_intent.succeeded",
        jobId,
        TOP_UP_INTENT,
        undefined,
        TOP_UP_CHARGED,
        topUpId,
      ),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.price).toBe(12_000);
    expect((await state.repo!.getTopUp(topUpId))?.status).toBe("applied");
    expect(
      (await state.repo!.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:r1", `SECURED:${jobId}`, 10_000, "Secured Amount"],
      ["REQUESTER:r1", "FEE", 500, "Service Fee"],
      ["REQUESTER:r1", `SECURED:${jobId}`, 2_000, "Secured Amount"],
      ["REQUESTER:r1", "FEE", 100, "Service Fee"],
    ]);
    // succeeded 路径同样不打 payment-intent-mismatch（票面要求）：
    expect(alert).not.toHaveBeenCalled();
  });

  it("同一 succeeded 事件重放两次：两次都 200，账本仍只多两笔（幂等靠 Top-up 状态条件转移）", async () => {
    const route = await loadRoute();
    const { jobId, topUpId } = await seedOpenJobWithTopUp();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent(
        "payment_intent.succeeded",
        jobId,
        TOP_UP_INTENT,
        undefined,
        TOP_UP_CHARGED,
        topUpId,
      ),
    );
    expect((await callAction(route, body, signature)).status).toBe(200);
    const replay = await callAction(route, body, signature);

    expect(replay.status).toBe(200);
    expect(await state.repo!.listLedgerEntries()).toHaveLength(4);
    expect((await state.repo!.getJob(jobId))?.price).toBe(12_000);
    expect((await state.repo!.getTopUp(topUpId))?.status).toBe("applied");
    expect(alert).not.toHaveBeenCalled();
  });

  it("带 topUpId 的 succeeded、网关退款失败：action 抛错（框架回 500，Stripe 重投），Top-up 状态不变、Job 价格与账本不动，打一行 topup-refund-error（只写错误名）；重投退款成功转 refunded、不再多打", async () => {
    state.payments ??= new FakePaymentGateway();
    const route = await loadRoute();
    const { jobId, topUpId } = await seedOpenJobWithTopUp();
    // void 到账让 Top-up 不能生效（refundTopUp 的触发条件之一）；网关里
    // 要有这笔已成功的 PI，重投才退得动（Fake 网关退款要求 PI succeeded）。
    expect(await state.repo!.voidTopUp(topUpId)).toBe(true);
    state.payments!.paymentIntents.push({
      id: TOP_UP_INTENT,
      jobId,
      amount: 2_100,
      status: "succeeded",
      clientSecret: null,
    });
    // 名字照 Stripe SDK 的错误类；message 里的细节不能进告警
    const failure = new Error("Request to Stripe timed out (sk_live_不进日志)");
    failure.name = "StripeConnectionError";
    state.payments!.failNextRefund(failure);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent(
        "payment_intent.succeeded",
        jobId,
        TOP_UP_INTENT,
        undefined,
        TOP_UP_CHARGED,
        topUpId,
      ),
    );
    await expect(callAction(route, body, signature)).rejects.toThrow(
      "Request to Stripe timed out",
    );

    // 网关抛错：没有退款生效，Top-up、Job、账本全不动
    expect(state.payments!.refunds).toEqual([]);
    expect((await state.repo!.getTopUp(topUpId))?.status).toBe("void");
    expect((await state.repo!.getJob(jobId))?.price).toBe(10_000);
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
    expect(alertLines(alert)).toEqual([
      `[ops-alert] topup-refund-error jobId=${jobId} topUpId=${topUpId} error=StripeConnectionError`,
    ]);

    // Stripe 重投同一个事件：退款成功、Top-up 转 refunded，Job 价格与
    // 账本仍不动，告警只打失败那一次
    const replay = await callAction(route, body, signature);

    expect(replay.status).toBe(200);
    expect(state.payments!.refunds).toHaveLength(1);
    expect((await state.repo!.getTopUp(topUpId))?.status).toBe("refunded");
    expect((await state.repo!.getJob(jobId))?.price).toBe(10_000);
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
    expect(alertLines(alert)).toEqual([
      `[ops-alert] topup-refund-error jobId=${jobId} topUpId=${topUpId} error=StripeConnectionError`,
    ]);
  });

  it("带 topUpId 的 succeeded、PI 对不上：回 200，打一行 topup-intent-mismatch，Top-up / Job / 账本不变", async () => {
    const route = await loadRoute();
    const { jobId, topUpId } = await seedOpenJobWithTopUp();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent(
        "payment_intent.succeeded",
        jobId,
        "pi_topup_other",
        undefined,
        undefined,
        topUpId,
      ),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect(alertLines(alert)).toEqual([
      `[ops-alert] topup-intent-mismatch topUpId=${topUpId} intentId=pi_topup_other`,
    ]);
    expect((await state.repo!.getJob(jobId))?.price).toBe(10_000);
    expect((await state.repo!.getTopUp(topUpId))?.status).toBe("pending");
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
  });

  it("带 topUpId 的 succeeded、intent 一致但金额差 1 分：回 200，打一行 topup-intent-mismatch，不退款——Top-up 仍 pending、Job 价格与账本不变（SYS-041）", async () => {
    const route = await loadRoute();
    const { jobId, topUpId } = await seedOpenJobWithTopUp();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent(
        "payment_intent.succeeded",
        jobId,
        TOP_UP_INTENT,
        undefined,
        { amount: TOP_UP_CHARGED.amount - 1, currency: "nzd" },
        topUpId,
      ),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    // 告警整行与 intent 不一致同一文案（只写 id，不写金额币种）
    expect(alertLines(alert)).toEqual([
      `[ops-alert] topup-intent-mismatch topUpId=${topUpId} intentId=${TOP_UP_INTENT}`,
    ]);
    expect((await state.repo!.getJob(jobId))?.price).toBe(10_000);
    expect((await state.repo!.getTopUp(topUpId))?.status).toBe("pending");
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
  });

  it("带 topUpId 的 succeeded、intent 一致且金额币种一致：照常生效——Job 改价、Top-up applied（SYS-041 正向对照）", async () => {
    const route = await loadRoute();
    const { jobId, topUpId } = await seedOpenJobWithTopUp();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent(
        "payment_intent.succeeded",
        jobId,
        TOP_UP_INTENT,
        undefined,
        TOP_UP_CHARGED,
        topUpId,
      ),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.price).toBe(12_000);
    expect((await state.repo!.getTopUp(topUpId))?.status).toBe("applied");
    expect(alert).not.toHaveBeenCalled();
  });

  it("带 topUpId 的 canceled：回 200，不调 failJobPayment——Job、付款记录、账本、Top-up 都不变，不打告警", async () => {
    const route = await loadRoute();
    const { jobId, topUpId } = await seedOpenJobWithTopUp();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent(
        "payment_intent.canceled",
        jobId,
        TOP_UP_INTENT,
        undefined,
        undefined,
        topUpId,
      ),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    const job = await state.repo!.getJob(jobId);
    expect(job?.status).toBe("open");
    expect(job?.price).toBe(10_000);
    const canceledPayment = await state.repo!.getJobPayment(jobId);
    expect(canceledPayment?.status).toBe("succeeded");
    // 不调 failJobPayment：原因码没写（#1987 回归，#3558）
    expect(canceledPayment).not.toHaveProperty("failureReason");
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
    expect((await state.repo!.getTopUp(topUpId))?.status).toBe("pending");
    // 不调 failJobPayment 的直接证据：failed 分支带 topUpId 时连
    // marketplace 都不会实例化（notifier 未建）；建了也一条通知都没有。
    expect(state.notifier?.items ?? []).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  });

  it("带 topUpId 的 payment_failed（离线、带 customer）：同样不调 failJobPayment，什么都不变、不打告警", async () => {
    const route = await loadRoute();
    const { jobId, topUpId } = await seedOpenJobWithTopUp();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedEvent(
      intentEvent(
        "payment_intent.payment_failed",
        jobId,
        TOP_UP_INTENT,
        "cus_x",
        undefined,
        topUpId,
      ),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    const job = await state.repo!.getJob(jobId);
    expect(job?.status).toBe("open");
    expect(job?.price).toBe(10_000);
    const payment = await state.repo!.getJobPayment(jobId);
    expect(payment?.status).toBe("succeeded");
    // 不调 failJobPayment：原因码没写（#1987 回归，#3558）
    expect(payment).not.toHaveProperty("failureReason");
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
    expect((await state.repo!.getTopUp(topUpId))?.status).toBe("pending");
    // 同上：break 在实例化 marketplace 之前。
    expect(state.notifier?.items ?? []).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  });
});

// #1126 拆 2/2（#523 决定 1 (c) 与决定 5）：离线扣款时网关抛错，Job 已记
// 成 paymentFailed（gateway_error），钱实际扣成了——succeeded 事件靠
// metadata.jobId 兜底找到本单后自动全额退款，Job 不恢复成可抢。
describe("POST /payments/stripe/webhook：失败后到账（gateway_error）自动全额退款（#1126 拆 2/2）", () => {
  /**
   * 兜底 succeeded 事件（带 customer：离线扣款的意图才有），验过签、可
   * 重复投递。charged 不设默认值：显式传 undefined 表示「事件不带金额
   * 币种」（设了默认值时 undefined 会被换成 CHARGED，测不到不带的情况）。
   */
  function signedSucceededEvent(
    jobId: string,
    charged: { amount?: unknown; currency?: unknown } | undefined,
  ) {
    return signedEvent(
      intentEvent(
        "payment_intent.succeeded",
        jobId,
        FAILED_THEN_PAID_INTENT,
        "cus_x",
        charged,
      ),
    );
  }

  it("gateway_error 的 paymentFailed 收到兜底 succeeded：200、补写 intent、网关收到一笔 price + fee 的退款（幂等键 pf-refund:<jobId>），Job 仍 paymentFailed、账本空、不发通知；只打一行 payment-failed-refunded，不打 payment-fallback-mismatch", async () => {
    const jobId = await seedJobFailedAfterGatewayError();
    const route = await loadRoute();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedSucceededEvent(jobId, CHARGED);
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect(state.payments!.refunds).toEqual([
      {
        paymentIntentId: FAILED_THEN_PAID_INTENT,
        amount: 10_500,
        idempotencyKey: `pf-refund:${jobId}`,
        // 没有分录的退款路径：ledgerEntryId 为 null（#1474）
        ledgerEntryId: null,
        reference: "refund-1",
      },
    ]);
    expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBe(
      FAILED_THEN_PAID_INTENT,
    );
    expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    // 发布失败时的 jobPaymentFailed 早已发过；这里不再通知任何人
    expect(notifiedNotifier().items).toEqual([]);
    // 恰好一次、整行精确相等：钱已自动退了，不再打「要人工退款」的
    // payment-fallback-mismatch；只写 jobId、intentId、reference，事件体
    // 里的 customer 不出现
    expect(alertLines(alert)).toEqual([
      `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${FAILED_THEN_PAID_INTENT} reference=refund-1`,
    ]);
  });

  it("同一个事件投递两次：两次都 200，网关只有一笔退款（两次带同一个幂等键），Job 仍 paymentFailed、账本空、不发通知", async () => {
    const jobId = await seedJobFailedAfterGatewayError();
    // 重投确实又调了一次网关：挡住第二笔退款的是幂等键，不是「第二次没进这一支」
    const refund = vi.spyOn(state.payments!, "refund");
    const route = await loadRoute();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedSucceededEvent(jobId, CHARGED);
    expect((await callAction(route, body, signature)).status).toBe(200);
    const replay = await callAction(route, body, signature);

    expect(replay.status).toBe(200);
    expect(refund).toHaveBeenCalledTimes(2);
    expect(
      refund.mock.calls.map(([input]) => input.idempotencyKey),
    ).toEqual([`pf-refund:${jobId}`, `pf-refund:${jobId}`]);
    expect(state.payments!.refunds).toHaveLength(1);
    expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expect(notifiedNotifier().items).toEqual([]);
    // 重投没有落进别的分支（乱序恢复、兜底不符）：两行与第一次完全相同
    expect(alertLines(alert)).toEqual([
      `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${FAILED_THEN_PAID_INTENT} reference=refund-1`,
      `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${FAILED_THEN_PAID_INTENT} reference=refund-1`,
    ]);
  });

  it.each([
    { label: "金额比 price + fee 少 1 分", charged: { amount: 10_499, currency: "nzd" } },
    { label: "币种是 aud", charged: { amount: 10_500, currency: "aud" } },
    { label: "事件不带金额币种", charged: undefined },
  ])(
    "gateway_error 但$label：不自动退款——200、Job 仍 paymentFailed、账本空、不补写 intent、不发通知，照旧只打一行 payment-fallback-mismatch（callback=succeeded）",
    async ({ charged }) => {
      const jobId = await seedJobFailedAfterGatewayError();
      const route = await loadRoute();
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const { body, signature } = signedSucceededEvent(jobId, charged);
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect(state.payments!.refunds).toEqual([]);
      expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBeUndefined();
      expect(notifiedNotifier().items).toEqual([]);
      expect(alertLines(alert)).toEqual([
        `[ops-alert] payment-fallback-mismatch jobId=${jobId} intentId=${FAILED_THEN_PAID_INTENT} callback=succeeded`,
      ]);
    },
  );

  it("退款时网关抛错：action 抛错（框架回 500，Stripe 重投），Job 仍 paymentFailed、账本空、不发通知，打一行 payment-failed-refund-error（只写错误名）；intent 已补写，重投成功后退一笔", async () => {
    const jobId = await seedJobFailedAfterGatewayError();
    // 名字照 Stripe SDK 的错误类；message 里的细节不能进日志
    const failure = new Error("Request to Stripe timed out (sk_live_不进日志)");
    failure.name = "StripeConnectionError";
    state.payments!.failNextRefund(failure);
    const route = await loadRoute();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedSucceededEvent(jobId, CHARGED);
    await expect(callAction(route, body, signature)).rejects.toThrow(
      "Request to Stripe timed out",
    );

    // 网关抛错：没有退款生效，钱还在平台手里，Job 不动
    expect(state.payments!.refunds).toEqual([]);
    expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expect(notifiedNotifier().items).toEqual([]);
    expect(alertLines(alert)).toEqual([
      `[ops-alert] payment-failed-refund-error jobId=${jobId} intentId=${FAILED_THEN_PAID_INTENT} error=StripeConnectionError`,
    ]);
    // 退款之前 intent 已补写：重投不必再补，靠 failureReason + 同一个
    // intent 仍命中自动退款
    expect((await state.repo!.getJobPayment(jobId))?.paymentIntentId).toBe(
      FAILED_THEN_PAID_INTENT,
    );

    // Stripe 重投，这次网关正常：退一笔，200
    const replay = await callAction(route, body, signature);

    expect(replay.status).toBe(200);
    expect(state.payments!.refunds).toEqual([
      {
        paymentIntentId: FAILED_THEN_PAID_INTENT,
        amount: 10_500,
        idempotencyKey: `pf-refund:${jobId}`,
        // 没有分录的退款路径：ledgerEntryId 为 null（#1474）
        ledgerEntryId: null,
        reference: "refund-1",
      },
    ]);
    expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expect(notifiedNotifier().items).toEqual([]);
    expect(alertLines(alert)).toEqual([
      `[ops-alert] payment-failed-refund-error jobId=${jobId} intentId=${FAILED_THEN_PAID_INTENT} error=StripeConnectionError`,
      `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${FAILED_THEN_PAID_INTENT} reference=refund-1`,
    ]);
  });

  it("网关以「已全额退款」拒绝（Stripe 幂等键 24 小时过期后的重投）：视为已退——200、网关没有新的退款，Job 仍 paymentFailed、账本空、不发通知，打一行 payment-failed-refunded（reference=already-refunded）", async () => {
    const jobId = await seedJobFailedAfterGatewayError();
    const route = await loadRoute();
    // 类用本文件顶层 import 的那一份：mock 里建 marketplace 的
    // createMarketplace 也是顶层 import 的，core 的 instanceof 认的是它
    // 那一份模块里的类；loadRoute 的 vi.resetModules() 之后重新 import
    // 到的是另一份，不认
    state.payments!.failNextRefund(new RefundAlreadyCompletedError());
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const { body, signature } = signedSucceededEvent(jobId, CHARGED);
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(200);
    expect(state.payments!.refunds).toEqual([]);
    expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expect(notifiedNotifier().items).toEqual([]);
    expect(alertLines(alert)).toEqual([
      `[ops-alert] payment-failed-refunded jobId=${jobId} intentId=${FAILED_THEN_PAID_INTENT} reference=already-refunded`,
    ]);
  });
});

describe("POST /payments/stripe/webhook：验签失败与配置缺失", () => {
  it("错签名（别的 secret 签）：400，Job 仍 pendingPayment、账本空，打一行 [ops-alert]", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    // 原来的 console.warn 已去掉（#1032），换成 [ops-alert] 的
    // console.error——阈值告警交给日志平台按前缀做。
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const body = JSON.stringify(intentEvent("payment_intent.succeeded", jobId));
    const signature = Stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret: "whsec_别人的密钥",
      timestamp: Math.floor(Date.now() / 1000),
    });
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(400);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expectSignatureAlert(alert, [
      signature,
      jobId,
      "pi_860",
      "payment_intent",
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("缺 stripe-signature 头：400，Job 仍 pendingPayment，打一行 [ops-alert]", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await callAction(
      route,
      JSON.stringify(intentEvent("payment_intent.succeeded", jobId)),
      null,
    );

    expect(response.status).toBe(400);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expectSignatureAlert(alert, [jobId, "pi_860", "payment_intent"]);
  });

  it("时间戳过期（超过默认 tolerance 300 秒）：400，Job 仍 pendingPayment，打一行 [ops-alert]", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const body = JSON.stringify(intentEvent("payment_intent.succeeded", jobId));
    const signature = Stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret: WEBHOOK_SECRET,
      timestamp: Math.floor(Date.now() / 1000) - 301,
    });
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(400);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expectSignatureAlert(alert, [
      signature,
      jobId,
      "pi_860",
      "payment_intent",
    ]);
  });

  it("STRIPE_WEBHOOK_SECRET 是空串：同样 503（不是 400），Job 仍 pendingPayment", async () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, CHARGED),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(503);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
  });

  it.each([
    { label: "尾部带换行", secret: `${WEBHOOK_SECRET}\n` },
    { label: "首尾带空格和 TAB", secret: ` \t${WEBHOOK_SECRET}\t ` },
    { label: "尾部带 CRLF", secret: `${WEBHOOK_SECRET}\r\n` },
  ])(
    "STRIPE_WEBHOOK_SECRET $label：用去掉空白的 secret 签名的请求照常验签通过，200 并推进",
    async ({ secret }) => {
      vi.stubEnv("STRIPE_WEBHOOK_SECRET", secret);
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob();

      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, CHARGED),
      );
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("open");
      expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
    },
  );

  it("STRIPE_WEBHOOK_SECRET 只有空白（空格、TAB、换行）：trim 后是空串，同样 503（不是 400）", async () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", " \t\n ");
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, CHARGED),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(503);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("请求体被篡改（签名对原体有效，发出去的是改过事件类型的体）：400，Job 仍 pendingPayment", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const { signature } = signedEvent(
      intentEvent("payment_intent.payment_failed", jobId),
    );
    const tampered = JSON.stringify(
      intentEvent("payment_intent.succeeded", jobId),
      null,
      2,
    );
    const response = await callAction(route, tampered, signature);

    expect(response.status).toBe(400);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });

  it("未配置 STRIPE_WEBHOOK_SECRET：503（不是 400），Job 仍 pendingPayment", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, "pi_860", undefined, CHARGED),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(503);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });
});

describe("POST /payments/stripe/webhook：BECS 延迟到账（#524，ADR 0010）", () => {
  it("扣款成功（succeeded）之前 Job 保持待付款、不可抢；processing 不推进；succeeded 后转 open、可以抢", async () => {
    const route = await loadRoute();
    const { marketplace, org, customer, serviceFee, job, paymentIntentId } =
      await publishBecsJobAsOrganization();
    const jobId = job.id;

    // 发布请求里不结算：BECS 到账慢，Job 留在待付款
    expect(job.status).toBe("pendingPayment");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    await expect(marketplace.grab("w1", jobId)).rejects.toThrow(
      /no longer open/,
    );
    expect(await state.repo!.listAssignments()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    const payment = await state.repo!.getJobPayment(jobId);
    expect(payment?.status).toBe("pending");
    // 扣的是组织绑好的 BECS 付款方式，意图停在 processing
    expect(payment?.customer).toEqual(customer);
    expect(
      await state.payments!.getPaymentIntent(paymentIntentId),
    ).toMatchObject({ status: "processing" });

    // processing：不是终态，Job 不动、不记账、不发通知
    const processing = signedEvent(
      intentEvent(
        "payment_intent.processing",
        jobId,
        paymentIntentId,
        customer.customerId,
      ),
    );
    expect((await callAction(route, processing.body, processing.signature)).status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    await expect(marketplace.grab("w1", jobId)).rejects.toThrow(
      /no longer open/,
    );
    expect(await state.repo!.listAssignments()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    expect(state.notifier?.items ?? []).toEqual([]);

    // succeeded：Job 才发布——转 open、按付款记录记两笔账、可以抢
    const succeeded = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, paymentIntentId, undefined, {
        amount: 10_000 + serviceFee,
        currency: "nzd",
      }),
    );
    expect((await callAction(route, succeeded.body, succeeded.signature)).status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    expect((await state.repo!.getJobPayment(jobId))?.status).toBe("succeeded");
    expect((await marketplace.listOpenJobs()).map((j) => j.id)).toEqual([jobId]);
    expect(
      (await state.repo!.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      [`REQUESTER:${org.id}`, `SECURED:${jobId}`, 10_000, "Secured Amount"],
      [`REQUESTER:${org.id}`, "FEE", serviceFee, "Service Fee"],
    ]);
    const assignment = await marketplace.grab("w1", jobId);
    expect(assignment.jobId).toBe(jobId);
    expect(assignment.status).toBe("grabbed");
  });

  it("扣款失败（带 customer 的 payment_failed）：Job 不发布（paymentFailed、不可抢）、账本不变，经办 Member 照收一条 jobPaymentFailed，两位管理员也各收一条，orgId 不收（#3428）", async () => {
    const route = await loadRoute();
    const { marketplace, org, customer, job, paymentIntentId } =
      await publishBecsJobAsOrganization();
    const jobId = job.id;

    const failed = signedEvent(
      intentEvent(
        "payment_intent.payment_failed",
        jobId,
        paymentIntentId,
        customer.customerId,
      ),
    );
    expect((await callAction(route, failed.body, failed.signature)).status).toBe(200);

    expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
    expect(await marketplace.listOpenJobs()).toEqual([]);
    await expect(marketplace.grab("w1", jobId)).rejects.toThrow(
      /no longer open/,
    );
    expect(await state.repo!.listAssignments()).toEqual([]);
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
    // webhook 路径不带 reason：kind 不变，收件人按 paymentRecipientsFor（#3428）
    expect(
      notifiedNotifier()
        .items.map((n) => ({ userId: n.userId, event: n.event }))
        .sort((a, b) => a.userId.localeCompare(b.userId)),
    ).toEqual([
      { userId: "admin2", event: { kind: "jobPaymentFailed", jobId } },
      { userId: "creator", event: { kind: "jobPaymentFailed", jobId } },
      { userId: "m1", event: { kind: "jobPaymentFailed", jobId } },
    ]);
    // 不发给 orgId 本身：先确认上面 3 条都发到了，这里的空数组才不是空过
    expect(notifiedNotifier().items).toHaveLength(3);
    expect(notifiedNotifier().items.filter((n) => n.userId === org.id)).toEqual(
      [],
    );
  });
});

describe("POST /payments/stripe/webhook：退款事件（#2130）", () => {
  const REFUND_INTENT = "pi_2130";
  /** 事件的 created（秒）：2027-01-10T08:00:00Z，与 mock 里 FakeClock 的起点一致。 */
  const CREATED = Date.UTC(2027, 0, 10, 8, 0, 0) / 1000;

  /** 一个退款事件体；fields 里的值原样进 data.object（不可信输入用例用它塞坏值）。 */
  function refundEvent(
    type: string,
    fields: {
      id?: unknown;
      paymentIntent?: unknown;
      amount?: unknown;
      status?: unknown;
      ledgerEntryId?: string;
      created?: number;
    } = {},
  ): Record<string, unknown> {
    const object: Record<string, unknown> = {
      object: "refund",
      id: "id" in fields ? fields.id : "re_manual_2130",
      payment_intent:
        "paymentIntent" in fields ? fields.paymentIntent : REFUND_INTENT,
      amount: "amount" in fields ? fields.amount : 3_000,
      status: "status" in fields ? fields.status : "succeeded",
      metadata:
        fields.ledgerEntryId === undefined
          ? {}
          : { ledgerEntryId: fields.ledgerEntryId },
    };
    return {
      id: "evt_2130",
      type,
      created: fields.created ?? CREATED,
      data: { object },
    };
  }

  /**
   * 造一张经 webhook 付款成功、转 open 的 Job（付款记录 10_000 + 500，
   * intent REFUND_INTENT 在 Fake 网关里已 succeeded），返回 jobId。
   * 必须在 loadRoute 之后、别的 action 调用之前调：先把 state.payments
   * 赋值，action 和派发规则拿到的才是同一个网关。
   */
  async function seedPaidJob(
    route: typeof import("./payments.stripe.webhook"),
  ): Promise<string> {
    state.payments ??= new FakePaymentGateway();
    const jobId = await seedAwaitingPaymentJob(REFUND_INTENT);
    state.payments.paymentIntents.push({
      id: REFUND_INTENT,
      jobId,
      amount: 10_500,
      status: "succeeded",
      clientSecret: null,
    });
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId, REFUND_INTENT, undefined, CHARGED),
    );
    expect((await callAction(route, body, signature)).status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    return jobId;
  }

  function appendRefundEntry(jobId: string, amount: number) {
    return state.repo!.appendLedgerEntry({
      at: new Date("2027-01-10T08:00:00.000Z"),
      from: `SECURED:${jobId}`,
      to: "REQUESTER:r1",
      amount,
      jobId,
      memo: "Refund Secured Amount",
    });
  }

  async function post(
    route: typeof import("./payments.stripe.webhook"),
    event: Record<string, unknown>,
  ): Promise<Response> {
    const { body, signature } = signedEvent(event);
    return callAction(route, body, signature);
  }

  const dispatch = () =>
    refundDispatchRule({ repo: state.repo!, payments: state.payments! })(
      new Date("2027-01-10T09:00:00.000Z"),
    );
  // 带 notifier 的派发轮（#3963）：dispatch() 故意不传 notifier（传了会让
  // 别的用例多出轮末通知）；webhook 入口发送失败后的补发要经这个入口看
  const dispatchWithNotifier = () =>
    refundDispatchRule({
      repo: state.repo!,
      payments: state.payments!,
      notifier: state.notifier!,
    })(new Date("2027-01-10T09:00:00.000Z"));

  it("refund.created 不带 ledgerEntryId：200、按 external 落一条事件；之后同 Job 的退款分录按余额封顶，网关只调一次（验收标准 1）", async () => {
    const route = await loadRoute();
    const jobId = await seedPaidJob(route);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await post(route, refundEvent("refund.created"));

    expect(response.status).toBe(200);
    expect(await state.repo!.listGatewayRefundEvents()).toEqual([
      expect.objectContaining({
        refundId: "re_manual_2130",
        paymentIntentId: REFUND_INTENT,
        amount: 3_000,
        origin: "external",
        status: "succeeded",
      }),
    ]);
    expect(alert).not.toHaveBeenCalled();

    const entry = await appendRefundEntry(jobId, 10_000);
    const refundCalls = vi.spyOn(state.payments!, "refund");
    await dispatch();

    // 10_500 − 3_000 = 7_500；不计网关外退款的话会照 10_000 去退
    expect(
      refundCalls.mock.calls.map(([input]) => [
        input.paymentIntentId,
        input.idempotencyKey,
        input.amount,
      ]),
    ).toEqual([[REFUND_INTENT, entry.id, 7_500]]);
    expect(
      (await state.repo!.listGatewayRefundOutcomes([jobId])).shortfalls.map(
        (record) => [record.ledgerEntryId, record.shortfall],
      ),
    ).toEqual([[entry.id, 2_500]]);
  });

  it("平台退款收到 refund.failed：200、只告警一次（全文断言）；同一事件重放不再告警；随后 refund.updated canceled 也不告警；下一轮派发网关调用 0 次（验收标准 2）", async () => {
    const route = await loadRoute();
    const jobId = await seedPaidJob(route);
    const entry = await appendRefundEntry(jobId, 4_000);
    // Fake 网关的退款号是 refund-<n>，真实 Stripe 是 re_...：把派发
    // 拿到的退款号换成 re_ 形状，webhook 的退款号校验才放得过
    const payments = state.payments!;
    const realRefund = payments.refund.bind(payments);
    vi.spyOn(payments, "refund").mockImplementation(async (input) => {
      const { reference } = await realRefund(input);
      return { reference: `re_${reference.replace("-", "_")}` };
    });
    await dispatch();
    const [record] = await state.repo!.listGatewayRefunds();
    expect(record?.reference).toBe("re_refund_1");
    payments.failRefund("refund-1");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const failed = refundEvent("refund.failed", {
      id: "re_refund_1",
      amount: 4_000,
      status: "failed",
      ledgerEntryId: entry.id,
      created: CREATED + 60,
    });
    expect((await post(route, failed)).status).toBe(200);
    expect((await post(route, failed)).status).toBe(200);
    expect(
      (await post(
        route,
        refundEvent("refund.updated", {
          id: "re_refund_1",
          amount: 4_000,
          status: "canceled",
          ledgerEntryId: entry.id,
          created: CREATED + 120,
        }),
      )).status,
    ).toBe(200);

    expect(alertLines(alert)).toEqual([
      `[ops-alert] refund-failed refundId=re_refund_1 paymentIntentId=${REFUND_INTENT} origin=platform`,
    ]);
    expect(await state.repo!.listGatewayRefundEvents()).toEqual([
      expect.objectContaining({
        refundId: "re_refund_1",
        origin: "platform",
        // 终止状态之间不互相覆盖（#2129 的写入守卫）：仍是 failed
        status: "failed",
      }),
    ]);

    const refundCalls = vi.mocked(payments.refund);
    refundCalls.mockClear();
    await dispatch();
    expect(refundCalls).toHaveBeenCalledTimes(0);
  });

  it("平台退款 pending → succeeded（refund.updated）：200、给发单方补发恰好一条 jobRefunded；pending 当场与重放都不发（#2947 验收标准 1）", async () => {
    const route = await loadRoute();
    const jobId = await seedPaidJob(route);
    const entry = await appendRefundEntry(jobId, 4_000);
    // 直接落一条平台退款记录（派发发出的形状），webhook 事件按退款号路由回本单
    await state.repo!.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: REFUND_INTENT,
      amount: 4_000,
      reference: "re_direct_1",
    });
    const pending = refundEvent("refund.updated", {
      id: "re_direct_1",
      amount: 4_000,
      status: "pending",
      ledgerEntryId: entry.id,
      created: CREATED + 60,
    });
    expect((await post(route, pending)).status).toBe(200);
    // pending 当场不发（#2945 起派发也不发）
    expect(state.notifier!.items).toEqual([]);

    const succeeded = refundEvent("refund.updated", {
      id: "re_direct_1",
      amount: 4_000,
      status: "succeeded",
      ledgerEntryId: entry.id,
      created: CREATED + 120,
    });
    expect((await post(route, succeeded)).status).toBe(200);
    expect(
      state.notifier!.items.map((item) => ({
        userId: item.userId,
        event: item.event,
      })),
    ).toEqual([{ userId: "r1", event: { kind: "jobRefunded", jobId } }]);

    // 同一 succeeded 事件重放：webhook 仍 200，不重发
    expect((await post(route, succeeded)).status).toBe(200);
    expect(state.notifier!.items).toHaveLength(1);
  });

  // #3848（#3717 的已知缺口）：Stripe 后台手工退的款先到 pending，派发按
  // 余额封顶写下差额、轮末不发；之后 webhook 推来它的 succeeded，由路由
  // 的通知接线按同一套吸收判断补发
  it("网关外退款 pending → succeeded 且差额被全部吸收：都 200、给发单方补发恰好一条 jobRefunded；pending 当场与重放都不发（#3848）", async () => {
    const route = await loadRoute();
    const jobId = await seedPaidJob(route);
    // Stripe 后台手工退 30.00（不带 ledgerEntryId → external）：先到 pending
    const pending = refundEvent("refund.created", {
      status: "pending",
      created: CREATED + 60,
    });
    expect((await post(route, pending)).status).toBe(200);
    expect(state.notifier!.items).toEqual([]);

    // 派发按余额封顶：10_500 − 3_000 = 7_500，价格分录上写下 2_500 的差额
    const entry = await appendRefundEntry(jobId, 10_000);
    await dispatch();
    expect(
      (await state.repo!.listGatewayRefundOutcomes([jobId])).shortfalls.map(
        (record) => [record.ledgerEntryId, record.shortfall],
      ),
    ).toEqual([[entry.id, 2_500]]);

    const succeeded = refundEvent("refund.updated", {
      status: "succeeded",
      created: CREATED + 120,
    });
    expect((await post(route, succeeded)).status).toBe(200);
    expect(
      state.notifier!.items.map((item) => ({
        userId: item.userId,
        event: item.event,
      })),
    ).toEqual([{ userId: "r1", event: { kind: "jobRefunded", jobId } }]);

    // 同一 succeeded 事件重放：webhook 仍 200，不重发
    expect((await post(route, succeeded)).status).toBe(200);
    expect(state.notifier!.items).toHaveLength(1);
  });

  it("两笔网关外退款：第一笔确认 30.00 时差额 45.00 只被吸收一部分、不发；第二笔确认 20.00 补齐后才发一条（#3848）", async () => {
    const route = await loadRoute();
    const jobId = await seedPaidJob(route);
    // Stripe 后台手工退了两笔（30.00 与 20.00），先到的都是 pending
    const manual = [
      { id: "re_manual_3848_a", amount: 3_000 },
      { id: "re_manual_3848_b", amount: 2_000 },
    ];
    for (const { id, amount } of manual) {
      const pending = refundEvent("refund.created", {
        id,
        amount,
        status: "pending",
        created: CREATED + 60,
      });
      expect((await post(route, pending)).status).toBe(200);
    }
    // 派发按余额封顶：10_500 − 5_000 = 5_500，价格分录上写下 4_500 的差额
    const entry = await appendRefundEntry(jobId, 10_000);
    await dispatch();
    expect(
      (await state.repo!.listGatewayRefundOutcomes([jobId])).shortfalls.map(
        (record) => [record.ledgerEntryId, record.shortfall],
      ),
    ).toEqual([[entry.id, 4_500]]);
    expect(state.notifier!.items).toEqual([]);

    // 第一笔 30.00 确认：4_500 没吸收完，不发
    const [first, second] = manual;
    expect(
      (await post(route, refundEvent("refund.updated", {
        id: first.id,
        amount: first.amount,
        status: "succeeded",
        created: CREATED + 120,
      }))).status,
    ).toBe(200);
    expect(state.notifier!.items).toEqual([]);

    // 第二笔 20.00 确认：差额被吸收完，发一条
    expect(
      (await post(route, refundEvent("refund.updated", {
        id: second.id,
        amount: second.amount,
        status: "succeeded",
        created: CREATED + 180,
      }))).status,
    ).toBe(200);
    expect(
      state.notifier!.items.map((item) => ({
        userId: item.userId,
        event: item.event,
      })),
    ).toEqual([{ userId: "r1", event: { kind: "jobRefunded", jobId } }]);
  });

  it("网关外退款确认时通知发送失败：webhook 仍回 200、只打一行日志，占位标成失败，再跑一轮派发恰好补发一条、之后不重发（#3848，#3963）", async () => {
    const route = await loadRoute();
    const jobId = await seedPaidJob(route);
    await post(route, refundEvent("refund.created", {
      status: "pending",
      created: CREATED + 60,
    }));
    const entry = await appendRefundEntry(jobId, 10_000);
    await dispatch();
    vi.spyOn(state.notifier!, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await post(route, refundEvent("refund.updated", {
      status: "succeeded",
      created: CREATED + 120,
    }));

    expect(response.status).toBe(200);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${jobId}: TypeError`],
    ]);
    expect(state.notifier!.items).toEqual([]);
    // 占位标成失败：下一轮派发开头重新占回并重发
    expect(await state.repo!.listFailedJobRefundedNotices(10)).toEqual([
      { jobId, lastEntryId: entry.id },
    ]);

    // 再跑一轮派发（#3963）：开头把失败的占位重新占回并重发，发单方恰好
    // 收到一条；失败占位清空，日志不再增加（重发没有再失败）
    await dispatchWithNotifier();
    expect(
      state.notifier!.items.map((item) => ({
        userId: item.userId,
        event: item.event,
      })),
    ).toEqual([{ userId: "r1", event: { kind: "jobRefunded", jobId } }]);
    expect(await state.repo!.listFailedJobRefundedNotices(10)).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${jobId}: TypeError`],
    ]);
    // 又一轮：没有失败的占位了，不重发
    await dispatchWithNotifier();
    expect(state.notifier!.items).toHaveLength(1);
  });

  it("平台退款确认时通知发送失败：webhook 仍回 200、只打一行日志（完整文案），不叫 Stripe 重投；占位标成失败，再跑一轮派发恰好补发一条、之后不重发（#2947 验收标准 2，#3963 验收标准 1）", async () => {
    const route = await loadRoute();
    const jobId = await seedPaidJob(route);
    const entry = await appendRefundEntry(jobId, 4_000);
    await state.repo!.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: REFUND_INTENT,
      amount: 4_000,
      reference: "re_direct_1",
    });
    await post(route, refundEvent("refund.updated", {
      id: "re_direct_1",
      amount: 4_000,
      status: "pending",
      ledgerEntryId: entry.id,
      created: CREATED + 60,
    }));
    vi.spyOn(state.notifier!, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await post(route, refundEvent("refund.updated", {
      id: "re_direct_1",
      amount: 4_000,
      status: "succeeded",
      ledgerEntryId: entry.id,
      created: CREATED + 120,
    }));

    expect(response.status).toBe(200);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${jobId}: TypeError`],
    ]);
    expect(state.notifier!.items).toEqual([]);
    // 占位标成失败（#3962，#3963 验收标准 1）：下一轮派发开头重新占回并
    // 重发
    expect(await state.repo!.listFailedJobRefundedNotices(10)).toEqual([
      { jobId, lastEntryId: entry.id },
    ]);

    // 再跑一轮派发：开头把失败的占位重新占回并重发，发单方恰好收到一条；
    // 失败占位清空，日志不再增加（重发没有再失败）
    await dispatchWithNotifier();
    expect(
      state.notifier!.items.map((item) => ({
        userId: item.userId,
        event: item.event,
      })),
    ).toEqual([{ userId: "r1", event: { kind: "jobRefunded", jobId } }]);
    expect(await state.repo!.listFailedJobRefundedNotices(10)).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([
      [`notification jobRefunded ${jobId}: TypeError`],
    ]);
    // 又一轮：没有失败的占位了，不重发
    await dispatchWithNotifier();
    expect(state.notifier!.items).toHaveLength(1);
  });

  it("乱序：succeeded（t2）先到、failed（t1）后到：都 200，存的仍是 succeeded，不告警（验收标准 4）", async () => {
    const route = await loadRoute();
    await seedPaidJob(route);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    await post(route, refundEvent("refund.updated", { created: CREATED + 60 }));
    const response = await post(
      route,
      refundEvent("refund.failed", { status: "failed", created: CREATED }),
    );

    expect(response.status).toBe(200);
    expect(await state.repo!.listGatewayRefundEvents()).toEqual([
      expect.objectContaining({ refundId: "re_manual_2130", status: "succeeded" }),
    ]);
    expect(alert).not.toHaveBeenCalled();
  });

  // 解析层的逐类恶意输入在 stripe-webhook.test.ts；这里证明路由对
  // ignored 回 200、不写库、不告警
  it.each([
    ...[...nonStrings, ...emptyAndLong, ...controlChars].map((c) => ({
      label: `退款号 ${c.label}`,
      fields: { id: c.value },
    })),
    { label: "退款号不是 re_ 开头", fields: { id: "ch_123" } },
    { label: "payment_intent 是对象", fields: { paymentIntent: { id: REFUND_INTENT } } },
    { label: "金额 0", fields: { amount: 0 } },
    { label: "金额 -1", fields: { amount: -1 } },
    { label: "金额 1.5", fields: { amount: 1.5 } },
    { label: "金额字符串", fields: { amount: "3000" } },
    { label: "status 不认识", fields: { status: "reversed" } },
  ])("不可信事件体（$label）：200、不写事件、不告警（验收标准 3）", async ({ fields }) => {
    const route = await loadRoute();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await post(
      route,
      refundEvent("refund.failed", { status: "failed", ...fields }),
    );

    expect(response.status).toBe(200);
    expect(await state.repo!.listGatewayRefundEvents()).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  });

  // 退满的补付标 refunded（#3782，VAR-015 webhook 路径）：补付的 PI 上
  // 收到 succeeded 的退款事件、累计退满实收（2_100）时，路由把补付标成
  // refunded、退款号写这条退款的。Stripe 后台手工退的款不带 metadata，
  // 记为 external。
  function topUpRefundEvent(
    type: string,
    fields: { id?: string; amount?: number; status?: string; created?: number } = {},
  ): Record<string, unknown> {
    return refundEvent(type, {
      id: fields.id ?? "re_topup_3782",
      paymentIntent: TOP_UP_INTENT,
      amount: fields.amount ?? TOP_UP_CHARGED.amount,
      status: fields.status ?? "succeeded",
      created: CREATED + 60,
    });
  }

  // 仍是生效中的补付：状态、生效时间不变，没有退款凭据
  async function expectAppliedTopUp(topUpId: string, appliedAt: Date) {
    const topUp = await state.repo!.getTopUp(topUpId);
    expect(topUp).toMatchObject({ status: "applied", appliedAt });
    expect(topUp).not.toHaveProperty("refundReference");
  }

  it.each(["refund.created", "refund.updated"])(
    "补付的 PI 上全额网关外退款（%s，succeeded）：200，补付标成 refunded、refundReference 等于退款号、appliedAt 不变；事件按 external 落库，Job 价格与账本不动，不打告警（#3782 验收标准 1）",
    async (type) => {
      const route = await loadRoute();
      const { jobId, topUpId, appliedAt } = await seedAppliedTopUpJob(route);
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});
      const mark = vi.spyOn(state.repo!, "markTopUpRefunded");

      const response = await post(route, topUpRefundEvent(type));

      expect(response.status).toBe(200);
      expect(mark.mock.calls).toEqual([[topUpId, "re_topup_3782"]]);
      expect(await state.repo!.getTopUp(topUpId)).toMatchObject({
        status: "refunded",
        refundReference: "re_topup_3782",
        appliedAt,
      });
      expect(await state.repo!.listGatewayRefundEvents()).toEqual([
        expect.objectContaining({
          refundId: "re_topup_3782",
          paymentIntentId: TOP_UP_INTENT,
          amount: 2_100,
          origin: "external",
          status: "succeeded",
        }),
      ]);
      expect((await state.repo!.getJob(jobId))?.price).toBe(12_000);
      expect(await state.repo!.listLedgerEntries()).toHaveLength(4);
      expect(alert).not.toHaveBeenCalled();
    },
  );

  it("只退了一部分（2_000，实收 2_100）：200，补付保持 applied、没有退款凭据；余下 100 到账才标成 refunded，退款号是补满那一笔的（#3782 验收标准 1）", async () => {
    const route = await loadRoute();
    const { topUpId, appliedAt } = await seedAppliedTopUpJob(route);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(state.repo!, "markTopUpRefunded");

    expect(
      (await post(route, topUpRefundEvent("refund.created", { id: "re_topup_part_3782", amount: 2_000 })))
        .status,
    ).toBe(200);

    expect(mark).not.toHaveBeenCalled();
    await expectAppliedTopUp(topUpId, appliedAt);

    expect(
      (await post(route, topUpRefundEvent("refund.created", { id: "re_topup_rest_3782", amount: 100 })))
        .status,
    ).toBe(200);

    expect(mark.mock.calls).toEqual([[topUpId, "re_topup_rest_3782"]]);
    expect(await state.repo!.getTopUp(topUpId)).toMatchObject({
      status: "refunded",
      refundReference: "re_topup_rest_3782",
      appliedAt,
    });
    expect(alert).not.toHaveBeenCalled();
  });

  it("两笔网关外退款：第一笔 2_000 还是 pending、第二笔 100 同步 succeeded 补足实收时都 200、补付保持 applied、没有退款凭据（第一笔网关还没确认）；第一笔确认 succeeded 后才标成 refunded，退款号是它（#3947 验收标准 1）", async () => {
    const route = await loadRoute();
    const { topUpId, appliedAt } = await seedAppliedTopUpJob(route);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(state.repo!, "markTopUpRefunded");

    const first = (status: string, created: number) =>
      topUpRefundEvent("refund.updated", {
        id: "re_topup_first_3947",
        amount: 2_000,
        status,
        created,
      });
    expect((await post(route, first("pending", CREATED + 60))).status).toBe(200);
    expect(
      (await post(
        route,
        topUpRefundEvent("refund.created", { id: "re_topup_rest_3947", amount: 100 }),
      )).status,
    ).toBe(200);

    expect(mark).not.toHaveBeenCalled();
    await expectAppliedTopUp(topUpId, appliedAt);
    expect(
      (await state.repo!.listGatewayRefundEvents()).map((event) => [event.refundId, event.status]),
    ).toEqual([
      ["re_topup_first_3947", "pending"],
      ["re_topup_rest_3947", "succeeded"],
    ]);

    expect((await post(route, first("succeeded", CREATED + 120))).status).toBe(200);

    expect(mark.mock.calls).toEqual([[topUpId, "re_topup_first_3947"]]);
    expect(await state.repo!.getTopUp(topUpId)).toMatchObject({
      status: "refunded",
      refundReference: "re_topup_first_3947",
      appliedAt,
    });
    expect(await state.repo!.listGatewayRefundEvents()).toHaveLength(2);
    expect(alert).not.toHaveBeenCalled();
  });

  it.each([
    { status: "pending", alerts: [] },
    {
      status: "failed",
      // 首次转失败的告警是现有行为（#2130）
      alerts: [
        `[ops-alert] refund-failed refundId=re_topup_3782 paymentIntentId=${TOP_UP_INTENT} origin=external`,
      ],
    },
  ])(
    "事件状态是 $status：200，补付保持 applied、没有退款凭据（#3782 验收标准 1）",
    async ({ status, alerts }) => {
      const route = await loadRoute();
      const { topUpId, appliedAt } = await seedAppliedTopUpJob(route);
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});
      const mark = vi.spyOn(state.repo!, "markTopUpRefunded");

      const response = await post(
        route,
        topUpRefundEvent("refund.updated", { status }),
      );

      expect(response.status).toBe(200);
      expect(await state.repo!.listGatewayRefundEvents()).toEqual([
        expect.objectContaining({ status }),
      ]);
      expect(mark).not.toHaveBeenCalled();
      await expectAppliedTopUp(topUpId, appliedAt);
      expect(alertLines(alert)).toEqual(alerts);
    },
  );

  it("PI 不属于任何补付（首次付款那笔的退款）：200，不标、不报错，Job 上的补付保持 applied（#3782 验收标准 1）", async () => {
    const route = await loadRoute();
    const { topUpId, appliedAt } = await seedAppliedTopUpJob(route);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(state.repo!, "markTopUpRefunded");

    const response = await post(
      route,
      refundEvent("refund.updated", { paymentIntent: "pi_initial_3782" }),
    );

    expect(response.status).toBe(200);
    expect(await state.repo!.listGatewayRefundEvents()).toEqual([
      expect.objectContaining({ paymentIntentId: "pi_initial_3782" }),
    ]);
    expect(mark).not.toHaveBeenCalled();
    await expectAppliedTopUp(topUpId, appliedAt);
    expect(alert).not.toHaveBeenCalled();
  });

  it.each(["void", "pending"] as const)(
    "补付是 %s（没生效过）：它的 PI 上退满了也不标（#3782 验收标准 1）",
    async (status) => {
      const route = await loadRoute();
      const { topUpId } = await seedOpenJobWithTopUp();
      if (status === "void") {
        expect(await state.repo!.voidTopUp(topUpId)).toBe(true);
      }
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});
      const mark = vi.spyOn(state.repo!, "markTopUpRefunded");

      const response = await post(route, topUpRefundEvent("refund.updated"));

      expect(response.status).toBe(200);
      expect(mark).not.toHaveBeenCalled();
      const topUp = await state.repo!.getTopUp(topUpId);
      expect(topUp?.status).toBe(status);
      expect(topUp).not.toHaveProperty("refundReference");
      expect(alert).not.toHaveBeenCalled();
    },
  );

  it("同一事件重复到达：两次都 200，只标一次，退款号不被改写，事件仍只有一条（#3782 验收标准 1）", async () => {
    const route = await loadRoute();
    const { topUpId } = await seedAppliedTopUpJob(route);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(state.repo!, "markTopUpRefunded");
    const event = topUpRefundEvent("refund.updated");

    expect((await post(route, event)).status).toBe(200);
    expect((await post(route, event)).status).toBe(200);

    expect(mark.mock.calls).toEqual([[topUpId, "re_topup_3782"]]);
    expect(await state.repo!.getTopUp(topUpId)).toMatchObject({
      status: "refunded",
      refundReference: "re_topup_3782",
    });
    expect(await state.repo!.listGatewayRefundEvents()).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it("派发路径（#3781）已经标过：事件到达时不再标，退款号仍是派发写的那笔，不报错（#3782 验收标准 1）", async () => {
    const route = await loadRoute();
    const { topUpId } = await seedAppliedTopUpJob(route);
    expect(await state.repo!.markTopUpRefunded(topUpId, "re_dispatch_3781")).toBe(
      true,
    );
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(state.repo!, "markTopUpRefunded");

    const response = await post(route, topUpRefundEvent("refund.updated"));

    expect(response.status).toBe(200);
    expect(mark).not.toHaveBeenCalled();
    expect(await state.repo!.getTopUp(topUpId)).toMatchObject({
      status: "refunded",
      refundReference: "re_dispatch_3781",
    });
    expect(alert).not.toHaveBeenCalled();
  });

  it("标记抛错时通知已经发出：平台退款 pending → succeeded 的 webhook 因标记抛错而 action 抛错（框架回 500、Stripe 重投），jobRefunded 已发出一条；重投同一事件后补标成 refunded，不重发通知（#3947 验收标准 3）", async () => {
    const route = await loadRoute();
    const { jobId, topUpId, appliedAt } = await seedAppliedTopUpJob(route);
    const entry = await appendRefundEntry(jobId, 2_100);
    // 派发发出的形状：落库记录已在账上，webhook 事件按退款号路由回本单
    await state.repo!.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId,
      paymentIntentId: TOP_UP_INTENT,
      amount: 2_100,
      reference: "re_platform_3947",
    });
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const event = (status: string, created: number) =>
      refundEvent("refund.updated", {
        id: "re_platform_3947",
        paymentIntent: TOP_UP_INTENT,
        amount: 2_100,
        status,
        ledgerEntryId: entry.id,
        created,
      });
    expect((await post(route, event("pending", CREATED + 60))).status).toBe(200);
    expect(state.notifier!.items).toEqual([]);

    const markOriginal = state.repo!.markTopUpRefunded.bind(state.repo!);
    const mark = vi
      .spyOn(state.repo!, "markTopUpRefunded")
      .mockRejectedValue(new Error("db down"));
    const succeeded = event("succeeded", CREATED + 120);

    await expect(post(route, succeeded)).rejects.toThrow("db down");

    // 这次 webhook 回 500，但确认成功的通知已经发出
    expect(
      state.notifier!.items.map((item) => ({
        userId: item.userId,
        event: item.event,
      })),
    ).toEqual([{ userId: "r1", event: { kind: "jobRefunded", jobId } }]);
    await expectAppliedTopUp(topUpId, appliedAt);
    expect(await state.repo!.listGatewayRefundEvents()).toHaveLength(1);

    mark.mockImplementation(markOriginal);
    const replay = await post(route, succeeded);

    expect(replay.status).toBe(200);
    expect(await state.repo!.getTopUp(topUpId)).toMatchObject({
      status: "refunded",
      refundReference: "re_platform_3947",
      appliedAt,
    });
    expect(state.notifier!.items).toHaveLength(1);
    expect(await state.repo!.listGatewayRefundEvents()).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it("标记时数据库抛错：action 抛错（框架回 500，Stripe 重投），补付仍是 applied、事件已落库；重投同一事件后补标成 refunded，事件仍只有一条、不打告警（#3782 验收标准 1）", async () => {
    const route = await loadRoute();
    const { topUpId, appliedAt } = await seedAppliedTopUpJob(route);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const markOriginal = state.repo!.markTopUpRefunded.bind(state.repo!);
    const mark = vi
      .spyOn(state.repo!, "markTopUpRefunded")
      .mockRejectedValue(new Error("db down"));
    const event = topUpRefundEvent("refund.updated");

    await expect(post(route, event)).rejects.toThrow("db down");

    await expectAppliedTopUp(topUpId, appliedAt);
    expect(await state.repo!.listGatewayRefundEvents()).toHaveLength(1);

    mark.mockImplementation(markOriginal);
    const replay = await post(route, event);

    expect(replay.status).toBe(200);
    expect(await state.repo!.getTopUp(topUpId)).toMatchObject({
      status: "refunded",
      refundReference: "re_topup_3782",
      appliedAt,
    });
    expect(await state.repo!.listGatewayRefundEvents()).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });
});

// 签名合法但结构错误（#3304 RFD-002）：不是本服务的问题，回 400 让
// Stripe 停止重投，不冒成 500 触发重试风暴。与验签失败同级打一行
// ops-alert（key：stripe-webhook-malformed，runbook 有对应小节）；告警
// 行同样不许带事件体内容（体里可能有账单地址、邮箱，#860 Watch out）。
// 是事件对象但缺 data / data.object 的按 SYS-039 拍板口径 ignored 回
// 200，在下面的 describe。
describe("POST /payments/stripe/webhook：签名合法但结构错误（#3304 RFD-002）", () => {
  /** 同 expectSignatureAlert，key 换成 stripe-webhook-malformed。 */
  function expectMalformedAlert(alert: Mock, leaked: readonly string[]): void {
    expect(alert).toHaveBeenCalledTimes(1);
    const line = alert.mock.calls[0].join(" ");
    expect(line).toBe("[ops-alert] stripe-webhook-malformed");
    expect(line).not.toContain("\n");
    for (const piece of leaked) {
      expect(line).not.toContain(piece);
    }
  }

  /** 给任意原始字符串造合法签名（体是坏的不影响签名本身）。 */
  function signRaw(body: string): string {
    return Stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret: WEBHOOK_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
    });
  }

  it.each([
    {
      label: "体不是 JSON",
      body: "not-json{{",
      leaked: ["not-json"],
    },
    {
      label: "体为 JSON null",
      body: "null",
      leaked: [],
    },
    {
      label: "体为数组",
      body: "[]",
      leaked: [],
    },
    {
      label: "体为数字",
      body: "42",
      leaked: [],
    },
    {
      label: "体为字符串",
      body: '"evt_x"',
      leaked: ["evt_x"],
    },
  ])(
    "$label：400（不是 500），Job 仍 pendingPayment、账本空，打一行 [ops-alert] 且不带体内容",
    async ({ body, leaked }) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob();
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await callAction(route, body, signRaw(body));

      expect(response.status).toBe(400);
      expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expectMalformedAlert(alert, [...leaked, jobId, "pi_860"]);
    },
  );

  // SYS-039 拍板口径：是事件对象但缺 data / data.object 的按 ignored 回
  // 200——没有可推进的内容，回 400 只会让 Stripe 无意义地重投。
  it.each([
    {
      label: "事件壳没有 data",
      body: JSON.stringify({
        id: "evt_860",
        type: "payment_intent.succeeded",
        object: "event",
      }),
    },
    { label: "空对象 {}", body: "{}" },
    { label: "只有 type", body: JSON.stringify({ type: "x" }) },
    {
      label: "有 type 没 data",
      body: JSON.stringify({ type: "payment_intent.succeeded" }),
    },
    {
      label: "data 是字符串",
      body: JSON.stringify({
        id: "evt_860",
        type: "payment_intent.succeeded",
        data: "x",
      }),
    },
    {
      label: "data 是数组",
      body: JSON.stringify({
        id: "evt_860",
        type: "payment_intent.succeeded",
        data: [],
      }),
    },
  ])(
    "$label：200 ignored（不回 400），Job 仍 pendingPayment、账本空、不打告警",
    async ({ body }) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob();
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await callAction(route, body, signRaw(body));

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
      expect(alert).not.toHaveBeenCalled();
    },
  );
});
