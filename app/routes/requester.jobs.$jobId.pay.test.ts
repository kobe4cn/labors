// /requester/jobs/:jobId/pay 的 loader 契约（#1011，#520 拆）：个人
// Requester 的付款页，分 Job 价格、Service Fee、合计三行展示。门禁只有
// 该 Job 的 Requester 本人能过（Job 不存在、别人的单、Organization 名义
// 的单、非 Requester 角色一律同一个 404，不暴露 id 与状态）；门禁过了
// 才看状态——非 pendingPayment 与没有付款记录都 302 回 Job 详情，顺序
// 反了会让外人从跳转结果探出 Job 状态。金额取付款记录的 price / fee
// 快照（发布时按 Category 费率算好，#23 验收 3），不在本页重算。
// repository.server 换内存 fake，夹具复用 app/test/worker-routes.ts；
// 不调 marketplace（也就不 mock marketplace.server）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SERVICE_FEE_RATE, serviceFeeFor } from "../core/category";
import type { InMemoryRepository } from "../core/fakes";
import type { Route } from "./+types/requester.jobs.$jobId.pay";
import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedOrganization,
  seedWorkerRouteUsers,
  snapshotOfPreset,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());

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
    await workerRouteState.repo!.setJobPaymentIntent(job.id, "pi_1011");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const loaded = (await pay.loader(
      payLoaderArgs(job.id, { Cookie: cookie }),
    )) as {
      lang: string;
      jobPriceCents: number;
      serviceFeeCents: number;
    };

    expect(loaded.jobPriceCents).toBe(12_000);
    expect(loaded.serviceFeeCents).toBe(999);
    expect(serviceFeeFor(12_000, DEFAULT_SERVICE_FEE_RATE)).not.toBe(999);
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
