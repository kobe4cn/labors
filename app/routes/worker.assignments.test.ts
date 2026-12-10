// /worker/assignments（Worker「我的工单」列表，#300）的 loader 契约：
// 未登录 302 到 /login、Requester / Operator 403（布局 loader 与页面
// loader 并行跑，本页必须自己挡，app/routes.ts 注释；页面与 .data 请求
// 都测）；只列本人的 Assignment 并按进行中 / 已完成分组，行字段逐个
// 下发（id / title / status，不带 evidence 里的照片 ref、备注与定位），
// 两组各自按 grabbedAt 倒序。mock 夹具见 app/test/worker-routes.ts，
// 状态推进走 marketplace 命令（grab → checkIn → evidence → accept）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.assignments";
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

/** 列表页 loader + 登录（worker.assignments 与 session.server 同一轮）。 */
async function loadAssignments() {
  vi.resetModules();
  const { loader } = await import("./worker.assignments");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerMarketplace } = await import("../core/marketplace.server");
  return { loader, commitLogin, marketplace: getServerMarketplace() };
}

function loaderArgs(headers: Record<string, string> = {}): Route.LoaderArgs {
  return {
    request: new Request("http://x/worker/assignments", { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** 一张 1×1 占位照片（Before Photo / 完工照片走真实校验路径）。 */
const PHOTO = new Uint8Array([1, 2, 3]);

/**
 * 一张走到 Accepted 的单（worker 抢 + 全程推进，requester 验收）：
 * 返回 Assignment id。
 */
async function seedAcceptedAssignment(
  marketplace: Awaited<ReturnType<typeof loadAssignments>>["marketplace"],
  title: string,
): Promise<string> {
  const job = await seedOpenJob(workerRouteState.repo!);
  await workerRouteState.repo!.updateJob({ ...job, title });
  const grabbed = await marketplace.grab("worker-1", job.id);
  const checkedIn = await marketplace.checkIn("worker-1", grabbed.id, {
    beforePhoto: PHOTO,
  });
  const submitted = await marketplace.submitCompletionEvidence(
    "worker-1",
    checkedIn.id,
    { photos: [PHOTO, PHOTO], note: { text: "All done", lang: "en" } },
  );
  const accepted = await marketplace.accept("requester-1", submitted.id);
  return accepted.id;
}

describe("/worker/assignments loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadAssignments();

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/assignments"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester / Operator 用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const args = {
        request: new Request("http://x/worker/assignments.data", {
          headers: { Cookie: cookie },
        }),
        params: {},
        context: {},
      } as Route.LoaderArgs;

      const caught = await catchThrown(() => loader(args));

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/worker/assignments loader：本人的分组列表", () => {
  it("worker-1：grabbed 在进行中、accepted 在已完成，行只有 id / title / status", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    const acceptedId = await seedAcceptedAssignment(
      marketplace,
      "House cleaning",
    );
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
      inProgress: Array<Record<string, unknown>>;
      completed: Array<Record<string, unknown>>;
    };

    expect(result.inProgress).toHaveLength(1);
    expect(result.inProgress[0].id).not.toBe(acceptedId);
    expect(result.inProgress[0].title).toBe("Garden tidy-up");
    expect(result.inProgress[0].status).toBe("grabbed");
    expect(Object.keys(result.inProgress[0]).sort()).toEqual([
      "id",
      "status",
      "title",
    ]);

    expect(result.completed).toHaveLength(1);
    expect(result.completed[0].id).toBe(acceptedId);
    expect(result.completed[0].title).toBe("House cleaning");
    expect(result.completed[0].status).toBe("accepted");
  });

  it("worker-2：看不到 worker-1 的单，两组都为空", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    await seedAcceptedAssignment(marketplace, "House cleaning");
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: unknown[];
      completed: unknown[];
    };

    expect(result.inProgress).toEqual([]);
    expect(result.completed).toEqual([]);
  });

  it("两组各自按 grabbedAt 倒序（最新抢的在最前）", async () => {
    const { loader, commitLogin, marketplace } = await loadAssignments();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // marketplace 的 clock 固定，改不了 grabbedAt：直接用 claimJob 指定
    // 抢单时刻，第一张先抢、第二张后抢，倒序后第二张在前。
    const first = await seedOpenJob(workerRouteState.repo!);
    const firstAssignment = await workerRouteState.repo!.claimJob(
      first.id,
      "worker-1",
      new Date("2027-01-10T09:00:00Z"),
    );
    const second = await seedOpenJob(workerRouteState.repo!);
    const secondAssignment = await workerRouteState.repo!.claimJob(
      second.id,
      "worker-1",
      new Date("2027-01-10T10:00:00Z"),
    );
    expect(firstAssignment).toBeDefined();
    expect(secondAssignment).toBeDefined();
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      inProgress: Array<{ id: string }>;
      completed: unknown[];
    };

    expect(result.inProgress.map((row) => row.id)).toEqual([
      secondAssignment!.id,
      firstAssignment!.id,
    ]);
    expect(result.completed).toEqual([]);
  });
});
