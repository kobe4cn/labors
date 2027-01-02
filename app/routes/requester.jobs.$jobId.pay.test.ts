// /requester/jobs/:jobId/pay 的 loader 契约（#1011、#1012，#520 拆）：个人
// Requester 的付款页，分 Job 价格、Service Fee、合计三行展示。门禁只有
// 该 Job 的 Requester 本人能过（Job 不存在、别人的单、Organization 名义
// 的单、非 Requester 角色一律同一个 404，不暴露 id 与状态）；门禁过了
// 才看状态——非 pendingPayment、没有付款记录、付款记录不是 pending 或
// 还没补 intent id 都 302 回 Job 详情（#1011 审查追加：webhook 先到时
// 付款记录会先于 Job 推进，succeeded / failed 的单不能把 client secret
// 再发一遍），顺序反了会让外人从跳转结果探出 Job 状态。金额取付款记录
// 的 price / fee 快照（发布时按 Category 费率算好，#23 验收 3），不在本页
// 重算。收款开关关着（#1452）或没配 Stripe 公钥时不下发 client secret、
// 也不调网关（e2e 配的假 key 不能去请求 api.stripe.com），页面显示「暂时
// 无法付款」。
// repository.server / marketplace.server 换内存 fake，夹具复用
// app/test/worker-routes.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SERVICE_FEE_RATE, serviceFeeFor } from "../core/category";
import { InMemoryRepository } from "../core/fakes";
import type { Job, JobPaymentStatus, TopUp } from "../core/ports/job";
import type { Route } from "./+types/requester.jobs.$jobId.pay";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  atCheckInOpen,
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedOrganization,
  seedWorkerRouteUsers,
  snapshotOfPreset,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

/**
 * 只补一个测试口：改付款记录状态、不动 Job（真实流程里 webhook 推进
 * 付款记录与 Job 是一个事务，但乱序到达时付款记录可能先变——#1011 审查
 * 的场景）。写法同 app/auth/otp-service.test.ts 的 RaceWindowRepository。
 */
class PayRouteRepository extends InMemoryRepository {
  async setJobPaymentStatus(jobId: string, status: JobPaymentStatus): Promise<void> {
    const payment = this.jobPayments.get(jobId);
    if (payment !== undefined) {
      this.jobPayments.set(jobId, { ...payment, status });
    }
  }
}

/** 建一张 pendingPayment 的单并在 Fake 网关上建真实 intent，把 intent id
 * 补进付款记录（Fake 的 getPaymentIntent 查不到 id 会抛，#1012）。 */
async function seedAwaitingPaymentWithIntent(
  repo: InMemoryRepository,
  requesterId = "requester-1",
) {
  const job = await seedAwaitingPaymentJob(repo, requesterId);
  const intent = await workerRouteState.gateway!.createPaymentIntent({
    jobId: job.id,
    amount: 12_000,
  });
  await repo.setJobPaymentIntent(job.id, intent.id);
  return { job, intent };
}

async function loadPayRoute() {
  vi.resetModules();
  const pay = await import("./requester.jobs.$jobId.pay");
  const { commitLogin } = await import("../auth/session.server");
  return { pay, commitLogin };
}

function payLoaderArgs(
  jobId: string,
  headers: Record<string, string> = {},
  url = `http://x/requester/jobs/${jobId}/pay`,
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: { jobId },
    context: {},
  } as Route.LoaderArgs;
}

/**
 * 一张停在 pendingPayment 的 Job（ requesterId 默认 requester-1 个人发布）：
 * 先 saveJobAwaitingPayment 落 Job + pending 付款记录，再补 Payment Intent。
 * 不能走 marketplace.publishJob——worker-routes 的 mock 包了
 * withInstantPayment，Job 会直接变成 open（webhook 测试同理）。
 */
async function seedAwaitingPaymentJob(
  repo: InMemoryRepository,
  requesterId = "requester-1",
  fee: number = serviceFeeFor(12_000, DEFAULT_SERVICE_FEE_RATE),
  // 支付手续费（#2993）：快照口径，loader 必须原样下发、不重算。
  paymentFee: number = 0,
) {
  return repo.saveJobAwaitingPayment(
    {
      requesterId,
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12_000,
      timeWindow: {
        start: new Date("2027-01-11T20:00:00Z"),
        end: new Date("2027-01-11T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-10T08:00:00Z"),
      category: snapshotOfPreset("general-repair"),
    },
    // 费率用预置 general-repair 的初始费率（5% + $0.30）：$120 → $6.30，
    // 与 serviceFeeFor(DEFAULT_SERVICE_FEE_RATE) 一致，断言快照没被改动。
    { price: 12_000, fee, paymentFee },
  );
}

/** operator-2（普通运营 general）：seedWorkerRouteUsers 只建 operator-1
 * （finance），本页两档权限都要 404，general 的在用例里自己建。 */
async function seedGeneralOperator(): Promise<void> {
  await workerRouteState.repo!.createUser({
    id: "operator-2",
    phone: "+64210000005",
    role: "operator",
  });
}

/**
 * 以 marketplace.publishJob 发布一张已付款的 open 单（instantPayment 开着
 * 模拟 webhook 到账，账本记齐——changeJobPrice 对账本净额核账，没有分录
 * 的单直接拒绝）。requesterId 传 orgId 时以 Organization 名义发布
 *（ADR 0007）。
 */
async function publishPaidOpenJob(
  requesterId: string,
): Promise<Job> {
  workerRouteState.instantPayment = true;
  const { getServerMarketplace } = await import("../core/marketplace.server");
  return getServerMarketplace().publishJob({
    requesterId,
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: 12_000,
    categoryId: "general-repair",
    timeWindow: {
      start: new Date("2027-01-11T20:00:00Z"),
      end: new Date("2027-01-11T22:00:00Z"),
    },
    address: {
      street: "12 Main Street",
      suburb: "Mt Wellington",
      city: "Auckland",
      postcode: "1060",
    },
  });
}

/**
 * 造一笔 pending 的 Price Change Top-up（#2123）：发布上面那种已付款的
 * open 单，再关掉 instantPayment 加价——加价只记 pending 的 Top-up、不改
 * 价（#2041，ADR 0018），留下一笔待补付。
 */
async function seedPendingPriceChangeTopUp(
  options: { requesterId?: string; newPrice?: number } = {},
): Promise<{ job: Job; topUp: TopUp }> {
  const requesterId = options.requesterId ?? "requester-1";
  const job = await publishPaidOpenJob(requesterId);
  workerRouteState.instantPayment = false;
  const result = await (
    await import("../core/marketplace.server")
  ).getServerMarketplace().changeJobPrice(
    requesterId,
    job.id,
    options.newPrice ?? 15_000,
  );
  if (result.kind !== "topUpPending") {
    throw new Error(`expected topUpPending, got ${result.kind}`);
  }
  return { job, topUp: result.topUp };
}

/** 付款页带 ?topUp= 的 URL：值经 URLSearchParams 编码（控制字符、全角
 * 斜杠等原样放进去也不破 URL 本身）；suffix 是 ""（页面请求）或 ".data"。 */
function payTopUpUrl(jobId: string, topUpValue: string, suffix = ""): string {
  const url = new URL(`http://x/requester/jobs/${jobId}/pay${suffix}`);
  url.searchParams.set("topUp", topUpValue);
  return url.toString();
}

/** 签到定位（写法同详情页路由测试的同名夹具）：核对窗口内的固定坐标。 */
const CHECK_IN_LOCATION = {
  lat: -36.8485,
  lng: 174.7633,
  accuracyM: 25,
  capturedAt: new Date("2027-01-10T07:00:00Z"),
};

/** 测试照片统一带拍摄时间（#666）：取时钟当前时刻，一定在核对窗口内。 */
const withCapture = (data: Uint8Array | string) => ({
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: workerRouteState.clock!.now(),
});

/**
 * 造一笔 pending 的 Variation Top-up（#2186）：发布已付款的 open 单 →
 * Grab → Check-in → 提议 Variation，再关掉 instantPayment 批准——批准
 * 只记 pending 的 Top-up、建 PI（ADR 0018），Variation 仍 pending，Job
 * 停在 grabbed。approveVariation 走未包装的 marketplace（包装会立即
 * confirmTopUp 到账，造不出 pending）。
 */
async function seedPendingVariationTopUp(
  options: { requesterId?: string } = {},
): Promise<{
  job: Job;
  topUp: TopUp;
}> {
  await seedWorkerRouteUsers(workerRouteState.repo!);
  const job = await publishPaidOpenJob(options.requesterId ?? "requester-1");
  workerRouteState.instantPayment = false;
  // 开关关掉之后再取 marketplace：getServerMarketplace 每次按 state 现包，
  // 先取会拿到还包着即时到账的实例。
  const marketplace = (
    await import("../core/marketplace.server")
  ).getServerMarketplace();
  const grabbed = await marketplace.grab("worker-1", job.id);
  const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(new Uint8Array([1]))],
      location: CHECK_IN_LOCATION,
    }),
  );
  await marketplace.proposeVariation("worker-1", checkedIn.id, {
    amount: 2_500,
    note: { text: "Stairs", lang: "en" },
  });
  const result = await marketplace.approveVariation(
    options.requesterId ?? "requester-1",
    checkedIn.id,
  );
  if (result.kind !== "topUpPending") {
    throw new Error(`expected topUpPending, got ${result.kind}`);
  }
  // publishPaidOpenJob 返回的是发布时的快照（open）：Grab 后 Job 已是
  // grabbed，重读仓库里的最新状态。
  const stored = await workerRouteState.repo!.getJob(job.id);
  if (stored === undefined) {
    throw new Error(`job ${job.id} missing after seeding`);
  }
  return { job: stored, topUp: result.topUp };
}

beforeEach(() => {
  resetWorkerRouteState();
});

describe("/requester/jobs/:jobId/pay loader：本人", () => {
  it("返回付款记录的 price / fee / paymentFee 快照，不按当前费率重算", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 付款记录的 fee 故意和默认费率算出的 630 不同（模拟发布后 Category
    // 费率改过）：页面必须展示快照里的 999，而不是现算。支付手续费同口径
    //（#2993）：快照里的 888 原样下发。
    const job = await seedAwaitingPaymentJob(
      workerRouteState.repo!,
      "requester-1",
      999,
      888,
    );
    // intent id 必须是网关上真实存在的（#1012）：没配公钥时 loader 不调
    // 网关，这条用例不触网；配了公钥的用例见下一组。
    const intent = await workerRouteState.gateway!.createPaymentIntent({
      jobId: job.id,
      amount: 12_000,
    });
    await workerRouteState.repo!.setJobPaymentIntent(job.id, intent.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const loaded = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      lang: string;
      jobPriceCents: number;
      serviceFeeCents: number;
      paymentFeeCents: number;
      publishableKey?: string;
      clientSecret?: string;
    };

    expect(loaded.jobPriceCents).toBe(12_000);
    expect(loaded.serviceFeeCents).toBe(999);
    expect(loaded.paymentFeeCents).toBe(888);
    expect(serviceFeeFor(12_000, DEFAULT_SERVICE_FEE_RATE)).not.toBe(999);
    // 没配公钥：不下发付款要素（页面显示「暂时无法付款」）。
    expect(loaded.publishableKey).toBeUndefined();
    expect(loaded.clientSecret).toBeUndefined();
  });
});

describe("/requester/jobs/:jobId/pay loader：付款要素（#1012）", () => {
  it("配了公钥：下发 publishableKey 与网关返回的 clientSecret，returnUrl 是绝对地址", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_1012";
    const { job, intent } = await seedAwaitingPaymentWithIntent(
      workerRouteState.repo!,
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const loaded = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      publishableKey?: string;
      clientSecret?: string;
      returnUrl?: string;
      paymentsAvailable?: boolean;
      testPaymentMode?: boolean;
    };

    expect(loaded.publishableKey).toBe("pk_test_1012");
    expect(loaded.clientSecret).toBe(intent.clientSecret);
    // APP_ORIGIN 没配（dev / 测试）：回退到请求的 origin。末尾带 ?paid=1
    // （#1874）：详情页据此进入「付款确认中」的自动等待。
    expect(loaded.returnUrl).toBe(`http://x/requester/jobs/${job.id}?paid=1`);
    // Vitest 的 Fake 网关恒是测试模式（#1874）：付款页显示「测试支付」提示。
    expect(loaded.paymentsAvailable).toBe(true);
    expect(loaded.testPaymentMode).toBe(true);
  });

  it("配了 APP_ORIGIN：returnUrl 以它为本站来源，不带 .data 后缀", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_1012";
    const { job } = await seedAwaitingPaymentWithIntent(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    vi.stubEnv("APP_ORIGIN", "https://labors.example");

    try {
      const loaded = (await pay.loader(
        payLoaderArgs(
          job.id,
          { Cookie: cookie },
          `http://internal/requester/jobs/${job.id}/pay`,
        ),
      )) as { returnUrl?: string };

      expect(loaded.returnUrl).toBe(
        `https://labors.example/requester/jobs/${job.id}?paid=1`,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("收款可用但不是测试模式（生产 live 密钥）：testPaymentMode false（#1874）", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_live_1874";
    workerRouteState.paymentCollectionTestMode = false;
    const { job } = await seedAwaitingPaymentWithIntent(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const loaded = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }),
    )) as { paymentsAvailable?: boolean; testPaymentMode?: boolean };

    // 收款可用、不是测试模式：付款控件照常下发，但「测试支付」提示不显示。
    expect(loaded.paymentsAvailable).toBe(true);
    expect(loaded.testPaymentMode).toBe(false);
  });

  it("没配公钥：不调网关", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job } = await seedAwaitingPaymentWithIntent(workerRouteState.repo!);
    const spy = vi.spyOn(workerRouteState.gateway!, "getPaymentIntent");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const loaded = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }),
    )) as { clientSecret?: string };

    expect(spy).not.toHaveBeenCalled();
    expect(loaded.clientSecret).toBeUndefined();
  });

  it("收款开关关着（如 e2e 配了测试 key 但没放行）：配了公钥也不调网关，按不可付款显示（#1452）", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_1452";
    workerRouteState.paymentCollectionAvailable = false;
    const { job } = await seedAwaitingPaymentWithIntent(workerRouteState.repo!);
    const spy = vi.spyOn(workerRouteState.gateway!, "getPaymentIntent");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const loaded = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }),
    )) as unknown as Record<string, unknown>;

    expect(spy).toHaveBeenCalledTimes(0);
    // 和「没配公钥」同样的不可付款数据：金额照常，付款要素都不下发；
    // 收款关着时 testPaymentMode 一并是 false（#1874，提示不显示）。
    expect(loaded).toMatchObject({
      jobPriceCents: 12_000,
      paymentsAvailable: false,
      testPaymentMode: false,
      publishableKey: undefined,
      clientSecret: undefined,
      returnUrl: undefined,
    });
  });

  it("网关查不到 intent（网关故障 / dev 重启后 Fake 不认识历史单）：不 500，按不可付款显示", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_1012";
    const { job } = await seedAwaitingPaymentWithIntent(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    vi.spyOn(workerRouteState.gateway!, "getPaymentIntent").mockRejectedValue(
      new Error("gateway down"),
    );

    const loaded = await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }),
    ) as { publishableKey?: string; clientSecret?: string };

    // 网关故障降级为「暂时无法付款」，页面还能看到金额；不抛 500。
    expect(loaded.publishableKey).toBe("pk_test_1012");
    expect(loaded.clientSecret).toBeUndefined();
  });

  it("网关的 intent 没有 clientSecret（离线扣款形态）：同样不下发", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_1012";
    const job = await seedAwaitingPaymentJob(workerRouteState.repo!);
    // 离线扣款（带 customer）建的 intent clientSecret 是 null。
    const intent = await workerRouteState.gateway!.createPaymentIntent({
      jobId: job.id,
      amount: 12_000,
      customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
    });
    expect(intent.clientSecret).toBeNull();
    await workerRouteState.repo!.setJobPaymentIntent(job.id, intent.id);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const loaded = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }),
    )) as { clientSecret?: string };

    expect(loaded.clientSecret).toBeUndefined();
  });
});

describe("/requester/jobs/:jobId/pay loader：付款记录非 pending（302 回详情，#1011 审查）", () => {
  it.each([
    { status: "succeeded" as const, label: "succeeded（webhook 先到）" },
    { status: "failed" as const, label: "failed" },
  ])(
    "Job 还在 pendingPayment、付款记录已 $label：302 回详情，不下发 client secret",
    async ({ status }) => {
      const { pay, commitLogin } = await loadPayRoute();
      // 先换 repo 再种账号：登录与 Job 都要落在这份上。
      const repo = new PayRouteRepository();
      workerRouteState.repo = repo;
      await seedWorkerRouteUsers(repo);
      workerRouteState.stripePublishableKey = "pk_test_1012";
      const { job } = await seedAwaitingPaymentWithIntent(repo);
      // 只改付款记录、不动 Job：loader 必须靠付款记录挡，Job 的
      // pendingPayment 检查挡不住这种乱序。
      await repo.setJobPaymentStatus(job.id, status);
      const spy = vi.spyOn(workerRouteState.gateway!, "getPaymentIntent");
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const caught = await catchThrown(() =>
        pay.loader(payLoaderArgs(job.id, { Cookie: cookie })),
      );

      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(302);
      expect((caught as Response).headers.get("Location")).toBe(
        `/requester/jobs/${job.id}`,
      );
      expect(spy).not.toHaveBeenCalled();
    },
  );

  it("付款记录还是 pending 但没补 intent id：302 回详情", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_1012";
    const job = await seedAwaitingPaymentJob(workerRouteState.repo!);
    const spy = vi.spyOn(workerRouteState.gateway!, "getPaymentIntent");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      pay.loader(payLoaderArgs(job.id, { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(302);
    expect((caught as Response).headers.get("Location")).toBe(
      `/requester/jobs/${job.id}`,
    );
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("/requester/jobs/:jobId/pay loader：门禁（404）", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { pay } = await loadPayRoute();

    const caught = await catchThrown(() => pay.loader(payLoaderArgs("j-1")));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/requester/jobs/j-1/pay"),
    );
  });

  it.each([
    { id: "requester-2", label: "别的 Requester" },
    { id: "worker-1", label: "Worker" },
    { id: "operator-1", label: "Operator（财务）" },
    { id: "operator-2", label: "Operator（普通运营）" },
  ])("$label：页面请求 404，.data 请求同样 404，值里不含标题与金额", async ({ id }) => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    await seedGeneralOperator();
    const job = await seedAwaitingPaymentJob(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), id);

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(job.id, { Cookie: cookie }, `http://x/requester/jobs/${job.id}/pay${suffix}`),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      // 404 是 data(null, ...)：序列化后不该出现该单的标题或金额。
      expect(JSON.stringify(caught)).not.toContain("Garden tidy-up");
      expect(JSON.stringify(caught)).not.toContain("12000");
    }
  });

  it.each([
    { id: "requester-2", status: "open" as const },
    { id: "requester-2", status: "paymentFailed" as const },
    { id: "worker-1", status: "open" as const },
    { id: "operator-1", status: "paymentFailed" as const },
  ])(
    "$id 打开 requester-1 的 $status 单：仍是 404，不是 302（门禁先于状态跳转）",
    async ({ id, status }) => {
      const { pay, commitLogin } = await loadPayRoute();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      await workerRouteState.repo!.createUser({
        id: "requester-2",
        phone: "+64210000009",
        role: "requester",
      });
      const job = await seedOpenJob(workerRouteState.repo!, undefined, {
        status,
      });
      const cookie = await commitLogin(new Request("http://x/"), id);

      for (const suffix of ["", ".data"]) {
        const caught = await catchThrown(() =>
          pay.loader(
            payLoaderArgs(
              job.id,
              { Cookie: cookie },
              `http://x/requester/jobs/${job.id}/pay${suffix}`,
            ),
          ),
        );

        // 302 回详情会让外人从跳转结果探出这张单不在待付款。
        expect(caught).not.toBeInstanceOf(Response);
        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }
    },
  );

  it("不存在的 jobId：同样 404（jobs.id 是 text，任意字符串只是查不到）", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      pay.loader(payLoaderArgs("nonexistent", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it("Organization 名义的单对个人 Requester 是 404（requesterId 是 orgId，ADR 0007）", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const org = await seedOrganization(workerRouteState.repo!);
    const job = await seedAwaitingPaymentJob(workerRouteState.repo!, org.id);
    // requester-1 是该 Organization 的 admin Member，也必须 404：
    // 本页是个人付款页，Member 以 onBehalfOf 走 Organization 流程。
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      pay.loader(payLoaderArgs(job.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught)).not.toContain("Garden tidy-up");
  });
});

describe("/requester/jobs/:jobId/pay loader：状态与付款记录（302 回详情）", () => {
  it.each([
    { status: "open" as const, label: "open" },
    { status: "paymentFailed" as const, label: "paymentFailed" },
  ])("Job 是 $label：302 到 /requester/jobs/:jobId", async ({ status }) => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const job = await seedOpenJob(workerRouteState.repo!, undefined, {
      status,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      pay.loader(payLoaderArgs(job.id, { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
  });

  it("pendingPayment 但没有付款记录：同样 302 回详情", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 只落 Job、不落付款记录（saveJobAwaitingPayment 之外的路径）。
    const job = await seedOpenJob(workerRouteState.repo!, undefined, {
      status: "pendingPayment",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      pay.loader(payLoaderArgs(job.id, { Cookie: cookie })),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/requester/jobs/${job.id}`);
  });
});

describe("/requester/jobs/:jobId/pay loader：?topUp= 补付分支（#2123）", () => {
  it("pending 的 Top-up：分开下发差额与 Service Fee 差额，clientSecret 用这笔 Top-up 的 PI，returnUrl 回详情页不带 ?paid=1", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_2123";
    const { job, topUp } = await seedPendingPriceChangeTopUp();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const loaded = (await pay.loader(
      payLoaderArgs(
        job.id,
        { Cookie: cookie },
        payTopUpUrl(job.id, topUp.id),
      ),
    )) as {
      kind?: string;
      topUpAmountCents?: number;
      topUpFeeCents?: number;
      topUpPaymentFeeCents?: number;
      clientSecret?: string;
      returnUrl?: string;
    };

    // 分支标记 topUp，金额是这笔 Top-up 自己的 amount / fee / paymentFee
    //（ADR 0004 分开列；#2993 起支付手续费也下发）：$120 → $150 差额 $30，
    // Fee 按快照费率（5% + $0.30）差 $1.50，不是新价的整单 Service Fee
    // $7.80；支付手续费按基数（差额 + 对应 Service Fee）走全局 270/30。
    expect(loaded.kind).toBe("topUp");
    expect(topUp.amount).toBe(3_000);
    expect(topUp.fee).toBe(150);
    expect(topUp.paymentFee).toBe(115);
    expect(loaded.topUpAmountCents).toBe(3_000);
    expect(loaded.topUpFeeCents).toBe(150);
    expect(loaded.topUpPaymentFeeCents).toBe(115);
    // client secret 是这笔 Top-up 自己的 PI 的（不是首次付款那个 intent）。
    expect(topUp.paymentIntentId).toBeDefined();
    const intent = await workerRouteState.gateway!.getPaymentIntent(
      topUp.paymentIntentId!,
    );
    expect(loaded.clientSecret).toBe(intent.clientSecret);
    // 回详情页：不带 ?paid=1（那个轮询只认首次付款的 pendingPayment）。
    expect(loaded.returnUrl).toBe(`http://x/requester/jobs/${job.id}`);
  });

  it("配了 APP_ORIGIN：topUp 分支的 returnUrl 也以它为本站来源", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_2123";
    const { job, topUp } = await seedPendingPriceChangeTopUp();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    vi.stubEnv("APP_ORIGIN", "https://labors.example");

    try {
      const loaded = (await pay.loader(
        payLoaderArgs(
          job.id,
          { Cookie: cookie },
          payTopUpUrl(job.id, topUp.id),
        ),
      )) as { returnUrl?: string };

      expect(loaded.returnUrl).toBe(
        `https://labors.example/requester/jobs/${job.id}`,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("Organization 名义的单：admin Member 带 topUp 打开放行，不带 topUp 仍是首次付款的 404", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const org = await seedOrganization(workerRouteState.repo!);
    const { job, topUp } = await seedPendingPriceChangeTopUp(
      { requesterId: org.id },
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 不带 topUp：首次付款分支的门禁没放宽，个人 Member 也 404（原行为）。
    const initial = await catchThrown(() =>
      pay.loader(payLoaderArgs(job.id, { Cookie: cookie })),
    );
    expect((initial as { init?: ResponseInit }).init?.status).toBe(404);

    const loaded = (await pay.loader(
      payLoaderArgs(
        job.id,
        { Cookie: cookie },
        payTopUpUrl(job.id, topUp.id),
      ),
    )) as { kind?: string; topUpAmountCents?: number };
    expect(loaded.kind).toBe("topUp");
    expect(loaded.topUpAmountCents).toBe(3_000);
  });

  it.each([
    { id: "worker-1", label: "Worker" },
    { id: "operator-1", label: "Operator（财务）" },
    // 别的个人 Requester：单子不是他的，和 Worker / Operator 同一个 404。
    { id: "requester-2", label: "别的 Requester（个人单）" },
  ])("$label 带 topUp 打开别人的单：仍是 404，不是首次付款的 302", async ({ id }) => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // requester-2 不在默认名册里（手机号唯一约束，一个用例只建一次）。
    if (id === "requester-2") {
      await workerRouteState.repo!.createUser({
        id: "requester-2",
        phone: "+64210000009",
        role: "requester",
      });
    }
    // 默认是 requester-1 的个人单（Organization 单的对照在上面那条）。
    const { job, topUp } = await seedPendingPriceChangeTopUp();
    const cookie = await commitLogin(new Request("http://x/"), id);

    const caught = await catchThrown(() =>
      pay.loader(
        payLoaderArgs(job.id, { Cookie: cookie }, payTopUpUrl(job.id, topUp.id)),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it("非成员访问 Organization 单的 topUp：404，页面请求和 .data 请求一样", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(workerRouteState.repo!);
    const { job, topUp } = await seedPendingPriceChangeTopUp(
      { requesterId: org.id },
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, topUp.id, suffix),
          ),
        ),
      );

      // 几种 404 都一样（不泄露 Top-up 是否存在），也不是 302。
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
  });

  /**
   * Organization 单 + 一笔 pending 的 Price Change 补付 + 指定付款上限的
   * 普通 Member（#2352）：requester-1 是 admin（seedOrganization），
   * requester-2 加为 member；limitCents 传 undefined 表示未授权额度——
   * 授权只走 setOrganizationMemberPaymentLimit（add 会剥掉带进来的键）。
   * 夹具金额 $120 → $150：按快照费率（5% + $0.30）新总额
   * 15000 + 750 = 15750。
   */
  async function seedOrgPriceChangeTopUpWithMember(
    limitCents: number | undefined,
  ): Promise<{ job: Job; topUp: TopUp }> {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(workerRouteState.repo!);
    const { job, topUp } = await seedPendingPriceChangeTopUp({
      requesterId: org.id,
    });
    await workerRouteState.repo!.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    if (limitCents !== undefined) {
      await workerRouteState.repo!.setOrganizationMemberPaymentLimit(
        org.id,
        "requester-2",
        limitCents,
      );
    }
    return { job, topUp };
  }

  /** #2352 的门禁用例骨架：以 requester-2（requester-1 是 admin）打开
   * org 单的补付页，返回 loader 与登录 cookie（写法同上面各用例的顺序：
   * 先 loadPayRoute 再造数据）。 */
  async function setupMemberTopUpCase(
    limitCents: number | undefined,
  ): Promise<{
    pay: typeof import("./requester.jobs.$jobId.pay");
    commitLogin: typeof import("../auth/session.server").commitLogin;
    job: Job;
    topUp: TopUp;
    cookie: string;
  }> {
    const { pay, commitLogin } = await loadPayRoute();
    workerRouteState.stripePublishableKey = "pk_test_2352";
    const { job, topUp } = await seedOrgPriceChangeTopUpWithMember(limitCents);
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");
    return { pay, commitLogin, job, topUp, cookie };
  }

  it("未授权额度的普通 Member 打开 Organization 单的 Price Change 补付：404，页面请求和 .data 请求一样，网关 0 次调用", async () => {
    const { pay, job, topUp, cookie } = await setupMemberTopUpCase(undefined);
    const spy = vi.spyOn(workerRouteState.gateway!, "getPaymentIntent");

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, topUp.id, suffix),
          ),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
    // 门禁在读出 Top-up 之后、调网关之前：一次都不问，不下发付款要素。
    expect(spy).not.toHaveBeenCalled();
  });

  it("额度 16204 的普通 Member（比三项合计 16205 差 1 分，#2964）：同样 404，网关 0 次调用", async () => {
    const { pay, job, topUp, cookie } = await setupMemberTopUpCase(16_204);
    const spy = vi.spyOn(workerRouteState.gateway!, "getPaymentIntent");

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, topUp.id, suffix),
          ),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("额度 16205 的普通 Member（正好够「新价 + Service Fee + 支付手续费」三项合计，#2964）：照常下发这笔 Top-up 的付款要素", async () => {
    const { pay, job, topUp, cookie } = await setupMemberTopUpCase(16_205);

    const loaded = (await pay.loader(
      payLoaderArgs(
        job.id,
        { Cookie: cookie },
        payTopUpUrl(job.id, topUp.id),
      ),
    )) as { kind?: string; clientSecret?: string };

    expect(loaded.kind).toBe("topUp");
    // 要素真的下发了（不是按「暂时无法付款」空着过）：secret 是这笔
    // Top-up 自己 PI 的。
    expect(topUp.paymentIntentId).toBeDefined();
    const intent = await workerRouteState.gateway!.getPaymentIntent(
      topUp.paymentIntentId!,
    );
    expect(loaded.clientSecret).toBe(intent.clientSecret);
  });

  it("补付期间降过价的 stale Price Change 补付：未授权额度的普通 Member 仍 404（权限门在 stale 判断之前，不能从「已不能付款」探出补付存在；#2361 代理验收补充）", async () => {
    const { pay, job, topUp, cookie } = await setupMemberTopUpCase(undefined);
    if (topUp.kind !== "price_change") {
      throw new Error("expected a price_change top-up");
    }
    // 降价走 Core（不调网关），pending 的 Top-up 原样留着、变成 stale。
    const lowered = await (
      await import("../core/marketplace.server")
    )
      .getServerMarketplace()
      .changeJobPrice(job.requesterId, job.id, 11_000);
    expect(lowered.kind).not.toBe("topUpPending");
    const jobNow = await workerRouteState.repo!.getJob(job.id);
    expect(jobNow!.price + topUp.amount).not.toBe(topUp.newPrice);
    expect((await workerRouteState.repo!.getTopUp(topUp.id))?.status).toBe(
      "pending",
    );

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, topUp.id, suffix),
          ),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
  });

  it("Variation 补付：未授权额度的普通 Member 也能打开（Variation 不加额度门禁，ADR 0010）", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    workerRouteState.stripePublishableKey = "pk_test_2352";
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const org = await seedOrganization(workerRouteState.repo!);
    const { job, topUp } = await seedPendingVariationTopUp({
      requesterId: org.id,
    });
    await workerRouteState.repo!.addOrganizationMember({
      orgId: org.id,
      userId: "requester-2",
      role: "member",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-2");

    const loaded = (await pay.loader(
      payLoaderArgs(
        job.id,
        { Cookie: cookie },
        payTopUpUrl(job.id, topUp.id),
      ),
    )) as { kind?: string; topUpKind?: string; clientSecret?: string };

    expect(loaded.kind).toBe("topUp");
    expect(loaded.topUpKind).toBe("variation");
    expect(loaded.clientSecret).toBeDefined();
  });

  it("topUp 不属于这个 Job（另一张单的 pending Top-up）：404，页面请求和 .data 请求一样", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job } = await seedPendingPriceChangeTopUp();
    const other = await seedPendingPriceChangeTopUp();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, other.topUp.id, suffix),
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
  });

  it("Top-up 已 applied（到账即生效的夹具默认行为）：404，页面请求和 .data 请求一样", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // instantPayment 开着（publishPaidOpenJob 会打开）：加价立即到账，Top-up 转 applied。
    const job = await publishPaidOpenJob("requester-1");
    const { getServerMarketplace } = await import("../core/marketplace.server");
    const changed = await getServerMarketplace().changeJobPrice(
      "requester-1",
      job.id,
      15_000,
    );
    expect(changed.kind).toBe("changed");
    const applied = (await workerRouteState.repo!.getTopUpsByJobIds([job.id]))
      .get(job.id)
      ?.find((topUp) => topUp.status === "applied");
    expect(applied).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, applied!.id, suffix),
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
  });

  it("Top-up 已 void / 已 refunded：同样 404，页面请求和 .data 请求一样", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, topUp } = await seedPendingPriceChangeTopUp();
    const voided = await seedPendingPriceChangeTopUp();
    await workerRouteState.repo!.voidTopUp(voided.topUp.id);
    const refunded = await seedPendingPriceChangeTopUp();
    await workerRouteState.repo!.markTopUpRefunded(
      refunded.topUp.id,
      "re_test_2123",
    );
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 对照组：pending 的那笔照常放行——下面的 404 是「不是 pending」挡的，
    // 不是门禁别处失败造成的。
    const pendingLoaded = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }, payTopUpUrl(job.id, topUp.id)),
    )) as { kind?: string };
    expect(pendingLoaded.kind).toBe("topUp");

    for (const notPending of [voided.topUp, refunded.topUp]) {
      expect(notPending.jobId).not.toBe(job.id);
      for (const suffix of ["", ".data"]) {
        const caught = await catchThrown(() =>
          pay.loader(
            payLoaderArgs(
              notPending.jobId,
              { Cookie: cookie },
              payTopUpUrl(notPending.jobId, notPending.id, suffix),
            ),
          ),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }
    }
  });

  it("Job 已不是 open（pending 补付期间被 Grab）：404，页面请求和 .data 请求一样", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { job, topUp } = await seedPendingPriceChangeTopUp();
    // 补付没到账时被 Grab（仓库层直接 claim，不经 marketplace 校验）：
    // Job 转 grabbed，这笔 pending 的 Top-up 不再能生效。
    const claimed = await workerRouteState.repo!.claimJob(
      job.id,
      "worker-2",
      new Date("2027-01-10T09:00:00Z"),
    );
    expect(claimed).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, topUp.id, suffix),
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
  });

  it("pending 的 Top-up 还没补 PI id：404，页面请求和 .data 请求一样", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 直接落一笔没有 PI 的 pending（上次建 PI 前中断的形态，#1987）。
    const job = await seedOpenJob(workerRouteState.repo!);
    const topUp = await workerRouteState.repo!.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: 15_000,
      amount: 3_000,
      fee: 150,
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, topUp.id, suffix),
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
  });

  // topUp 是不可信输入（#2123 验收 3）：每类恶意用例一个 it.each，统一
  // String(value) 后放进查询串（null / undefined 不被当成「没带参数」），
  // 页面请求和 .data 请求都得 404。用 open 的单造：掉回首次付款分支会
  // 302（状态不是 pendingPayment），404 证明走的是补付分支的校验。
  it("几种 404 完全一样：applied、不属于本单、id 非法、非成员与首次付款门禁的 404 抛出物相等（#2136 代理验收补充）", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await workerRouteState.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    // applied：instantPayment 开着时加价立即到账。
    const appliedJob = await publishPaidOpenJob("requester-1");
    const { getServerMarketplace } = await import("../core/marketplace.server");
    await getServerMarketplace().changeJobPrice(
      "requester-1",
      appliedJob.id,
      15_000,
    );
    const applied = (
      await workerRouteState.repo!.getTopUpsByJobIds([appliedJob.id])
    )
      .get(appliedJob.id)
      ?.find((topUp) => topUp.status === "applied");
    expect(applied).toBeDefined();
    const { job, topUp } = await seedPendingPriceChangeTopUp();
    const org = await seedOrganization(workerRouteState.repo!);
    const orgPending = await seedPendingPriceChangeTopUp({
      requesterId: org.id,
    });
    // #2352：org 的普通 Member（未授权额度）走到付款权限门的 404 也要和
    // 其他门禁完全一样。
    await workerRouteState.repo!.createUser({
      id: "requester-3",
      phone: "+64210000010",
      role: "requester",
    });
    await workerRouteState.repo!.addOrganizationMember({
      orgId: org.id,
      userId: "requester-3",
      role: "member",
    });
    const own = await commitLogin(new Request("http://x/"), "requester-1");
    const stranger = await commitLogin(new Request("http://x/"), "requester-2");
    const unprivilegedMember = await commitLogin(
      new Request("http://x/"),
      "requester-3",
    );

    const reference = await catchThrown(() =>
      pay.loader(payLoaderArgs(job.id, { Cookie: stranger })),
    );
    expect((reference as { init?: ResponseInit }).init?.status).toBe(404);
    const cases: Array<[string, string, string]> = [
      [appliedJob.id, applied!.id, own],
      [appliedJob.id, topUp.id, own],
      [job.id, "not-a-uuid", own],
      [orgPending.job.id, orgPending.topUp.id, stranger],
      [orgPending.job.id, orgPending.topUp.id, unprivilegedMember],
    ];
    for (const [jobId, topUpId, cookie] of cases) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(jobId, { Cookie: cookie }, payTopUpUrl(jobId, topUpId)),
        ),
      );
      expect(caught).toEqual(reference);
    }
  });

  it("meta：补付分支用补付标题，首次付款与 404 用原标题（#2136 代理验收补充）", () => {
    return loadPayRoute().then(({ pay }) => {
      const title = (loaderData: unknown) =>
        pay.meta({ loaderData } as unknown as Route.MetaArgs);
      expect(title({ kind: "topUp", lang: "en" })).toEqual([
        { title: "Pay the top-up · Worko" },
      ]);
      expect(title({ kind: "initial", lang: "en" })).toEqual([
        { title: "Pay for this job · Worko" },
      ]);
      expect(title(undefined)).toEqual([
        { title: "Pay for this job · Worko" },
      ]);
    });
  });

  describe("topUp 参数的恶意输入（复用 app/test/malicious-inputs.ts）", () => {
    /** 一个值的页面请求与 .data 请求都得 404（不是首次付款分支的 302）。 */
    async function expectBoth404(
      pay: typeof import("./requester.jobs.$jobId.pay"),
      jobId: string,
      cookie: string,
      topUpValue: string,
    ): Promise<void> {
      for (const suffix of ["", ".data"]) {
        const caught = await catchThrown(() =>
          pay.loader(
            payLoaderArgs(
              jobId,
              { Cookie: cookie },
              payTopUpUrl(jobId, topUpValue, suffix),
            ),
          ),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }
    }

    it.each(controlChars)("$label：404，页面请求和 .data 请求一样", async ({ value }) => {
      const { pay, commitLogin } = await loadPayRoute();
      const job = await seedOpenJob(workerRouteState.repo!);
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      await expectBoth404(pay, job.id, cookie, value);
    });

    it.each(slashBackslash)("$label：404，页面请求和 .data 请求一样", async ({ value }) => {
      const { pay, commitLogin } = await loadPayRoute();
      const job = await seedOpenJob(workerRouteState.repo!);
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      await expectBoth404(pay, job.id, cookie, value);
    });

    it.each(protocolAndAt)("$label：404，页面请求和 .data 请求一样", async ({ value }) => {
      const { pay, commitLogin } = await loadPayRoute();
      const job = await seedOpenJob(workerRouteState.repo!);
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      await expectBoth404(pay, job.id, cookie, value);
    });

    it.each(nonAsciiLookalikes)("$label：404，页面请求和 .data 请求一样", async ({ value }) => {
      const { pay, commitLogin } = await loadPayRoute();
      const job = await seedOpenJob(workerRouteState.repo!);
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      await expectBoth404(pay, job.id, cookie, value);
    });

    it.each(emptyAndLong)("$label：404（空串也不是「没带参数」的 302），页面请求和 .data 请求一样", async ({ value }) => {
      const { pay, commitLogin } = await loadPayRoute();
      const job = await seedOpenJob(workerRouteState.repo!);
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      await expectBoth404(pay, job.id, cookie, value);
    });

    it.each(nonStrings)("$label（String(value) 后放进查询串）：404，页面请求和 .data 请求一样", async ({ value }) => {
      const { pay, commitLogin } = await loadPayRoute();
      const job = await seedOpenJob(workerRouteState.repo!);
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      await expectBoth404(pay, job.id, cookie, String(value));
    });

    // 重复键（验收 3「另加重复键 ?topUp=a&topUp=b」）：getAll 长度不为 1
    // 一律 404，连两个都是同一个合法 pending Top-up id 也不放行。用 open
    // 的单造，掉回首次付款分支会得 302，和 404 区分得开。
    it.each([
      { label: "?topUp=a&topUp=b", values: () => ["a", "b"] },
      {
        label: "?topUp=<合法 pending id>&topUp=<同一个 id>",
        values: (topUpId: string) => [topUpId, topUpId],
      },
    ])("重复键 $label：404，页面请求和 .data 请求一样", async ({ values }) => {
      const { pay, commitLogin } = await loadPayRoute();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const { job, topUp } = await seedPendingPriceChangeTopUp();
      expect(job.status).toBe("open");
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      for (const suffix of ["", ".data"]) {
        const url = new URL(`http://x/requester/jobs/${job.id}/pay${suffix}`);
        for (const value of values(topUp.id)) {
          url.searchParams.append("topUp", value);
        }
        const caught = await catchThrown(() =>
          pay.loader(payLoaderArgs(job.id, { Cookie: cookie }, url.toString())),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
      }
    });
  });
});

/**
 * topUp 分支的 Job 状态门禁按 Top-up 的 kind 分开（#2186 人的决定）：
 * price_change 沿用 #2123 的 open 门禁（上面「pending 补付期间被 Grab」
 * 那条锁的就是它）；variation 只存在于被 Grab 的 Assignment 上，履约
 * 期间 Job 一直是 grabbed，看 grabbed——cancelled、expired、completed
 * 等状态照旧 404。
 */
describe("/requester/jobs/:jobId/pay loader：?topUp= 补付分支的 Job 状态门禁（#2186）", () => {
  it("grabbed 的 Job 上 pending 的 Variation Top-up：下发付款要素，差额与 Service Fee 分开，clientSecret 用这笔 Top-up 的 PI", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    workerRouteState.stripePublishableKey = "pk_test_2186";
    const { job, topUp } = await seedPendingVariationTopUp();
    expect(job.status).toBe("grabbed");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const loaded = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }, payTopUpUrl(job.id, topUp.id)),
    )) as {
      kind?: string;
      topUpAmountCents?: number;
      topUpFeeCents?: number;
      topUpPaymentFeeCents?: number;
      clientSecret?: string;
      returnUrl?: string;
    };

    // 分支标记 topUp，金额是这笔 Top-up 自己的 amount / fee（ADR 0004
    // 分开列）：追加 $25，比例费率 5%（只收比例部分）→ Fee $1.25；支付
    // 手续费按基数（差额 + 对应 Service Fee）走全局 270/30（#2993）。
    expect(loaded.kind).toBe("topUp");
    expect(topUp.amount).toBe(2_500);
    expect(topUp.fee).toBe(125);
    expect(topUp.paymentFee).toBe(101);
    expect(loaded.topUpAmountCents).toBe(2_500);
    expect(loaded.topUpFeeCents).toBe(125);
    expect(loaded.topUpPaymentFeeCents).toBe(101);
    // client secret 是这笔 Top-up 自己的 PI 的。
    expect(topUp.paymentIntentId).toBeDefined();
    const intent = await workerRouteState.gateway!.getPaymentIntent(
      topUp.paymentIntentId!,
    );
    expect(loaded.clientSecret).toBe(intent.clientSecret);
    expect(loaded.returnUrl).toBe(`http://x/requester/jobs/${job.id}`);
  });

  it("同一笔 Variation Top-up 在 Job 取消后打开 ?topUp=：404，页面请求和 .data 请求一样", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    const { job, topUp } = await seedPendingVariationTopUp();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    // 对照组：取消前 pending 的那笔照常放行——下面的 404 是 cancelled
    // 挡的，不是门禁别处失败造成的。
    const before = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }, payTopUpUrl(job.id, topUp.id)),
    )) as { kind?: string };
    expect(before.kind).toBe("topUp");

    // Job 在履约中被取消（仓库层直接改状态，不经 marketplace 校验）：
    // pending 的 Variation Top-up 不能再付（到账 confirmTopUp 也会校验
    // 并全额退回）。
    await workerRouteState.repo!.updateJob({ ...job, status: "cancelled" });

    for (const suffix of ["", ".data"]) {
      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, topUp.id, suffix),
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    }
  });

  it.each(["open", "expired", "pendingPayment", "paymentFailed"] as const)(
    "Job 状态为 %s 时 pending 的 Variation Top-up 也 404：门禁只放行 grabbed（#2186 代理验收）",
    async (status) => {
      const { pay, commitLogin } = await loadPayRoute();
      const { job, topUp } = await seedPendingVariationTopUp();
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");
      await workerRouteState.repo!.updateJob({ ...job, status });

      const caught = await catchThrown(() =>
        pay.loader(
          payLoaderArgs(
            job.id,
            { Cookie: cookie },
            payTopUpUrl(job.id, topUp.id),
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    },
  );
});

/**
 * 付款页 topUp 分支的 PI 核对（#2125，#1988 拆 3/3）：Core 沿用旧 PI 时不
 * 检查状态，付款页是唯一防线。PI 已 canceled、PI 金额 ≠ 这笔 Top-up 的
 * amount + fee、或补付期间降过价（job.price + amount ≠ newPrice）时不下发
 * client secret（付款要素整体不下发，页面不渲染付款控件），标 topUpStale
 * 提示放弃后重新加价（#2280 起 loader 带出 topUpKind，页面按它区分
 * Price Change / Variation 的提示文案）；requires_payment_method（含付款
 * 失败带 declineCode）照常可重试。
 */
describe("/requester/jobs/:jobId/pay loader：?topUp= 的 PI 核对（#2125）", () => {
  type TopUpLoaded = {
    kind?: string;
    topUpKind?: string;
    topUpStale?: boolean;
    variationExpiredUnpaid?: boolean;
    topUpAmountCents?: number;
    topUpFeeCents?: number;
    publishableKey?: string;
    clientSecret?: string;
    returnUrl?: string;
  };

  async function loadTopUpPage(jobId: string, topUpId: string) {
    const { pay, commitLogin } = await loadPayRoute();
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    return (await pay.loader(
      payLoaderArgs(jobId, { Cookie: cookie }, payTopUpUrl(jobId, topUpId)),
    )) as TopUpLoaded;
  }

  async function seedWithKey() {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_2125";
    const seeded = await seedPendingPriceChangeTopUp();
    const intent = workerRouteState.gateway!.paymentIntents.find(
      (item) => item.id === seeded.topUp.paymentIntentId,
    );
    expect(intent).toBeDefined();
    return { ...seeded, intent: intent! };
  }

  function expectNotPayable(loaded: TopUpLoaded) {
    expect(loaded.kind).toBe("topUp");
    expect(loaded.topUpKind).toBe("price_change");
    expect(loaded.topUpStale).toBe(true);
    expect(loaded.clientSecret).toBeUndefined();
    expect(loaded.publishableKey).toBeUndefined();
    expect(loaded.returnUrl).toBeUndefined();
  }

  it("PI 正常（requires_payment_method、金额对得上）：照常下发 clientSecret，topUpStale false", async () => {
    const { job, topUp, intent } = await seedWithKey();
    expect(intent.status).toBe("requires_payment_method");
    // 金额是三项合计（#2964）：seed 走真实费率（270/30），paymentFee
    // = (3000 + 150) × 2.7% = 85.05 → 85 + 30 = 115，PI 3265。
    expect(topUp.paymentFee).toBe(115);
    expect(intent.amount).toBe(topUp.amount + topUp.fee + topUp.paymentFee);
    expect(intent.amount).toBe(3_265);

    const loaded = await loadTopUpPage(job.id, topUp.id);

    expect(loaded.topUpStale).toBe(false);
    expect(loaded.clientSecret).toBe(intent.clientSecret);
  });

  it("PI 金额等于 amount + fee、不含 paymentFee（#2964 上线前建的旧 PI）：不复用，标 topUpStale 不下发 clientSecret", async () => {
    const { job, topUp, intent } = await seedWithKey();
    // 把 PI 金额改回两项合计，模拟本功能上线前建出的旧 PI。
    intent.amount = topUp.amount + topUp.fee;
    expect(topUp.paymentFee).toBeGreaterThan(0);

    const loaded = await loadTopUpPage(job.id, topUp.id);

    expectNotPayable(loaded);
    // 金额仍按 Top-up 自己的三项展示，Requester 能看到是哪一笔。
    expect(loaded.topUpAmountCents).toBe(topUp.amount);
    expect(loaded.topUpFeeCents).toBe(topUp.fee);
  });

  it("PI 已 canceled：不下发 clientSecret，标 topUpStale", async () => {
    const { job, topUp } = await seedWithKey();
    const cancelled = await workerRouteState.gateway!.cancelPaymentIntent(
      topUp.paymentIntentId!,
    );
    expect(cancelled.outcome).toBe("canceled");

    expectNotPayable(await loadTopUpPage(job.id, topUp.id));
  });

  it("Variation 补付 PI 已 canceled：同样标 topUpStale，topUpKind 为 variation（#2280）", async () => {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_2125";
    const seeded = await seedPendingVariationTopUp();
    const intent = workerRouteState.gateway!.paymentIntents.find(
      (item) => item.id === seeded.topUp.paymentIntentId,
    );
    expect(intent).toBeDefined();
    const cancelled = await workerRouteState.gateway!.cancelPaymentIntent(
      seeded.topUp.paymentIntentId!,
    );
    expect(cancelled.outcome).toBe("canceled");

    const loaded = await loadTopUpPage(seeded.job.id, seeded.topUp.id);

    expect(loaded.kind).toBe("topUp");
    expect(loaded.topUpStale).toBe(true);
    expect(loaded.clientSecret).toBeUndefined();
    expect(loaded.publishableKey).toBeUndefined();
    expect(loaded.returnUrl).toBeUndefined();
    // 提示文案按这个 kind 区分（Variation 不再说重新加价），这里锁 loader
    // 确实带出了 variation。
    expect(loaded.topUpKind).toBe("variation");
    expect(loaded.topUpAmountCents).toBe(seeded.topUp.amount);
    expect(loaded.topUpFeeCents).toBe(seeded.topUp.fee);
    // #3894：PI 取消的原因不是到期未付款（这里 Variation 仍是 pending，
    // 是 void 规则取消 PI 的窗口），loader 带出 false，页面据此显示宽泛的
    // 「补付已失效」正文，而不是「已过期（未付款）」。
    expect(loaded.variationExpiredUnpaid).toBe(false);
  });

  it("Variation 已 expiredUnpaid 而补付仍 pending（到期推进已写状态、作废规则还没跑到的窗口）：标 topUpStale，variationExpiredUnpaid 为 true（#3894）", async () => {
    await seedWorkerRouteUsers(workerRouteState.repo!);
    workerRouteState.stripePublishableKey = "pk_test_2125";
    const seeded = await seedPendingVariationTopUp();
    if (seeded.topUp.kind !== "variation") {
      throw new Error("expected a variation top-up");
    }
    // 收窄后的快照存成局部常量：下面的回调里 seeded.topUp 的收窄会丢。
    const topUp = seeded.topUp;
    const cancelled = await workerRouteState.gateway!.cancelPaymentIntent(
      topUp.paymentIntentId!,
    );
    expect(cancelled.outcome).toBe("canceled");
    // 不经到期推进（跑了就会连 Top-up 一起作废，loader 直接 404）：照
    // autoRejectVariationDue 的落库形状把这条 pending 直接改成
    // expiredUnpaid，Top-up 原样留着 pending（写法同
    // worker.assignments.$assignmentId.test.ts 的 expireLastVariationUnpaid）。
    const current = await workerRouteState.repo!.getAssignment(
      topUp.assignmentId,
    );
    expect(current).toBeDefined();
    const variation = current!.variations[topUp.variationIndex]!;
    expect(variation.status).toBe("pending");
    const updated = await workerRouteState.repo!.transitionAssignment(
      {
        ...current!,
        variations: current!.variations.map((item, index) =>
          index === topUp.variationIndex
            ? { ...item, status: "expiredUnpaid" as const }
            : item,
        ),
      },
      {
        status: current!.status,
        rejections: current!.rejections.length,
        variations: current!.variations.length,
        variationPending: true,
        disputed: false,
      },
    );
    expect(updated).toBeDefined();
    const topUpNow = await workerRouteState.repo!.getTopUp(seeded.topUp.id);
    expect(topUpNow?.status).toBe("pending");

    const loaded = await loadTopUpPage(seeded.job.id, seeded.topUp.id);

    expect(loaded.kind).toBe("topUp");
    expect(loaded.topUpKind).toBe("variation");
    expect(loaded.topUpStale).toBe(true);
    // 只有 Variation 真的到期未付款才是 true：页面据此选「已过期（未付款）」。
    expect(loaded.variationExpiredUnpaid).toBe(true);
    expect(loaded.clientSecret).toBeUndefined();
    expect(loaded.publishableKey).toBeUndefined();
    expect(loaded.returnUrl).toBeUndefined();
  });

  it.each([
    { label: "少 1 分", delta: -1 },
    { label: "多 1 分", delta: 1 },
  ])(
    "PI 金额与三项合计对不上（$label）：不下发 clientSecret，标 topUpStale",
    async ({ delta }) => {
      const { job, topUp, intent } = await seedWithKey();
      intent.amount = topUp.amount + topUp.fee + topUp.paymentFee + delta;

      const loaded = await loadTopUpPage(job.id, topUp.id);

      expectNotPayable(loaded);
      // 金额仍按 Top-up 自己的 amount / fee 展示，Requester 能看到是哪一笔。
      expect(loaded.topUpAmountCents).toBe(topUp.amount);
      expect(loaded.topUpFeeCents).toBe(topUp.fee);
    },
  );

  it("补付分支网关查 PI 抛错：不下发 clientSecret，也不标 topUpStale（#2170 代理验收补充）", async () => {
    const { job, topUp } = await seedWithKey();
    vi.spyOn(workerRouteState.gateway!, "getPaymentIntent").mockRejectedValue(
      new Error("gateway down"),
    );

    const loaded = await loadTopUpPage(job.id, topUp.id);

    // 网关故障不是「这笔补付不能付」：退回「暂时无法付款」，不让 Requester
    // 去放弃一笔其实还能付的补付。
    expect(loaded.kind).toBe("topUp");
    expect(loaded.topUpStale).toBe(false);
    expect(loaded.clientSecret).toBeUndefined();
    expect(loaded.publishableKey).toBe("pk_test_2125");
  });

  it("付款失败后 requires_payment_method + declineCode：仍可用同一个 clientSecret 重试", async () => {
    const { job, topUp, intent } = await seedWithKey();
    intent.status = "requires_payment_method";
    intent.declineCode = "card_declined";

    const loaded = await loadTopUpPage(job.id, topUp.id);

    expect(loaded.topUpStale).toBe(false);
    expect(loaded.clientSecret).toBe(intent.clientSecret);
    expect(loaded.clientSecret).toEqual(expect.any(String));
  });

  it("加价 → 补付期间降价（job.price + amount ≠ newPrice）：不下发 clientSecret，标 topUpStale（#2294 AC3 确认用例）", async () => {
    const { job, topUp } = await seedWithKey();
    if (topUp.kind !== "price_change") {
      throw new Error("expected a price_change top-up");
    }
    // 降价走 Core（不调网关、直接改价），pending 的 Top-up 原样留着。
    const lowered = await (
      await import("../core/marketplace.server")
    )
      .getServerMarketplace()
      .changeJobPrice("requester-1", job.id, 11_000);
    expect(lowered.kind).not.toBe("topUpPending");
    const jobNow = await workerRouteState.repo!.getJob(job.id);
    expect(jobNow?.price).toBe(11_000);
    const topUpNow = await workerRouteState.repo!.getTopUp(topUp.id);
    expect(topUpNow?.status).toBe("pending");
    expect(jobNow!.price + topUp.amount).not.toBe(topUp.newPrice);

    expectNotPayable(await loadTopUpPage(job.id, topUp.id));
  });

  it("Job 已不是 open（补付期间被 Grab）：PI 正常也不下发 clientSecret（404）", async () => {
    const { job, topUp } = await seedWithKey();
    await workerRouteState.repo!.claimJob(
      job.id,
      "worker-2",
      new Date("2027-01-10T09:00:00Z"),
    );

    const caught = await catchThrown(() => loadTopUpPage(job.id, topUp.id));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    expect(JSON.stringify(caught ?? null)).not.toContain("secret");
  });
});
