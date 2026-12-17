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
import type { JobPaymentStatus } from "../core/ports/job";
import type { Route } from "./+types/requester.jobs.$jobId.pay";
import {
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
    { price: 12_000, fee },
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

beforeEach(() => {
  resetWorkerRouteState();
});

describe("/requester/jobs/:jobId/pay loader：本人", () => {
  it("返回付款记录的 price / fee 快照，不按当前费率重算", async () => {
    const { pay, commitLogin } = await loadPayRoute();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 付款记录的 fee 故意和默认费率算出的 630 不同（模拟发布后 Category
    // 费率改过）：页面必须展示快照里的 999，而不是现算。
    const job = await seedAwaitingPaymentJob(
      workerRouteState.repo!,
      "requester-1",
      999,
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
      publishableKey?: string;
      clientSecret?: string;
    };

    expect(loaded.jobPriceCents).toBe(12_000);
    expect(loaded.serviceFeeCents).toBe(999);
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
    // （#1874）：详情页据此进入「正在确认付款」的自动等待。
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
    )) as Record<string, unknown>;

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
