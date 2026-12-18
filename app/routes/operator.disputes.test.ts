// /operator/disputes 的 loader 契约（#1210，Dispute 7a/10）：运营后台的
// 只读 Dispute 列表。两种权限的 Operator 都放行（ADR 0006：非资金功能
// 不区分档位），权限列空值 / 脏值也放行；未登录 302 到登录页、Worker /
// Requester 403（页面与 .data 请求都挡）。行拼装与结案口径在
// app/operator/disputes.test.ts，这里只测路由接线：disputed 的行下发
// Job 标题与状态，未结案的质保期 Dispute 行下发 claimId 与标题（#2027）。
// mock 写法照 app/routes/operator.jobs.test.ts，getServerDisputes 照
// app/routes/photos.test.ts，getServerWarrantyClaimStore 照
// operator.disputes.warranty.$claimId.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.disputes";
import { snapshotOf, PRESET_CATEGORIES } from "../core/category";
import type { InMemoryDisputeStore } from "../core/dispute";
import { InMemoryRepository } from "../core/fakes";
import type { InMemoryWarrantyClaimStore } from "../core/warranty-claim";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // getServerDisputes 与测试共用的 store：懒建挂到 state——vi.mock 工厂
  // 的结果跨 resetModules 缓存，不能在工厂体里建；beforeEach 清掉即与
  // repo 同轮换新（写法同 app/routes/photos.test.ts）。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
  // getServerWarrantyClaimStore 同上（写法同
  // operator.disputes.warranty.$claimId.test.ts）。
  claimStore: undefined as InMemoryWarrantyClaimStore | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// marketplace.server 拉进 Postgres 连接池、SMS、Stripe 等依赖，mock 成
// 只提供本路由用的两个取数口：内存 fake 组装（与生产同构：单例、与
// marketplace 共用 repo）。
vi.mock("../core/marketplace.server", async () => {
  const { createDisputes, InMemoryDisputeStore } = await import(
    "../core/dispute"
  );
  const { InMemoryWarrantyClaimStore } = await import(
    "../core/warranty-claim"
  );
  const { FakeClock, InMemoryPhotoStore } = await import("../core/fakes");
  return {
    getServerDisputes: () => {
      const repo = state.repo!;
      return createDisputes({
        clock: new FakeClock(new Date()),
        repo,
        store: (state.disputeStore ??= new InMemoryDisputeStore(repo)),
        photos: new InMemoryPhotoStore(),
      });
    },
    getServerWarrantyClaimStore: () =>
      (state.claimStore ??= new InMemoryWarrantyClaimStore(state.repo)),
  };
});

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.disputes");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

const PAGE_URL = "http://x/operator/disputes";
const DATA_URL = "http://x/operator/disputes.data";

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
  state.disputeStore = undefined;
  state.claimStore = undefined;
});

describe("/operator/disputes loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fdisputes", async () => {
    const { route } = await loadRoute();

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fdisputes",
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

describe("/operator/disputes loader：行接线", () => {
  /** 造一个 disputed 且没有 Dispute 记录的 Assignment（第二次打回路径）。 */
  async function seedDisputedAssignment(
    title: string,
  ): Promise<string> {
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
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title,
      description: { text: "desc", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    const grabbed = await repo.claimJob(job.id, "worker-1", new Date());
    // 前置条件照 photos.test.ts 的形状：grabbed、没有打回 / 变更 / disputed。
    const disputed = await repo.transitionAssignment(
      {
        ...grabbed!,
        status: "disputed",
        disputedAt: new Date("2027-01-02T00:00:00Z"),
      },
      { status: "grabbed", rejections: 0, variations: 0, variationPending: false, disputed: false },
    );
    return disputed!.id;
  }

  it("general Operator：disputed 的行下发 Job 标题、状态和证据页链接的 id", async () => {
    const assignmentId = await seedDisputedAssignment("Steam-clean lounge carpet");
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([
      {
        phase: "acceptance",
        assignmentId,
        title: "Steam-clean lounge carpet",
        status: "disputed",
        // 没有打回、没有 Dispute 记录（#1351）：来源归「其他」。
        origin: "other",
      },
    ]);
  });

  /**
   * 造一条未结案的质保期 Dispute，返回 Claim id（造数照
   * operator.disputes.warranty.$claimId.test.ts 的 seedWarrantyDispute：
   * Job 带质保品类快照、acceptedAt 与门面时钟同为 now，恒在质保期内；
   * raise → refuse → raiseDispute）。走 mock 的同一个 claim store，
   * loader 读到的就是这条。
   */
  async function seedOpenWarrantyDispute(title: string): Promise<string> {
    const repo = state.repo!;
    const now = new Date();
    // 用户 id / 手机号与 seedDisputedAssignment 错开：两类行同页的用例里
    // 两个种子跑在同一个 repo 上。
    await repo.createUser({
      id: "requester-w",
      phone: "+64219941001",
      role: "requester",
    });
    await repo.createUser({
      id: "worker-w",
      phone: "+64219941002",
      role: "worker",
    });
    const job = await repo.saveJob({
      requesterId: "requester-w",
      title,
      description: { text: "desc", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: now,
      category: snapshotOf(
        PRESET_CATEGORIES.find((c) => c.id === "carpet-cleaning")!,
      ),
    });
    const grabbed = await repo.claimJob(job.id, "worker-w", now);
    const accepted = await repo.transitionAssignment(
      { ...grabbed!, status: "accepted", acceptedAt: now },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    const { createWarrantyClaims, InMemoryWarrantyClaimStore } = await import(
      "../core/warranty-claim"
    );
    const { FakeClock, InMemoryPhotoStore } = await import("../core/fakes");
    state.claimStore ??= new InMemoryWarrantyClaimStore(repo);
    const warranty = createWarrantyClaims({
      clock: new FakeClock(now),
      repo,
      store: state.claimStore,
      photos: new InMemoryPhotoStore(),
    });
    const claim = await warranty.raise("requester-w", accepted!.id, {
      text: "Tap leaking again",
      lang: "en",
    });
    await warranty.refuse("worker-w", claim.id);
    await warranty.raiseDispute("requester-w", claim.id, {
      statement: { text: "Refused but still leaking", lang: "en" },
      photos: [],
    });
    return claim.id;
  }

  it("general Operator：未结案的质保期 Dispute 行下发 claimId 与标题，不带 statement 与照片（#2027）", async () => {
    const title = "E2E warranty dispute row";
    const claimId = await seedOpenWarrantyDispute(title);
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([
      {
        phase: "warranty",
        claimId,
        title,
      },
    ]);
  });

  it("两类行同页：Acceptance 行在前、质保行在后（#2027）", async () => {
    const assignmentId = await seedDisputedAssignment("Steam-clean lounge carpet");
    const claimId = await seedOpenWarrantyDispute("E2E warranty dispute row");
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([
      {
        phase: "acceptance",
        assignmentId,
        title: "Steam-clean lounge carpet",
        status: "disputed",
        // 没有打回、没有 Dispute 记录（#1351）：来源归「其他」。
        origin: "other",
      },
      {
        phase: "warranty",
        claimId,
        title: "E2E warranty dispute row",
      },
    ]);
  });

  it("已 accepted 的 Assignment 不下发（结案口径在 app/operator/disputes.ts）", async () => {
    const repo = state.repo!;
    await seedDisputedAssignment("Steam-clean lounge carpet");
    // 直接把唯一一行推到 accepted（acceptedAt 有值），列表应为空。
    const [asg] = await repo.listAssignments();
    await repo.transitionAssignment(
      { ...asg!, status: "accepted", acceptedAt: new Date("2027-01-03T00:00:00Z") },
      {
        status: "disputed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: true,
      },
    );
    const { route } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await route.loader(loaderArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([]);
  });
});
