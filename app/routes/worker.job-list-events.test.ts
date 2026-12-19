// /worker/job-list-events 的 loader 契约（#2192，#1108 拆 2/5）：未登录
// 401（不是 requireRole 的 302 跳登录——接口给浏览器自动重连用，跳转页
// 面没有意义）、Requester 与 Operator（general / finance 各一次）403、
// Worker 200 且带 SSE 三件套响应头。页面请求与对应的 .data 请求都测——
// 两个入口走同一个 loader，但都会被单独挡住。夹具见 app/test/worker-routes.ts
//（写法源自 app/routes/worker.jobs.test.ts 的角色门禁）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.job-list-events";
import {
  catchThrown,
  resetWorkerRouteState,
  seedWorkerRouteUsers,
  workerRouteRepositoryModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", async () => ({
  ...(await workerRouteRepositoryModule()),
  // hub 建 LISTEN 要读连接串：这里给个假值，真连接被下面 pg-listener 的
  // 假监听器挡住，测试不连库。
  getDatabaseUrl: () => "postgres://example.invalid/db",
}));
// LISTEN 用假监听器：路由测试只管门禁与响应头，不测真连接（hub 的行为
// 在 app/realtime/job-list-events.server.test.ts）。
vi.mock("../db/pg-listener", () => ({
  createPgListener: () => ({ ready: Promise.resolve(), stop: async () => {} }),
}));

beforeEach(() => {
  resetWorkerRouteState();
});

/** 资源路由 + 登录（worker.job-list-events 与 session.server 同一轮 registry）。 */
async function loadEvents() {
  vi.resetModules();
  const { loader } = await import("./worker.job-list-events");
  const { commitLogin } = await import("../auth/session.server");
  return { loader, commitLogin };
}

function eventsLoaderArgs(
  headers: Record<string, string> = {},
  signal?: AbortSignal,
  /** .data 入口（single fetch）与页面入口走同一个 loader，URL 分开造。 */
  path = "/worker/job-list-events",
): Route.LoaderArgs {
  return {
    request: new Request(`http://x${path}`, { headers, signal }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

describe("/worker/job-list-events loader：门禁", () => {
  it.each(["/worker/job-list-events", "/worker/job-list-events.data"])(
    "未登录：%s 返回 401",
    async (path) => {
      const { loader } = await loadEvents();

      const caught = await catchThrown(() =>
        loader(eventsLoaderArgs({}, undefined, path)),
      );

      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(401);
    },
  );

  it.each(["/worker/job-list-events", "/worker/job-list-events.data"])(
    "Requester 登录：%s 返回 403",
    async (path) => {
      const { loader, commitLogin } = await loadEvents();
      await seedWorkerRouteUsers(workerRouteState.repo!);
      const cookie = await commitLogin(new Request("http://x/"), "requester-1");

      const caught = await catchThrown(() =>
        loader(eventsLoaderArgs({ Cookie: cookie }, undefined, path)),
      );

      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(403);
    },
  );

  it.each([
    ["general", "/worker/job-list-events"],
    ["general", "/worker/job-list-events.data"],
    ["finance", "/worker/job-list-events"],
    ["finance", "/worker/job-list-events.data"],
  ] as const)(
    "%s Operator 登录：%s 返回 403（两档权限都不放行）",
    async (operatorPermission, path) => {
      const { loader, commitLogin } = await loadEvents();
      const repo = workerRouteState.repo!;
      await seedWorkerRouteUsers(repo);
      // seedWorkerRouteUsers 只建财务档：general 档另建一个（手机号错开）。
      const id =
        operatorPermission === "finance" ? "operator-1" : "operator-general";
      if (id !== "operator-1") {
        await repo.createUser({
          id,
          phone: "+64210000006",
          role: "operator",
          operatorPermission,
        });
      }
      const cookie = await commitLogin(new Request("http://x/"), id);

      const caught = await catchThrown(() =>
        loader(eventsLoaderArgs({ Cookie: cookie }, undefined, path)),
      );

      expect(caught).toBeInstanceOf(Response);
      expect((caught as Response).status).toBe(403);
    },
  );
});

describe("/worker/job-list-events loader：Worker 的 SSE 响应", () => {
  it("Worker 登录：页面请求返回 200，Content-Type / Cache-Control / X-Accel-Buffering 三件套", async () => {
    const { loader, commitLogin } = await loadEvents();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");
    // 断言完状态码与响应头立刻 abort：不读流、不留挂起的连接。
    const controller = new AbortController();

    const response = (await loader(
      eventsLoaderArgs({ Cookie: cookie }, controller.signal),
    )) as Response;

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(response.headers.get("Cache-Control")).toBe(
      "no-cache, no-transform",
    );
    expect(response.headers.get("X-Accel-Buffering")).toBe("no");
    controller.abort();
  });

  it("Worker 登录：.data 请求返回 404，不建 SSE 连接（.data 是页面 loader 的取数入口，推流经 single fetch 序列化会挂到客户端超时）", async () => {
    const { loader, commitLogin } = await loadEvents();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      loader(
        eventsLoaderArgs(
          { Cookie: cookie },
          undefined,
          "/worker/job-list-events.data",
        ),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(404);
    // 挡在登记之前：hub 里不留连接（404 的请求不占推送名额）。
    const { getJobListHub } =
      await import("../realtime/job-list-events.server");
    expect(getJobListHub().connectionCount()).toBe(0);
  });
});
