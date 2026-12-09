// /requester/jobs 与 /requester 的 loader 契约（#142）：未登录 302 到
// /login?redirectTo=<原路径>，Worker 403，Requester 放行且只返回自己的行。
// repository.server 换成内存 fake（写法同 app/routes/lang.test.ts），
// 302 / 403 的断言写法照 app/auth/session.server.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/requester.jobs";
import type { Route as IndexRoute } from "./+types/requester.index";
import { InMemoryRepository } from "../core/fakes";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

async function loadRoutes() {
  vi.resetModules();
  const requesterJobs = await import("./requester.jobs");
  const requesterIndex = await import("./requester.index");
  const { commitLogin } = await import("../auth/session.server");
  return { requesterJobs, requesterIndex, commitLogin };
}

function getJobsLoaderArgs(
  headers: Record<string, string> = {},
): Route.LoaderArgs {
  return {
    request: new Request("http://x/requester/jobs", { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** 把 loader 抛出的重定向 / 403 捕下来，返回 {response, status, location}。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("/requester/jobs loader：角色门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Frequester%2Fjobs", async () => {
    const { requesterJobs } = await loadRoutes();

    const caught = await catchThrown(() =>
      requesterJobs.loader(getJobsLoaderArgs()),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Frequester%2Fjobs",
    );
  });

  it("Worker 登录：403，不读列表", async () => {
    const { requesterJobs, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      requesterJobs.loader(getJobsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { requesterJobs, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64210000004",
      role: "operator",
    });
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      requesterJobs.loader(getJobsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：loader 正常返回，只包含自己的 Job", async () => {
    const { requesterJobs, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "requester-2",
      phone: "+64210000009",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");
    const mine = await state.repo!.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Mow the lawn", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    await state.repo!.saveJob({
      requesterId: "requester-2",
      title: "Someone else's job",
      description: { text: "Not mine", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });

    const data = (await requesterJobs.loader(
      getJobsLoaderArgs({ Cookie: cookie }),
    )) as { rows: Array<{ id: string; title: string; jobPriceCents: number }> };

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.id).toBe(mine.id);
    expect(data.rows[0]!.title).toBe("Garden tidy-up");
    expect(data.rows[0]!.jobPriceCents).toBe(12000);
  });
});

describe("/requester loader：入口 302 到 /requester/jobs", () => {
  function getIndexLoaderArgs(
    headers: Record<string, string> = {},
  ): IndexRoute.LoaderArgs {
    return {
      request: new Request("http://x/requester", { headers }),
      params: {},
      context: {},
    } as IndexRoute.LoaderArgs;
  }

  it("未登录：302 到 /login?redirectTo=%2Frequester", async () => {
    const { requesterIndex } = await loadRoutes();

    const caught = await catchThrown(() =>
      requesterIndex.loader(getIndexLoaderArgs()),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Frequester",
    );
  });

  it("Requester 登录：302 到 /requester/jobs", async () => {
    const { requesterIndex, commitLogin } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    // 角色相符时 loader 正常返回 redirect() 的 Response（不抛出）。
    const response = (await requesterIndex.loader(
      getIndexLoaderArgs({ Cookie: cookie }),
    )) as Response;

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/requester/jobs");
  });
});
