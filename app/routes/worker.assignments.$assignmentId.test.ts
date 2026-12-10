// /worker/assignments/:assignmentId 的 loader 契约（#235 最小详情）：未登录
// 302 到 /login、Requester 403；getAssignment 对所有登录用户开放、不校验
// 本人（#236），「不是本人的 Assignment」由本路由挡成 404，与不存在的 id
// 走同一个响应（不带该单内容）；本人打开显示工单标题（Assignment 上没有
// 标题，取 jobId 的 Job）、「已抢单」状态徽章与时间窗。mock 夹具见
// app/test/worker-routes.ts（写法源自 requester.jobs.$jobId.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.assignments.$assignmentId";
import {
  catchThrown,
  resetWorkerRouteState,
  seedOpenJob,
  seedWorkerRouteUsers,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

async function loadAssignment() {
  vi.resetModules();
  const { loader } = await import("./worker.assignments.$assignmentId");
  const { commitLogin } = await import("../auth/session.server");
  return { loader, commitLogin };
}

function assignmentLoaderArgs(
  assignmentId: string,
  headers: Record<string, string> = {},
): Route.LoaderArgs {
  return {
    request: new Request(`http://x/worker/assignments/${assignmentId}`, {
      headers,
    }),
    params: { assignmentId },
    context: {},
  } as Route.LoaderArgs;
}

/** worker-1 已抢走的单（直接走 repo.claimJob）：返回 {job, assignment}。 */
async function seedGrabbedAssignment() {
  const job = await seedOpenJob(workerRouteState.repo!);
  const assignment = await workerRouteState.repo!.claimJob(
    job.id,
    "worker-1",
    new Date("2027-01-10T09:00:00Z"),
  );
  expect(assignment).toBeDefined();
  return { job, assignment: assignment! };
}

describe("/worker/assignments/:assignmentId loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadAssignment();

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("a-1")),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/assignments/a-1"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("a-1", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });
});

describe("/worker/assignments/:assignmentId loader：本人的单", () => {
  it("显示工单标题（取自 Job）、grabbed 状态、Job 的时间窗", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(
      assignmentLoaderArgs(assignment.id, { Cookie: cookie }),
    )) as { title: string; status: string; timeWindowText: string };

    expect(result.title).toBe("Garden tidy-up");
    // 状态徽章的 key：common.status.grabbed（zh-CN「已抢单」）。
    expect(result.status).toBe("grabbed");
    // 新西兰本地时间（Pacific/Auckland，NZDT +13）：12 Jan 2027 9:00–11:00。
    expect(result.timeWindowText).toBe("12 Jan 2027, 9:00 am – 11:00 am");
  });
});

describe("/worker/assignments/:assignmentId loader：404", () => {
  it("不存在的 assignmentId：404", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs("nonexistent", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it("别的 Worker 的 Assignment：同样 404，响应不带该单内容", async () => {
    const { loader, commitLogin } = await loadAssignment();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const { assignment } = await seedGrabbedAssignment();
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const caught = await catchThrown(() =>
      loader(assignmentLoaderArgs(assignment.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
    // 404 是 data(null, ...)：整个抛出值序列化后都不该出现该单的内容。
    expect(JSON.stringify(caught)).not.toContain("Garden tidy-up");
    expect(JSON.stringify(caught)).not.toContain("Mow the lawn");
  });
});