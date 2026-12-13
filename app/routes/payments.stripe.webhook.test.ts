// /payments/stripe/webhook action 的契约测试（#860）：mock 掉
// marketplace.server（InMemoryRepository 组装、不包 withInstantPayment，
// Job 才会停在 pendingPayment 等 webhook 推进），签名用 SDK 的
// generateTestHeaderString 造，不需要 Stripe 密钥。写法照
// app/routes/requester.jobs.new.test.ts 与 app/routes/logout.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";

import type { Route } from "./+types/payments.stripe.webhook";
import { FakeClock, FakeNotifier, FakePaymentGateway, FakeSmsSender, InMemoryPhotoStore, InMemoryRepository } from "../core/fakes";
import { createMarketplace } from "../core/marketplace";
import type { NewJob } from "../core/ports";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  slashBackslash,
} from "../test/malicious-inputs";

const WEBHOOK_SECRET = "whsec_路由测试";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  clock: undefined as FakeClock | undefined,
}));

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  // 503 用例要证明「读不到 STRIPE_WEBHOOK_SECRET 就拒绝」，不能被本地
  // .env（开发者联调时写过 whsec_...）干扰：existsSync 一律当没有 .env。
  existsSync: () => false,
}));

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
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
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

/** 造一张停在 pendingPayment、付款记录带 intent 的 Job，返回 jobId。 */
async function seedAwaitingPaymentJob(
  paymentIntentId = "pi_860",
): Promise<string> {
  const job = await state.repo!.saveJobAwaitingPayment(
    awaitingPaymentJob("r1"),
    { price: 10_000, fee: 500 },
  );
  await state.repo!.setJobPaymentIntent(job.id, paymentIntentId);
  return job.id;
}

/** 一个 PaymentIntent 事件体（构造原始字节与签名用）。 */
function intentEvent(
  type: string,
  jobId: string,
  paymentIntentId = "pi_860",
): Record<string, unknown> {
  return {
    id: "evt_860",
    type,
    data: { object: { id: paymentIntentId, metadata: { jobId } } },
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

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.clock = undefined;
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /payments/stripe/webhook：验签通过的事件", () => {
  it("succeeded：Job 转 open、按付款记录记两笔账（Secured Amount + Service Fee）", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId),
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
      intentEvent("payment_intent.succeeded", jobId),
    );
    await callAction(route, body, signature);
    const replay = await callAction(route, body, signature);

    expect(replay.status).toBe(200);
    expect((await state.repo!.getJob(jobId))?.status).toBe("open");
    expect(await state.repo!.listLedgerEntries()).toHaveLength(2);
  });

  it.each(["payment_intent.payment_failed", "payment_intent.canceled"])(
    "%s：Job 转 paymentFailed、不记账",
    async (type) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob();

      const { body, signature } = signedEvent(intentEvent(type, jobId));
      const response = await callAction(route, body, signature);

      expect(response.status).toBe(200);
      expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");
      expect(await state.repo!.listLedgerEntries()).toEqual([]);
    },
  );

  it("乱序恢复（#519 决定 A）：failed 先到、succeeded 后到，Job 转回 open、记两笔账", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const failed = signedEvent(intentEvent("payment_intent.payment_failed", jobId));
    await callAction(route, failed.body, failed.signature);
    expect((await state.repo!.getJob(jobId))?.status).toBe("paymentFailed");

    const succeeded = signedEvent(
      intentEvent("payment_intent.succeeded", jobId),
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
    "%s 但 PaymentIntent 不是付款记录上的那个（pi_other）：200，Job 仍 pendingPayment、账本空",
    async (type) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob("pi_860");

      const { body, signature } = signedEvent(
        intentEvent(type, jobId, "pi_other"),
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
    "%s 推进时仓储出错：action 抛错（框架回 500，Stripe 重投），不吞成 200 或 400",
    async (type) => {
      const route = await loadRoute();
      const jobId = await seedAwaitingPaymentJob();
      vi.spyOn(state.repo!, "getJobPayment").mockRejectedValue(
        new Error("数据库连接断开"),
      );

      const { body, signature } = signedEvent(intentEvent(type, jobId));
      await expect(callAction(route, body, signature)).rejects.toThrow(
        "数据库连接断开",
      );
    },
  );
});

describe("POST /payments/stripe/webhook：验签失败与配置缺失", () => {
  it("错签名（别的 secret 签）：400，Job 仍 pendingPayment、账本空", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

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
  });

  it("缺 stripe-signature 头：400，Job 仍 pendingPayment", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const response = await callAction(
      route,
      JSON.stringify(intentEvent("payment_intent.succeeded", jobId)),
      null,
    );

    expect(response.status).toBe(400);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
  });

  it("时间戳过期（超过默认 tolerance 300 秒）：400，Job 仍 pendingPayment", async () => {
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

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
  });

  it("STRIPE_WEBHOOK_SECRET 是空串：同样 503（不是 400），Job 仍 pendingPayment", async () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    const route = await loadRoute();
    const jobId = await seedAwaitingPaymentJob();

    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", jobId),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(503);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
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
      intentEvent("payment_intent.succeeded", jobId),
    );
    const response = await callAction(route, body, signature);

    expect(response.status).toBe(503);
    expect((await state.repo!.getJob(jobId))?.status).toBe("pendingPayment");
    expect(await state.repo!.listLedgerEntries()).toEqual([]);
  });
});
