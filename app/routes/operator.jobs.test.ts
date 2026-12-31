// /operator/jobs 的 loader 契约（#839，运营人工核对 1a）：运营后台的
// 只读 Job 列表。两种权限的 Operator 都放行（ADR 0006：非资金功能不区分
// 档位），权限列空值 / 脏值也放行；未登录 302 到登录页、Worker /
// Requester 403（页面与 .data 请求都挡）。筛选与行拼装的规则在
// app/operator/job-rows.test.ts，这里只测路由接线：?status= 传进
// parseStatusFilter、行字段逐个下发。mock 写法照
// app/routes/operator.tiers.test.ts；Dispute 门面的 mock 写法照
// app/routes/requester.jobs.test.ts（store 挂 hoisted state，beforeEach
// 与 repo 同批重置——loadRoute 每次 vi.resetModules()，不挂 state 的
// 话测试和 loader 拿到的是两个实例）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.jobs";
import type { InMemoryDisputeStore } from "../core/dispute";
import { InMemoryRepository } from "../core/fakes";
// vi.mock 生效：测试里拿与 loader 同一份懒加载门面（先建出 store 才能造记录）
import { getServerDisputes } from "../core/marketplace.server";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
}));

// Dispute 门面（#3654）：store 挂在 hoisted state 上供用例造 Dispute
// 记录与断言调用次数。
const disputesState = vi.hoisted(() => ({
  disputes: undefined as unknown,
  store: undefined as InMemoryDisputeStore | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

vi.mock("../core/marketplace.server", async () => {
  const { createDisputes, InMemoryDisputeStore } = await import(
    "../core/dispute"
  );
  const { InMemoryPhotoStore } = await import("../core/fakes");
  return {
    getServerDisputes: () =>
      (disputesState.disputes ??= createDisputes({
        clock: { now: () => new Date() },
        repo: state.repo!,
        store: (disputesState.store ??= new InMemoryDisputeStore(state.repo!)),
        photos: new InMemoryPhotoStore(),
      })),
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
  // Dispute 门面 / store 与 repo 同批重置：门面握着 repo，不能跨用例复用。
  disputesState.disputes = undefined;
  disputesState.store = undefined;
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

describe("/operator/jobs loader：Dispute 结案徽章（#3654，#3641 拆 4）", () => {
  /** 幂等建用户：同一用例里的多个 seed helper 共用 requester-1 / worker-1。 */
  async function ensureUser(
    id: string,
    phone: string,
    role: "worker" | "requester",
  ) {
    if ((await state.repo!.getUser(id)) === undefined) {
      await state.repo!.createUser({ id, phone, role });
    }
  }

  /**
   * 一张 disputed 单（Job 仍停在 grabbed，#22 决定 2A）+ Dispute 记录；
   * resolved = true 时资金裁决提交后经财务确认结案（resolvedAt 已设）。
   * 造数直接走 store 层（写法同 requester.jobs.test.ts 的 seedDisputedJob）：
   * 列表徽章只看记录，不走命令层的权限判断。
   */
  async function seedDisputedJob(title: string, resolved: boolean) {
    const repo = state.repo!;
    // 先建出懒加载单例，disputesState.store 才有值
    getServerDisputes();
    await ensureUser("requester-1", "+64210000001", "requester");
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title,
      description: { text: "Disputed work", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    const assignmentId = await grabAndDispute(job.id);
    await disputesState.store!.create({
      assignmentId,
      jobId: job.id,
      photoRefs: [],
    });
    if (resolved) {
      await resolveDispute(assignmentId);
    }
    return { job, assignmentId };
  }

  /** 把一张 open 单被 Worker Grab 后直写推进 disputed（记 disputedAt）。 */
  async function grabAndDispute(jobId: string): Promise<string> {
    const repo = state.repo!;
    await ensureUser("worker-1", "+64210000002", "worker");
    const claimed = await repo.claimJob(
      jobId,
      "worker-1",
      new Date("2027-01-09T00:00:00Z"),
    );
    if (claimed === undefined) {
      throw new Error("claimJob 意外返回 undefined");
    }
    const disputed = await repo.transitionAssignment(
      {
        ...claimed,
        status: "disputed",
        disputedAt: new Date("2027-01-09T01:00:00Z"),
      },
      // claimJob 刚建出的行：grabbed、没有 rejections / variations、没争议过
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (disputed === undefined) {
      throw new Error("transitionAssignment(disputed) 意外返回 undefined");
    }
    return claimed.id;
  }

  /** 资金裁决提交并经财务确认结案（resolvedAt 已设）。 */
  async function resolveDispute(assignmentId: string) {
    const store = disputesState.store!;
    const submittedAt = new Date("2026-12-20T08:00:00.000Z");
    await store.submitVerdict(assignmentId, {
      verdictKind: "refundRequester",
      submittedBy: "operator-1",
      submittedAt,
    });
    const confirmedAt = new Date("2026-12-20T09:00:00.000Z");
    await store.confirmWithEntries(
      assignmentId,
      {
        confirmedBy: "operator-finance",
        confirmedAt,
        resolvedAt: confirmedAt,
        expectedSubmittedAt: submittedAt,
      },
      [],
    );
  }

  /** 再造一张普通被抢走的单（Job grabbed、Assignment grabbed，无 Dispute）。 */
  async function seedGrabbedJob(title: string) {
    const repo = state.repo!;
    await ensureUser("requester-1", "+64210000001", "requester");
    await ensureUser("worker-1", "+64210000002", "worker");
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title,
      description: { text: "desc", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-10T20:00:00Z"),
        end: new Date("2027-01-10T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-02T00:00:00Z"),
    });
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-09T02:00:00Z"));
    return job;
  }

  async function loginGeneral(): Promise<string> {
    return createOperator("operator-2", "+64210000005", "general");
  }

  it("disputed 行未结案显示 disputed、已结案显示 disputeResolved，普通 grabbed 行不变", async () => {
    const { route } = await loadRoute();
    const resolved = await seedDisputedJob("Resolved job", true);
    const unresolved = await seedDisputedJob("Unresolved job", false);
    const grabbed = await seedGrabbedJob("Plain grabbed job");
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    // 先断言行存在且唯一，再按行（元素）断言状态。
    const rowsById = new Set(data.rows.map((row: { id: string }) => row.id));
    expect(rowsById).toEqual(
      new Set([resolved.job.id, unresolved.job.id, grabbed.id]),
    );
    const rowOf = (id: string) =>
      data.rows.find((row: { id: string }) => row.id === id);
    expect(rowOf(resolved.job.id)!.status).toBe("disputeResolved");
    expect(rowOf(unresolved.job.id)!.status).toBe("disputed");
    expect(rowOf(grabbed.id)!.status).toBe("grabbed");
    // 文案回落 common.status.*（与详情页同一键）：结案 Resolved / 已结案，
    // 未结案 In dispute / Dispute 中。
    const { t } = await import("../i18n");
    expect(t("en", `common.status.${rowOf(resolved.job.id)!.status}`)).toBe(
      "Resolved",
    );
    expect(t("en", `common.status.${rowOf(unresolved.job.id)!.status}`)).toBe(
      "In dispute",
    );
    expect(
      t("zh-CN", `common.status.${rowOf(resolved.job.id)!.status}`),
    ).toBe("已结案");
    expect(
      t("zh-CN", `common.status.${rowOf(unresolved.job.id)!.status}`),
    ).toBe("Dispute 中");
  });

  it("?status=grabbed（白名单外回落 all）：Dispute 中的单仍在结果里，筛选行为不变", async () => {
    const { route } = await loadRoute();
    const resolved = await seedDisputedJob("Resolved job", true);
    const unresolved = await seedDisputedJob("Unresolved job", false);
    const cookie = await loginGeneral();

    const data = await route.loader(
      loaderArgs({ Cookie: cookie }, "http://x/operator/jobs?status=grabbed"),
    );

    // grabbed 不在白名单 → 回落 all：两张 disputed 单都出现（Job 仍
    // grabbed），只是徽章不再写 Grabbed。
    expect(data.filter).toBe("all");
    const ids = data.rows.map((row: { id: string }) => row.id);
    expect(ids).toContain(resolved.job.id);
    expect(ids).toContain(unresolved.job.id);
  });

  it("resolvedAssignmentIds 每次请求恰好调 1 次、只传本页 disputed 行的当前 Assignment id（#3651 同口径）", async () => {
    const { route } = await loadRoute();
    const resolved = await seedDisputedJob("Resolved job", true);
    const unresolved = await seedDisputedJob("Unresolved job", false);
    await seedGrabbedJob("Plain grabbed job");
    const cookie = await loginGeneral();
    const store = disputesState.store!;
    const spy = vi.spyOn(store, "resolvedAssignmentIds");

    const runLoader = async () => {
      spy.mockClear();
      return await route.loader(loaderArgs({ Cookie: cookie }));
    };

    await runLoader();
    expect(spy).toHaveBeenCalledTimes(1);
    expect([...spy.mock.calls[0]![0]].sort()).toEqual(
      [resolved.assignmentId, unresolved.assignmentId].sort(),
    );

    // 第二次请求（同一页）：仍然恰好 1 次，不累积。
    await runLoader();
    expect(spy).toHaveBeenCalledTimes(1);

    // 再造 100 张 disputed 单（各带一条未结案的记录）：运营列表收全部
    // Job，本页会多出 47 张 disputed 行，但查询仍是一次批量——调用次数
    // 恰好 1 次，传入 id 覆盖本页全部 disputed 行、不含普通 grabbed 行
    //（#1101：不随行数、全表 Assignment / Dispute 数增长）。
    const repo = state.repo!;
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const job = await repo.saveJob({
        requesterId: "requester-1",
        title: `Bulk disputed ${slot}`,
        description: { text: "Disputed work", lang: "en" },
        price: 9000,
        timeWindow: {
          start: new Date(Date.UTC(2027, 0, 1, slot * 2)),
          end: new Date(Date.UTC(2027, 0, 1, slot * 2, 0, 1800)),
        },
        status: "open",
        publishedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, slot)),
      });
      const assignmentId = await grabAndDispute(job.id);
      await store.create({ assignmentId, jobId: job.id, photoRefs: [] });
    }

    const data = await runLoader();
    expect(spy).toHaveBeenCalledTimes(1);
    const passed = spy.mock.calls[0]![0];
    // 页大小 50：本页 = 原来的 3 张 + 最新的 47 张 bulk，其中 disputed
    // 行 49 张（resolved + unresolved + 47 bulk）。
    expect([...passed]).toContain(resolved.assignmentId);
    expect([...passed]).toContain(unresolved.assignmentId);
    expect(passed).toHaveLength(49);
    // 传入 id 与本页 disputed 行一一对应：行 status 已换成 disputed /
    // disputeResolved 的恰好 49 行。
    const disputedRows = (data as { rows: Array<{ status: string }> }).rows.filter(
      (row) => row.status === "disputed" || row.status === "disputeResolved",
    );
    expect(disputedRows).toHaveLength(49);
  });

  it("没有 disputed 行也调一次、传空数组（store 不查库）", async () => {
    const { route } = await loadRoute();
    await seedGrabbedJob("Plain grabbed job");
    const cookie = await loginGeneral();
    // 先建出懒加载单例，disputesState.store 才有值
    getServerDisputes();
    const store = disputesState.store!;
    const spy = vi.spyOn(store, "resolvedAssignmentIds");

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(spy).toHaveBeenCalledTimes(1);
    expect([...spy.mock.calls[0]![0]]).toEqual([]);
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.status).toBe("grabbed");
  });
});
