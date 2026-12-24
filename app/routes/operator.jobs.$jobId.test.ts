// /operator/jobs/:jobId 的 loader 契约（#706，运营人工核对 2/3）：运营
// 后台的只读 Job 详情。两种权限的 Operator 都放行（ADR 0006：非资金功能
// 不区分档位）；未登录 302 到登录页、Worker / Requester 403（页面与
// .data 请求都挡）、不存在的 Job id 404。电话 / 当前 Worker 的口径在
// app/operator/job-detail.test.ts，这里只测路由接线：loadOperatorJobDetail
// 的结果逐字段下发。mock 写法照 app/routes/operator.jobs.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.jobs.$jobId";
import type { InMemoryDisputeStore } from "../core/dispute";
import { InMemoryRepository } from "../core/fakes";
import { preconditionOf } from "../core/marketplace/shared";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // getServerDisputes 与测试共用的 store（#2735）：懒建挂到 state，
  // beforeEach 清掉即与 repo 同轮换新（写法同
  // operator.disputes.$assignmentId.test.ts）。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// marketplace.server 拉进 Postgres 连接池等依赖，mock 成只提供
// getServerDisputes：No-show 申诉裁定的读取（#2735）用内存 fake 组装，
// 与生产同构（单例、共用 repo）。
vi.mock("../core/marketplace.server", async () => {
  const { createDisputes, InMemoryDisputeStore } = await import(
    "../core/dispute"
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
  };
});

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.jobs.$jobId");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  jobId: string,
  headers: Record<string, string> = {},
  url?: string,
): Route.LoaderArgs {
  return {
    request: new Request(url ?? `http://x/operator/jobs/${jobId}`, {
      headers,
    }),
    params: { jobId },
    context: {},
  } as Route.LoaderArgs;
}

/** 把 loader 抛出的重定向 / 403 / 404 捕下来。 */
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

/** 建一个 Operator 账号（权限按入参）。 */
async function createOperator(
  id: string,
  phone: string,
  operatorPermission: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id,
    phone,
    role: "operator",
    operatorPermission,
  });
  const { commitLogin } = await import("../auth/session.server");
  return commitLogin(new Request("http://x/"), id);
}

/** 建一张有地址的 Job（有 Worker 的场景另用 claimJob 抓走）。 */
async function seedJob() {
  const repo = state.repo!;
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  return repo.saveJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Trim the hedge", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
    addressStreet: "12 Main Street",
    addressSuburb: "Parnell",
    addressCity: "Auckland",
    addressPostcode: "1010",
  });
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  // Dispute store 绑着旧 repo：随 repo 一起重建。
  state.disputeStore = undefined;
});

describe("/operator/jobs/:jobId loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=<本页>", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();

    const caught = await catchThrown(() => route.loader(loaderArgs(job.id)));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/login?redirectTo=${encodeURIComponent(`/operator/jobs/${job.id}`)}`,
    );
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，未登录也要跳登录页。
  it("未登录用 .data 请求：302 到登录页", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(job.id, {}, `http://x/operator/jobs/${job.id}.data`)),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
  });

  it("Worker 登录：403，响应里没有姓名（#1031）", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    await state.repo!.updateUserDisplayName("requester-1", "保密姓名甲");
    const cookie = await createUserAndLogin(
      "worker-1",
      "+64210000002",
      "worker",
    );
    await state.repo!.updateUserDisplayName("worker-1", "保密姓名乙");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(job.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    // 403 的正文（data 与 init）不得带出任何账号姓名。
    expect(JSON.stringify(caught)).not.toContain("保密姓名甲");
    expect(JSON.stringify(caught)).not.toContain("保密姓名乙");
  });

  it("Requester 登录：同样 403，响应里没有姓名（#1031）", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    await state.repo!.updateUserDisplayName("requester-1", "保密姓名甲");
    const cookie = await createUserAndLogin(
      "requester-2",
      "+64210000009",
      "requester",
    );

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(job.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    expect(JSON.stringify(caught)).not.toContain("保密姓名甲");
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403，响应里没有姓名（#1031）", async () => {
    const { route } = await loadRoute();
    // 用真实存在、已被 worker-1 抢到的 Job：放行时详情里会有两人的姓名，
    // 这里的「不含姓名」断言才有意义（下单人本人与当前 Worker 也一样 403）。
    const job = await seedJob();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-02T00:00:00Z"),
    );
    await state.repo!.updateUserDisplayName("worker-1", "保密姓名乙");
    await state.repo!.updateUserDisplayName("requester-1", "保密姓名甲");
    const { commitLogin } = await import("../auth/session.server");

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(
          loaderArgs(
            job.id,
            { Cookie: cookie },
            `http://x/operator/jobs/${job.id}.data`,
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      expect(JSON.stringify(caught)).not.toContain("保密姓名甲");
      expect(JSON.stringify(caught)).not.toContain("保密姓名乙");
    }
  });

  it("general Operator：放行，返回详情", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.title).toBe("Garden tidy-up");
  });

  it("finance Operator：同样放行（非资金功能不区分权限，ADR 0006）", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    const cookie = await createOperator("operator-1", "+64210000004", "finance");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.title).toBe("Garden tidy-up");
  });

  it("不存在的 Job id：404", async () => {
    const { route } = await loadRoute();
    await seedJob();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("no-such-job", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // #2094：登记入口的可见性只在本 loader 下发 isFinance（真正的门禁在
  // 登记页自己身上）；组件只在 isFinance 时渲染「登记网关外退款」链接。
  describe("isFinance（#2094 登记入口的可见性）", () => {
    it("finance Operator：isFinance 为 true，其余字段照常", async () => {
      const { route } = await loadRoute();
      const job = await seedJob();
      const cookie = await createOperator(
        "operator-1",
        "+64210000004",
        "finance",
      );

      const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

      expect(data.isFinance).toBe(true);
      expect(data.title).toBe("Garden tidy-up");
    });

    it("general Operator：isFinance 为 false", async () => {
      const { route } = await loadRoute();
      const job = await seedJob();
      const cookie = await createOperator(
        "operator-2",
        "+64210000005",
        "general",
      );

      const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

      expect(data.isFinance).toBe(false);
    });

    it("未设权限的 Operator：isFinance 为 false（按最小权限处理）", async () => {
      const { route } = await loadRoute();
      const job = await seedJob();
      await state.repo!.createUser({
        id: "operator-none",
        phone: "+64219941099",
        role: "operator",
      });
      const { commitLogin } = await import("../auth/session.server");
      const cookie = await commitLogin(
        new Request("http://x/"),
        "operator-none",
      );

      const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

      expect(data.isFinance).toBe(false);
    });
  });
});

describe("/operator/jobs/:jobId loader：详情逐字段下发", () => {
  async function loginGeneral() {
    return createOperator("operator-2", "+64210000005", "general");
  }

  it("无 Worker：下单人电话下发、worker 为 null", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.placedByPhone).toBe("+64210000001");
    expect(data.placedByName).toBe("Requester 1");
    expect(data.organizationName).toBeNull();
    expect(data.worker).toBeNull();
    expect(data.address).toBe("12 Main Street, Parnell, Auckland 1010");
    expect(data.status).toBe("open");
  });

  it("有当前 Worker：电话、Tier、Assignment 状态下发（tel: 用）", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.worker).toEqual({
      name: "Worker 1",
      phone: "+64210000002",
      tierKey: "operator.tiers.tier.newcomer",
      assignmentStatus: "grabbed",
    });
  });
  it("Organization 名下的 Job：下单 Member 的电话与 Organization 名称下发（#706 验收补测）", async () => {
    const { route } = await loadRoute();
    const repo = state.repo!;
    await repo.createUser({
      id: "member-1",
      phone: "+64219999999",
      role: "requester",
    });
    const org = await repo.createOrganizationWithAdmin(
      {
        name: "Acme Ltd",
        nzbn: "1234567890123",
        createdAt: new Date("2027-01-01T00:00:00Z"),
      },
      "member-1",
    );
    const job = await repo.saveJob({
      requesterId: org.id,
      publishedBy: "member-1",
      title: "Deliver timber",
      description: { text: "Pick up and deliver", lang: "en" },
      price: 8000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
      addressStreet: "1 Queen Street",
      addressSuburb: "CBD",
      addressCity: "Auckland",
      addressPostcode: "1010",
    });
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.placedByPhone).toBe("+64219999999");
    expect(data.organizationName).toBe("Acme Ltd");
  });

  // #1031：有姓名时下发真实姓名（ADR 0013：姓名只对 Operator 和本人可见）。
  it("下单人和 Worker 有姓名：general Operator 拿到真实姓名（#1031）", async () => {
    const { route } = await loadRoute();
    const repo = state.repo!;
    const job = await seedJob();
    await repo.updateUserDisplayName("requester-1", "Aroha Smith");
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await repo.updateUserDisplayName("worker-1", "Hemi Jones");
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.placedByName).toBe("Aroha Smith");
    expect(data.worker?.name).toBe("Hemi Jones");
    // user id 与电话照旧下发。
    expect(data.worker?.phone).toBe("+64210000002");
    expect(data.placedByPhone).toBe("+64210000001");
  });

  it("下单人和 Worker 有姓名：finance Operator 同样拿到（#1031）", async () => {
    const { route } = await loadRoute();
    const repo = state.repo!;
    const job = await seedJob();
    await repo.updateUserDisplayName("requester-1", "Aroha Smith");
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await repo.updateUserDisplayName("worker-1", "Hemi Jones");
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.placedByName).toBe("Aroha Smith");
    expect(data.worker?.name).toBe("Hemi Jones");
  });

  // #1031：种子账号没有姓名时回落 userNameKey 的预置名；断言完整字符串。
  it("种子账号没有姓名：回落 Requester 1 / Worker 1（#1031）", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.claimJob(
      job.id,
      "worker-1",
      new Date("2027-01-02T00:00:00Z"),
    );
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.placedByName).toBe("Requester 1");
    expect(data.worker?.name).toBe("Worker 1");
  });

  it("非种子账号没有姓名：回落用户 id 本身，不是 Unknown user（#1031，#1536 3/3）", async () => {
    const { route } = await loadRoute();
    const repo = state.repo!;
    await repo.createUser({
      id: "requester-zzz",
      phone: "+64218889999",
      role: "requester",
    });
    const job = await repo.saveJob({
      requesterId: "requester-zzz",
      title: "Garden tidy-up",
      description: { text: "Trim the hedge", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.placedByName).toBe("requester-zzz");
  });
});

// #2735：No-show 区块的 loader 下发契约。拼装与裁定口径在
// app/operator/job-detail.test.ts，这里只测路由把 detail.noShow 转成
// overturned + 服务端编排好的 timeline（lang 默认 en，节点标签是 en 文案）。
describe("/operator/jobs/:jobId loader：No-show 区块下发（#2735）", () => {
  const T_NO_SHOW = new Date("2027-01-10T05:00:00Z");
  const T_RESOLVED = new Date("2027-01-12T22:00:00Z"); // 13 Jan 2027, 11:00 am NZDT
  const APPEAL = {
    text: "I was there, check-in kept failing.",
    lang: "en" as const,
  };

  /** 造一张被判 No-show 的 Job（withdrawn + noShowAt），返回 Assignment。 */
  async function seedNoShowJob() {
    const repo = state.repo!;
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Trim the hedge", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const [stored] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    await repo.transitionAssignment(
      { ...stored, status: "withdrawn", noShowAt: T_NO_SHOW },
      preconditionOf("grabbed", stored!),
    );
    return { job, assignment: stored! };
  }

  it("误判成立：noShow.overturned true、timeline 是 No-show、Appeal upheld（带裁定时刻串）", async () => {
    const { route } = await loadRoute();
    const { job, assignment } = await seedNoShowJob();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().openNoShowAppeal("worker-1", assignment.id, APPEAL);
    await state.disputeStore!.resolveNoShowAppeal(assignment.id, {
      verdict: "noShowOverturned",
      operatorId: "operator-1",
      at: T_RESOLVED,
    });

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.noShow).toEqual({
      overturned: true,
      timeline: [
        { label: "No-show", time: "10 Jan 2027, 6:00 pm", state: "failed" },
        { label: "Appeal upheld", time: "13 Jan 2027, 11:00 am", state: "done" },
      ],
    });
    // 误判成立时 Worker 区块不渲染（withdrawn 被排除，口径不变）。
    expect(data.worker).toBeNull();
  });

  it("裁定维持：noShow.overturned false、timeline 没有 Appeal upheld 节点", async () => {
    const { route } = await loadRoute();
    const { job, assignment } = await seedNoShowJob();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().openNoShowAppeal("worker-1", assignment.id, APPEAL);
    await state.disputeStore!.resolveNoShowAppeal(assignment.id, {
      verdict: "noShowUpheld",
      operatorId: "operator-1",
      at: T_RESOLVED,
    });

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.noShow).toEqual({
      overturned: false,
      timeline: [
        { label: "No-show", time: "10 Jan 2027, 6:00 pm", state: "failed" },
      ],
    });
  });

  it("没有 No-show 单：noShow 为 null", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.noShow).toBeNull();
  });
});
