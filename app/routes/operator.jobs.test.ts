// /operator/jobs 的 loader 契约（#839，运营人工核对 1a）：运营后台的
// 只读 Job 列表。两种权限的 Operator 都放行（ADR 0006：非资金功能不区分
// 档位），权限列空值 / 脏值也放行；未登录 302 到登录页、Worker /
// Requester 403（页面与 .data 请求都挡）。筛选与行拼装的规则在
// app/operator/job-rows.test.ts，这里只测路由接线：?status= 传进
// parseStatusFilter、行字段逐个下发。mock 写法照
// app/routes/operator.tiers.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.jobs";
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

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.jobs");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

const PAGE_URL = "http://x/operator/jobs";
const DATA_URL = "http://x/operator/jobs.data";

function loaderArgs(
  headers: Record<string, string> = {},
  url: string = PAGE_URL,
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** 把 loader 抛出的重定向 / 403 捕下来。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** 建一个非 Operator 账号并登录，返回 Cookie。 */
async function createUserAndLogin(
  id: string,
  phone: string,
  role: "worker" | "requester",
): Promise<string> {
  await state.repo!.createUser({ id, phone, role });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

/** 建一个 Operator 账号（权限按入参，undefined = 不设权限列）。 */
async function createOperator(
  id: string,
  phone: string,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id,
    phone,
    role: "operator",
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("/operator/jobs loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fjobs", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fjobs",
    );
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，未登录也要跳登录页。
  it("未登录用 .data 请求：302 到登录页", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({}, DATA_URL)),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
  });

  it("Worker 登录：403", async () => {
    const { route } = await loadRoute();
    const cookie = await createUserAndLogin(
      "worker-1",
      "+64210000002",
      "worker",
    );

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route } = await loadRoute();
    const cookie = await createUserAndLogin(
      "requester-1",
      "+64210000001",
      "requester",
    );

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { route } = await loadRoute();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const { commitLogin } = await import("../auth/session.server");

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(loaderArgs({ Cookie: cookie }, DATA_URL)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it("general Operator：放行，返回列表行", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([]);
  });

  it("finance Operator：同样放行（非资金功能不区分权限，ADR 0006）", async () => {
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([]);
  });

  // 权限列脏值：createUser 的 fail-closed 校验造不进，绕过它——建一个
  // 不带权限的 Operator 登录，再让 getUser 返回脏值（模拟库里已有的脏
  // 数据）。本页不传 permission，任何 Operator 都放行。
  it.each(
    [
      ["\"Finance\"（大小写不对）", "Finance"],
      ["\" finance \"（带空白）", " finance "],
      ["\"admin\"（非法值）", "admin"],
      ["null（空值）", null],
    ].flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )("权限列为 %s 的 Operator 请求 %s：放行，返回列表行", async (_label, url, permission) => {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-dirty", "+64219941098");
    const repo = state.repo!;
    const getUser = repo.getUser.bind(repo);
    vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
      const user = await getUser(id);
      return user === undefined
        ? user
        : { ...user, operatorPermission: permission as never };
    });

    const data = await route.loader(loaderArgs({ Cookie: cookie }, url));

    expect(data.rows).toEqual([]);
  });
});

describe("/operator/jobs loader：?status= 接线", () => {
  /** 造两张 Job：一张 open，一张被 worker 抓走（Job grabbed、Assignment grabbed）。 */
  async function seedJobs() {
    const repo = state.repo!;
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const open = await repo.saveJob({
      requesterId: "requester-1",
      title: "Open job",
      description: { text: "desc", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    const grabbed = await repo.saveJob({
      requesterId: "requester-1",
      title: "Grabbed job",
      description: { text: "desc", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-09T20:00:00Z"),
        end: new Date("2027-01-09T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-02T00:00:00Z"),
    });
    await repo.claimJob(grabbed.id, "worker-1", new Date("2027-01-03T00:00:00Z"));
    return { open, grabbed };
  }

  async function loginGeneral(): Promise<string> {
    return createOperator("operator-2", "+64210000005", "general");
  }

  it("无参数（all）：两张都在，逐字段下发，hasWorker 区分接单", async () => {
    const { route } = await loadRoute();
    const { open, grabbed } = await seedJobs();
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows.map((row: { id: string }) => row.id)).toEqual([
      grabbed.id,
      open.id,
    ]);
    const row = data.rows.find(
      (row: { id: string }) => row.id === grabbed.id,
    ) as Record<string, unknown>;
    expect(row.title).toBe("Grabbed job");
    expect(row.status).toBe("grabbed");
    expect(row.hasWorker).toBe(true);
    // 时间窗在服务端格式化成展示串后才下发（#203：不下发 Date）。
    // 只断言含年份与起止分隔，不锁 NZ 时区换算后的具体日期。
    expect(typeof row.timeWindow).toBe("string");
    expect(row.timeWindow).toMatch(/2027/);
    expect(row.timeWindow).toContain("–");
  });

  it("?status=open：只剩 open 那张", async () => {
    const { route } = await loadRoute();
    const { open } = await seedJobs();
    const cookie = await loginGeneral();

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, "http://x/operator/jobs?status=open"),
    );

    expect(data.rows.map((row: { id: string }) => row.id)).toEqual([open.id]);
  });

  it("?status=inProgress：只剩进行中那张", async () => {
    const { route } = await loadRoute();
    const { grabbed } = await seedJobs();
    const cookie = await loginGeneral();

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, "http://x/operator/jobs?status=inProgress"),
    );

    expect(data.rows.map((row: { id: string }) => row.id)).toEqual([grabbed.id]);
  });

  it("?status=bogus：白名单外回落 all，两张都在", async () => {
    const { route } = await loadRoute();
    await seedJobs();
    const cookie = await loginGeneral();

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, "http://x/operator/jobs?status=bogus"),
    );

    expect(data.rows).toHaveLength(2);
  });
});

describe("/operator/jobs loader：?page= 分页（STR-015 2/2）", () => {
  const PAGE_SIZE = 50;

  async function loginGeneral(): Promise<string> {
    return createOperator("operator-page", "+64210000021", "general");
  }

  /** 造 count 张 open Job，publishedAt 逐张递增（同秒按 id 排，断言不稳）。 */
  async function seedOpenJobs(count: number): Promise<string[]> {
    const repo = state.repo!;
    await repo.createUser({
      id: "requester-bulk",
      phone: "+64210000011",
      role: "requester",
    });
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const job = await repo.saveJob({
        requesterId: "requester-bulk",
        title: `Bulk job ${i}`,
        description: { text: "desc", lang: "en" },
        price: 10000,
        timeWindow: {
          // 各 30 分钟、起点逐张错开 2 小时：互不重叠，同一个 worker 才
          // 能同时持有最早的几张（grabOldest）。
          start: new Date(Date.UTC(2027, 0, 1, i * 2)),
          end: new Date(Date.UTC(2027, 0, 1, i * 2, 0, 1800)),
        },
        status: "open",
        publishedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
      });
      ids.push(job.id);
    }
    return ids;
  }

  /** 把最早 count 张 open 单抢走（Job 变 grabbed，open 筛选不再含它们）。 */
  async function grabOldest(ids: string[], count: number): Promise<void> {
    const repo = state.repo!;
    await repo.createUser({
      id: "worker-bulk",
      phone: "+64210000012",
      role: "worker",
    });
    for (const id of ids.slice(0, count)) {
      await repo.claimJob(id, "worker-bulk", new Date(Date.UTC(2026, 5, 1)));
    }
  }

  it("第 1 页：最新的 50 张按 publishedAt 倒序；不再全量调 listJobs / listAssignments", async () => {
    const { route } = await loadRoute();
    const ids = await seedOpenJobs(120);
    const cookie = await loginGeneral();
    const repo = state.repo!;
    const listJobs = vi.spyOn(repo, "listJobs");
    const listAssignments = vi.spyOn(repo, "listAssignments");

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    const expected = ids.slice(70).reverse();
    expect(data.rows.map((row: { id: string }) => row.id)).toEqual(expected);
    expect(data.page).toBe(1);
    expect(data.total).toBe(120);
    expect(data.pageSize).toBe(PAGE_SIZE);
    // 反向验证：loader 走 listOperatorJobsPage 分页查询，不再全量拉表。
    expect(listJobs).not.toHaveBeenCalled();
    expect(listAssignments).not.toHaveBeenCalled();
  });

  it("?page=3：最后一页只剩 20 张", async () => {
    const { route } = await loadRoute();
    const ids = await seedOpenJobs(120);
    const cookie = await loginGeneral();

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, "http://x/operator/jobs?page=3"),
    );

    expect(data.rows.map((row: { id: string }) => row.id)).toEqual(
      ids.slice(0, 20).reverse(),
    );
    expect(data.page).toBe(3);
    expect(data.total).toBe(120);
    expect(data.pageSize).toBe(PAGE_SIZE);
  });

  it("?page=999：越界页压回最后一页（page=3，20 张）", async () => {
    const { route } = await loadRoute();
    await seedOpenJobs(120);
    const cookie = await loginGeneral();

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, "http://x/operator/jobs?page=999"),
    );

    expect(data.rows).toHaveLength(20);
    expect(data.page).toBe(3);
    expect(data.total).toBe(120);
  });

  it("?page=abc：非数字当第 1 页", async () => {
    const { route } = await loadRoute();
    await seedOpenJobs(120);
    const cookie = await loginGeneral();

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, "http://x/operator/jobs?page=abc"),
    );

    expect(data.rows).toHaveLength(50);
    expect(data.page).toBe(1);
  });

  it("?status=open&page=2：筛选和翻页叠加，只含 open 单（open 共 70 张的第 2 页）", async () => {
    const { route } = await loadRoute();
    const ids = await seedOpenJobs(75);
    await grabOldest(ids, 5);
    const cookie = await loginGeneral();

    const data = await route.loader(
      loaderArgs(
        { Cookie: cookie },
        "http://x/operator/jobs?status=open&page=2",
      ),
    );

    // open 的第 2 页：倒序第 51–70 张 = 发布序号 24…5。
    expect(data.rows.map((row: { id: string }) => row.id)).toEqual(
      ids.slice(5, 25).reverse(),
    );
    for (const row of data.rows) {
      expect(row.status).toBe("open");
    }
    expect(data.page).toBe(2);
    expect(data.total).toBe(70);
    expect(data.pageSize).toBe(PAGE_SIZE);
  });
});
