// /operator/jobs/:jobId 的 loader 契约（#706，运营人工核对 2/3）：运营
// 后台的只读 Job 详情。两种权限的 Operator 都放行（ADR 0006：非资金功能
// 不区分档位）；未登录 302 到登录页、Worker / Requester 403（页面与
// .data 请求都挡）、不存在的 Job id 404。电话 / 当前 Worker 的口径在
// app/operator/job-detail.test.ts，这里只测路由接线：loadOperatorJobDetail
// 的结果逐字段下发。mock 写法照 app/routes/operator.jobs.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.jobs.$jobId";
import { abandonmentVariationRefundEntries } from "../core/abandonment-variation-refund";
import type { InMemoryDisputeStore } from "../core/dispute";
import type { NewLedgerEntry } from "../core/ledger";
import { InMemoryRepository } from "../core/fakes";
import { locationCheck } from "../core/location-check";
import { preconditionOf } from "../core/marketplace/shared";
import type { Assignment, TopUp } from "../core/ports";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // getServerDisputes 与测试共用的 store（#2735）：懒建挂到 state，
  // beforeEach 清掉即与 repo 同轮换新（写法同
  // operator.disputes.$assignmentId.test.ts）。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
  // getServerWarrantyClaimStore 与测试共用的 store（#3024）：同上轮换。
  claimStore: undefined as object | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// marketplace.server 拉进 Postgres 连接池等依赖，mock 成只提供
// getServerDisputes 与 getServerWarrantyClaimStore：No-show 申诉裁定的
// 读取（#2735）与返修申请（#3024）用内存 fake 组装，与生产同构（单例、
// 共用 repo）。
vi.mock("../core/marketplace.server", async () => {
  const { createDisputes, InMemoryDisputeStore } = await import(
    "../core/dispute"
  );
  const { FakeClock, InMemoryPhotoStore } = await import("../core/fakes");
  const { InMemoryWarrantyClaimStore } = await import(
    "../core/warranty-claim"
  );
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
      (state.claimStore ??= new InMemoryWarrantyClaimStore()),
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
  state.claimStore = undefined;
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

  /**
   * 把 seedJob 的单推进 disputed（存储直写 + recordRaise 留痕），返回
   * Assignment id。resolved = true 时资金裁决提交并经财务确认结案
   *（resolvedAt 已设；#22 决定 2A：Assignment 仍停在 disputed）。
   */
  async function seedDisputed(
    jobId: string,
    resolved: boolean,
  ): Promise<string> {
    const repo = state.repo!;
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await repo.claimJob(jobId, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const [stored] = (await repo.listAssignments()).filter(
      (a) => a.jobId === jobId,
    );
    await repo.transitionAssignment(
      {
        ...stored!,
        status: "disputed",
        disputedAt: new Date("2027-01-09T01:00:00Z"),
      },
      preconditionOf("grabbed", stored!),
    );
    const { getServerDisputes } = await import("../core/marketplace.server");
    const disputes = getServerDisputes();
    await disputes.recordRaise("worker-1", stored!.id, {
      statement: { text: "Wrongly rejected.", lang: "en" },
      photos: [],
    });
    if (resolved) {
      await disputes.submitMoneyVerdict("op-1", stored!.id, {
        kind: "refundRequester",
      });
      await disputes.confirmVerdict("fin-1", stored!.id);
    }
    return stored!.id;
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
      disputeResolved: false,
    });
  });
  it("已验收的单：Status 下发 accepted（JobStatus 枚举没有 accepted，取当前 Assignment 的状态，#3319）", async () => {
    const { route } = await loadRoute();
    // 验收落在当前 Assignment 上（status = accepted），Job 本身停在
    // grabbed：造数走 repo 的转移（事件记录 describe 里的
    // seedRejectedAndAccepted 是局部 helper，这里内联一份最小版）。
    const repo = state.repo!;
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const job = await seedJob();
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const [grabbed] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    await repo.transitionAssignment(
      {
        ...grabbed!,
        status: "accepted",
        acceptedAt: new Date("2027-01-10T01:00:00Z"),
      },
      preconditionOf("grabbed", grabbed!),
    );
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.status).toBe("accepted");
    expect(data.worker?.assignmentStatus).toBe("accepted");
  });
  // #3654：Dispute 中的单 Status 不再显示 Job 停留的 grabbed，改按
  // Worker 徽章同一判定下发 disputed / disputeResolved。
  it("Dispute 未结案：Status 下发 disputed（不再显示 grabbed）", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    await seedDisputed(job.id, false);
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.status).toBe("disputed");
    expect(data.worker?.assignmentStatus).toBe("disputed");
    expect(data.worker?.disputeResolved).toBe(false);
  });
  it("Dispute 已结案：Status 下发 disputeResolved（Assignment 仍停在 disputed，#22 决定 2A）", async () => {
    const { route } = await loadRoute();
    const job = await seedJob();
    await seedDisputed(job.id, true);
    const cookie = await loginGeneral();

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.status).toBe("disputeResolved");
    expect(data.worker?.disputeResolved).toBe(true);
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
  // 申诉门面（getServerDisputes）每次用真实时钟新建 FakeClock，T_NO_SHOW
  // 是写死的 2027-01 字面量：真实日期过了 7 天申诉窗口，openNoShowAppeal
  // 就报 appeal window closed。把 Date 钉在窗口内（只伪造 Date）。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-11T00:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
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

// #2821：事件记录区块的 loader 下发契约。事件编排与定位档口径在
// app/operator/job-event-timeline.test.ts 与 app/operator/job-detail.test.ts；
// 这里只测路由接线：名字一次批量取（getUsersByIds 一次）、时间在服务端
// 格式化、坐标不进 .data（ADR 0017）。
describe("/operator/jobs/:jobId loader：事件记录下发（#2821）", () => {
  const ADDRESS = { lat: -36.8485, lng: 174.7633 };
  const FIX = {
    lat: -36.8487,
    lng: 174.7636,
    accuracyM: 10,
    capturedAt: new Date("2027-01-08T19:40:00Z"),
  };
  const T_ABANDON = new Date("2027-01-03T00:00:00Z");
  const T_REOPEN = new Date("2027-01-03T06:00:00Z");
  const T_GRAB_2 = new Date("2027-01-04T00:00:00Z");
  const T_CHECK_IN = new Date("2027-01-08T19:40:00Z");
  const T_ABANDON_2 = new Date("2027-01-08T19:50:00Z");
  const T_REOPEN_2 = new Date("2027-01-08T19:52:00Z");
  const T_GRAB_3 = new Date("2027-01-08T19:55:00Z");

  /**
   * 造一张三条 Assignment 的 Job：worker-1 Grab 后放弃 → 重新放出 →
   * worker-2 Grab、Check-in（带定位）→ 开工前再放弃 → 重新放出 →
   * worker-3 Grab（当前）。两次放弃都在 Time Window 开始前（Job 回
   * open 才接得上第三次 Grab），分档分别为 light（≥24 小时）与
   * heavy（24 小时内，距开始 10 分钟）。
   */
  async function seedThreeAssignments() {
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
      addressStreet: "12 Main Street",
      addressSuburb: "Parnell",
      addressCity: "Auckland",
      addressPostcode: "1010",
      addressLat: ADDRESS.lat,
      addressLng: ADDRESS.lng,
    });
    for (const [id, phone] of [
      ["worker-1", "+64210000002"],
      ["worker-2", "+64210000003"],
      ["worker-3", "+64210000006"],
    ] as const) {
      await repo.createUser({ id, phone, role: "worker" });
    }
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const [first] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    // 放弃 + 重新放出是一次转移（#631：库里的行已有 abandonedAt 时不许
    // 再触发 Job 转移，所以先 transitionAssignment 再补 Job 状态会失败）。
    await repo.transitionAssignmentAndJobWithEntries(
      { ...first, status: "withdrawn", abandonedAt: T_ABANDON },
      preconditionOf("grabbed", first!),
      "open",
      [],
      { reopenedAt: T_REOPEN },
    );
    await repo.claimJob(job.id, "worker-2", T_GRAB_2);
    const second = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id && a.abandonedAt === undefined,
    )!;
    await repo.transitionAssignment(
      {
        ...second,
        status: "checkedIn",
        checkedInAt: T_CHECK_IN,
        checkInLocation: FIX,
      },
      preconditionOf("grabbed", second!),
    );
    // worker-2 开工前放弃（从库里重读新鲜快照，否则覆盖掉 Check-in）。
    const checkedIn = (await repo.listAssignments()).find(
      (a) => a.id === second.id,
    )!;
    await repo.transitionAssignmentAndJobWithEntries(
      { ...checkedIn, status: "withdrawn", abandonedAt: T_ABANDON_2 },
      preconditionOf("checkedIn", checkedIn),
      "open",
      [],
      { reopenedAt: T_REOPEN_2 },
    );
    await repo.claimJob(job.id, "worker-3", T_GRAB_3);
    return job;
  }

  it("general Operator：三条 Assignment 的事件按时间正序下发，相关人是名字、Check-in 带取整距离", async () => {
    const { route } = await loadRoute();
    const job = await seedThreeAssignments();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    const check = locationCheck(ADDRESS, undefined, FIX);
    if (check.kind !== "exact") {
      throw new Error("fixture：FIX 与地址的核对结果应是 exact");
    }
    const expectedMeters = Math.round(check.meters);
    // Job 只有一个 reopenedAt 列（最后一次重新放出的时刻），所以两次
    // 重新放出只显示最后那次；更早的一次由 放弃 → 再 Grab 的先后关系
    // 呈现。这是数据模型的上限，不是漏排。
    expect(data.events.map((row) => row.label)).toEqual([
      "Grab",
      "Abandoned",
      "Grab",
      "Checked in",
      "Abandoned",
      "Reopened for grabbing",
      "Grab",
    ]);
    expect(data.events.map((row) => row.person)).toEqual([
      "Worker 1",
      "Worker 1",
      "Worker 2",
      "Worker 2",
      "Worker 2",
      // 重新放出（R5-03）：相关人是发布人（普通单即下单人本人）。
      "Requester 1",
      // worker-3 不是种子账号、fixture 也没给姓名：按 #1536 回落显示 id。
      "worker-3",
    ]);
    // 第一行的时间在服务端格式化（2 Jan 2027, 1:00 pm NZDT）。
    expect(data.events[0]!.time).toBe("2 Jan 2027, 1:00 pm");
    // Check-in 行的详情是取整距离档，不是坐标。
    expect(data.events[3]!.detail).toBe(
      `About ${expectedMeters} m from the address`,
    );
    // 放弃分档：worker-1 距开工 5 天（light）、worker-2 距开工 10 分钟（heavy）。
    expect(data.events[1]!.detail).toBe(
      "24+ hours before the time window",
    );
    expect(data.events[4]!.detail).toBe(
      "Less than 24 hours before the time window",
    );
  });

  it("finance Operator：同样拿到事件记录（非资金功能不区分权限，ADR 0006）", async () => {
    const { route } = await loadRoute();
    const job = await seedThreeAssignments();
    const cookie = await createOperator("operator-1", "+64210000004", "finance");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.events.length).toBeGreaterThan(0);
    expect(data.events.map((row) => row.label)).toContain("Reopened for grabbing");

    // 事件记录不按权限档位裁剪（#3422 补断言）：general 与 finance 拿到
    // 的 events 逐行完全相等，不是只比行数或标签。
    const generalCookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );
    const general = await route.loader(
      loaderArgs(job.id, { Cookie: generalCookie }),
    );
    expect(general.events).toEqual(data.events);
  });

  // R5-03（#3023）：重新放出行的相关人是发单方——只有发单方能放出
  //（reopenAfterNoShow 门禁）。Organization 名下的单任一 Member 都能
  // 放出、没有 reopenedBy 字段，显示 Organization 名（口径同取消行），
  // 不把发布 Member 当成放出人。个人单的相关人见 e2e 主场景组。
  it("重新放出行的相关人：Organization 单显示 Organization 名，不猜具体 Member", async () => {
    const { route } = await loadRoute();
    const repo = state.repo!;
    await repo.createUser({
      id: "member-2",
      phone: "+64219999998",
      role: "requester",
    });
    await repo.updateUserDisplayName("member-2", "Mia Member");
    await repo.createUser({ id: "worker-1", phone: "+64210000002", role: "worker" });
    const org = await repo.createOrganizationWithAdmin(
      {
        name: "Acme Ltd",
        nzbn: "1234567890123",
        createdAt: new Date("2027-01-01T00:00:00Z"),
      },
      "member-2",
    );
    const job = await repo.saveJob({
      requesterId: org.id,
      publishedBy: "member-2",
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
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const [grabbed] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    // Worker 放弃 + 重新放出是一次转移（写法同 seedThreeAssignments）。
    await repo.transitionAssignmentAndJobWithEntries(
      { ...grabbed!, status: "withdrawn", abandonedAt: new Date("2027-01-03T00:00:00Z") },
      preconditionOf("grabbed", grabbed!),
      "open",
      [],
      { reopenedAt: new Date("2027-01-03T06:00:00Z") },
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    const reopened = data.events.find((row) => row.label === "Reopened for grabbing");
    expect(reopened?.person).toBe("Acme Ltd");
    expect(reopened?.person).not.toBe("Mia Member");
  });

  // R5-03（#3023）：验收与打回行。事件种类到文案键的映射、验收与打回的
  // 相关人（都是发单方 / 自动验收 = 系统）在 loader 层锁定；72 小时窗口
  // 的推断在 job-event-timeline.test.ts。
  const T_SUBMIT_1 = new Date("2027-01-09T00:00:00Z");
  const T_REJECT = new Date("2027-01-09T06:00:00Z");
  const T_SUBMIT_2 = new Date("2027-01-10T00:00:00Z");

  /** 提交 → 打回一次 → 重交（覆盖 evidence）→ 按 acceptedAt 验收。
   * snapshotAt 给出时打回带上那一版的提交时刻快照（#3327）；rejectedBy
   * 给出时打回记录带操作成员（#3796 起生产都写，个人单是发单人本人）；
   * acceptedBy 给出时 Assignment 带动手验收的操作成员（#3796 起手动
   * 验收都写，个人单同样是发单人本人）。 */
  async function seedRejectedAndAccepted(
    acceptedAt: Date,
    snapshotAt?: Date,
    rejectedBy?: string,
    acceptedBy?: string,
  ) {
    const repo = state.repo!;
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const job = await seedJob();
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const [grabbed] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    const evidence = (submittedAt: Date) => ({
      photoRefs: ["photo-1"],
      note: { text: "Done", lang: "en" },
      submittedAt,
    });
    await repo.transitionAssignment(
      {
        ...grabbed!,
        status: "rejected",
        evidence: evidence(T_SUBMIT_1),
        rejections: [
          {
            reason: { text: "Hedge uneven", lang: "en" },
            photoRefs: ["rejection-1"],
            rejectedAt: T_REJECT,
            ...(snapshotAt === undefined ? {} : { evidenceSubmittedAt: snapshotAt }),
            ...(rejectedBy === undefined ? {} : { rejectedBy }),
          },
        ],
      },
      preconditionOf("grabbed", grabbed!),
    );
    const resubmitted = (await repo.listAssignments()).find(
      (a) => a.id === grabbed!.id,
    )!;
    await repo.transitionAssignment(
      {
        ...resubmitted,
        status: "accepted",
        evidence: evidence(T_SUBMIT_2),
        acceptedAt,
        // 不给时不写键（旧数据 / 自动验收的读回一致）
        ...(acceptedBy === undefined ? {} : { acceptedBy }),
      },
      preconditionOf("rejected", resubmitted),
    );
    return job;
  }

  it("手动验收与打回行：验收与打回的相关人都是发单方（#3327）", async () => {
    const { route } = await loadRoute();
    // 重交 1 小时后就验收：在 72 小时窗口内，手动。
    const job = await seedRejectedAndAccepted(
      new Date("2027-01-10T01:00:00Z"),
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.events.map((row) => row.label)).toEqual([
      "Grab",
      // evidence 整个被最后一次重交覆盖，凭证行按重交时刻排在打回之后。
      "Rework requested",
      "Completion evidence submitted",
      "Accepted",
    ]);
    // 打回是发单方的动作：相关人与验收行同口径（发单方），不再是 Worker。
    // 先断言打回行存在且唯一，后面的否定断言才不空过（#1101）。
    const rejectedRows = data.events.filter(
      (row) => row.label === "Rework requested",
    );
    expect(rejectedRows).toHaveLength(1);
    const rejected = rejectedRows[0]!;
    expect(rejected.person).toBe("Requester 1");
    // 个人单的相关人只有下单人名，不带「 · 」（那是企业单「成员 · 企业」的拼接）。
    expect(rejected.person).not.toContain(" · ");
    expect(rejected.time).toBe("9 Jan 2027, 7:00 pm");
    // 打回理由（#3319）：详情列下发原文（seedRejectedAndAccepted 里的
    // reason.text），只有运营详情页有这一列。
    expect(rejected.detail).toBe("Hedge uneven");
    const accepted = data.events.find((row) => row.label === "Accepted");
    expect(accepted?.person).toBe("Requester 1");
    expect(accepted?.detail).toBeNull();
  });

  it("个人单的打回行带 rejectedBy：相关人仍是下单人名，不带「 · 」——路由只在企业单用操作成员（#3797）", async () => {
    const { route } = await loadRoute();
    // #3797 起个人单打回也写 rejectedBy（发单人本人）。这里故意让它指向
    // 另一个存在的用户：证明个人单的相关人一律取下单人，不看操作成员。
    await state.repo!.createUser({
      id: "requester-9",
      phone: "+64210000009",
      role: "requester",
    });
    await state.repo!.updateUserDisplayName("requester-9", "Someone Else");
    const job = await seedRejectedAndAccepted(
      new Date("2027-01-10T01:00:00Z"),
      undefined,
      "requester-9",
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.organizationName).toBeNull();
    const rejectedRows = data.events.filter(
      (row) => row.label === "Rework requested",
    );
    expect(rejectedRows).toHaveLength(1);
    expect(rejectedRows[0]!.person).toBe("Requester 1");
    expect(rejectedRows[0]!.person).not.toContain(" · ");
    expect(rejectedRows[0]!.person).not.toBe("Someone Else");
  });

  /** 企业单被打回一次的种子（#3797）：发布人是管理员 member-3（Mia
   * Member），member-4（Avery Agent）是另一位 Member。rejectedBy 给出时
   * 写进打回记录——#3796 起生产都写，值是动手打回的那位 Member。 */
  async function seedOrgRejectedJob(rejectedBy?: string) {
    const repo = state.repo!;
    // 种子写法同上面「重新放出行的相关人」的 Organization 用例。
    await repo.createUser({
      id: "member-3",
      phone: "+64219999997",
      role: "requester",
    });
    await repo.updateUserDisplayName("member-3", "Mia Member");
    await repo.createUser({
      id: "member-4",
      phone: "+64219999995",
      role: "requester",
    });
    await repo.updateUserDisplayName("member-4", "Avery Agent");
    await repo.createUser({ id: "worker-r", phone: "+64219999996", role: "worker" });
    const org = await repo.createOrganizationWithAdmin(
      {
        name: "Borealis Ltd",
        nzbn: "1234567890124",
        createdAt: new Date("2027-01-01T00:00:00Z"),
      },
      "member-3",
    );
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "member-4",
      role: "member",
    });
    const job = await repo.saveJob({
      requesterId: org.id,
      publishedBy: "member-3",
      title: "Trim hedge",
      description: { text: "Trim the hedge", lang: "en" },
      price: 9000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    await repo.claimJob(job.id, "worker-r", new Date("2027-01-02T00:00:00Z"));
    const [grabbed] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    await repo.transitionAssignment(
      {
        ...grabbed!,
        status: "rejected",
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "Done", lang: "en" },
          submittedAt: new Date("2027-01-09T00:00:00Z"),
        },
        rejections: [
          {
            reason: { text: "Uneven hedge", lang: "en" },
            photoRefs: ["rejection-1"],
            rejectedAt: new Date("2027-01-09T06:00:00Z"),
            ...(rejectedBy === undefined ? {} : { rejectedBy }),
          },
        ],
      },
      preconditionOf("grabbed", grabbed!),
    );
    return job;
  }

  /** 打回行的相关人格（先断言存在且唯一，调用方的否定断言才不空过，#1101）。 */
  async function rejectedPerson(jobId: string): Promise<string | null> {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));
    const rejectedRows = data.events.filter(
      (row) => row.label === "Rework requested",
    );
    expect(rejectedRows).toHaveLength(1);
    // 企业单认得出：下面回落企业名的断言不是因为没认出企业才落到发布人名。
    expect(data.organizationName).toBe("Borealis Ltd");
    expect(rejectedRows[0]!.detail).toBe("Uneven hedge");
    return rejectedRows[0]!.person;
  }

  it("打回行带 rejectedBy 指向动手的 Member：相关人是「Member 显示名 · 企业名」，不是发布人（#3797）", async () => {
    const job = await seedOrgRejectedJob("member-4");

    const person = await rejectedPerson(job.id);

    // 打回记录上的 rejectedBy 是 member-4（Avery Agent），发布人 member-3
    // 没有动手：不把发布 Member 当成打回人。
    expect(person).toBe("Avery Agent · Borealis Ltd");
    expect(person).not.toBe("Mia Member · Borealis Ltd");
  });

  it("打回行不带 rejectedBy（#3796 之前的旧数据）：回落企业名，不猜具体 Member（#3327、#3797）", async () => {
    const job = await seedOrgRejectedJob();

    const person = await rejectedPerson(job.id);

    // 旧数据没有留痕是谁打的：只显示企业名，不带「 · 」，不把发布
    // Member 当成打回人。
    expect(person).toBe("Borealis Ltd");
    expect(person).not.toContain(" · ");
    expect(person).not.toBe("Mia Member");
  });

  it("打回行的 rejectedBy 指向已不存在的用户（字段没有外键）：回落企业名，不显示 id（#3797）", async () => {
    const job = await seedOrgRejectedJob("member-gone");

    const person = await rejectedPerson(job.id);

    // 用户找不到只看用户在不在，不能看名字：找不到时名字口径会回落成
    // id 本身，不能把 id 拼进相关人。
    expect(person).toBe("Borealis Ltd");
    expect(person).not.toContain(" · ");
    expect(person).not.toContain("member-gone");
  });

  /** 企业单「成员 A 打回、成员 B 验收」的种子（#3797 拆 2）：沿用
   * seedOrgRejectedJob 的企业与成员——发布人 member-3（Mia Member）打回
   * 一次，Worker 重交后验收。手动验收带 acceptedBy 时写进 Assignment
   *（#3796 起生产都写，值是动手验收的那位 Member）；不给时不写键。 */
  async function seedOrgRejectedThenAcceptedJob(accepted: {
    acceptanceMethod: "manual" | "auto";
    acceptedBy?: string;
  }) {
    const repo = state.repo!;
    const job = await seedOrgRejectedJob("member-3");
    const [rejected] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    const resubmitted: Assignment = {
      ...rejected!,
      status: "evidenceSubmitted",
      evidence: {
        photoRefs: ["photo-2"],
        note: { text: "Hedge redone", lang: "en" },
        submittedAt: new Date("2027-01-10T00:00:00Z"),
      },
    };
    await repo.transitionAssignment(
      resubmitted,
      preconditionOf("rejected", rejected!),
    );
    await repo.transitionAssignment(
      {
        ...resubmitted,
        status: "accepted",
        acceptedAt: new Date("2027-01-10T01:00:00Z"),
        acceptanceMethod: accepted.acceptanceMethod,
        ...(accepted.acceptedBy === undefined ? {} : { acceptedBy: accepted.acceptedBy }),
      },
      preconditionOf("evidenceSubmitted", resubmitted),
    );
    return job;
  }

  /** 验收行的相关人：先断言行存在且唯一（#1101），再交给调用方断言文本。 */
  async function acceptedPerson(jobId: string): Promise<string | null> {
    const { route } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const data = await route.loader(loaderArgs(jobId, { Cookie: cookie }));
    const acceptedRows = data.events.filter((row) => row.label === "Accepted");
    expect(acceptedRows).toHaveLength(1);
    // 企业单认得出：下面回落企业名的断言不是因为没认出企业才落到发布人名。
    expect(data.organizationName).toBe("Borealis Ltd");
    return acceptedRows[0]!.person;
  }

  it("企业单成员 A 打回、成员 B 验收：「Rework requested」与「Accepted」两行的相关人各是「成员显示名 · 企业名」，不是同一个人（#3797 拆 2）", async () => {
    const { route } = await loadRoute();
    const job = await seedOrgRejectedThenAcceptedJob({
      acceptanceMethod: "manual",
      acceptedBy: "member-4",
    });
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // 先断言两行各存在且唯一，再断言相关人的完整文本。
    const rejectedRows = data.events.filter(
      (row) => row.label === "Rework requested",
    );
    const acceptedRows = data.events.filter((row) => row.label === "Accepted");
    expect(rejectedRows).toHaveLength(1);
    expect(acceptedRows).toHaveLength(1);
    // 打回是发布人 member-3（Mia Member）动手；验收是另一位 Member
    // member-4（Avery Agent）——两行各取自己记录上的操作成员，不是同一个人。
    expect(rejectedRows[0]!.person).toBe("Mia Member · Borealis Ltd");
    expect(acceptedRows[0]!.person).toBe("Avery Agent · Borealis Ltd");
    expect(acceptedRows[0]!.detail).toBeNull();
  });

  it("验收行带 acceptedBy 指向动手的 Member：相关人是「Member 显示名 · 企业名」，不是发布人（#3797 拆 2）", async () => {
    const job = await seedOrgRejectedThenAcceptedJob({
      acceptanceMethod: "manual",
      acceptedBy: "member-4",
    });

    const person = await acceptedPerson(job.id);

    // 验收记录上的 acceptedBy 是 member-4（Avery Agent），不是发布人 member-3。
    expect(person).toBe("Avery Agent · Borealis Ltd");
  });

  it("验收行不带 acceptedBy（#3796 之前的旧数据）：回落企业名，不猜具体 Member（#3797 拆 2）", async () => {
    const job = await seedOrgRejectedThenAcceptedJob({
      acceptanceMethod: "manual",
    });

    const person = await acceptedPerson(job.id);

    // 旧数据没有留痕是谁验收的：只显示企业名，不把发布 Member 当成验收人。
    expect(person).toBe("Borealis Ltd");
  });

  it("验收行的 acceptedBy 指向已不存在的用户（字段没有外键）：回落企业名，不显示 id（#3797 拆 2）", async () => {
    const job = await seedOrgRejectedThenAcceptedJob({
      acceptanceMethod: "manual",
      acceptedBy: "member-gone",
    });

    const person = await acceptedPerson(job.id);

    // 用户找不到只看用户在不在，不能看名字：找不到时名字口径会回落成
    // id 本身，不能把 id 拼进相关人。
    expect(person).toBe("Borealis Ltd");
  });

  it("企业单自动验收行：相关人仍是「System」，不显示成员也不显示企业名（#3797 拆 2）", async () => {
    const { route } = await loadRoute();
    const job = await seedOrgRejectedThenAcceptedJob({
      acceptanceMethod: "auto",
    });
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    const acceptedRows = data.events.filter((row) => row.label === "Accepted");
    expect(acceptedRows).toHaveLength(1);
    expect(data.organizationName).toBe("Borealis Ltd");
    expect(acceptedRows[0]!.person).toBe("System");
    expect(acceptedRows[0]!.detail).toBe("Auto-accepted");
  });

  it("个人单的验收行带 acceptedBy：相关人仍是下单人名，不带「 · 」——路由只在企业单用操作成员（#3797 拆 2）", async () => {
    const { route } = await loadRoute();
    // 个人单手动验收也写 acceptedBy（发单人本人）。这里故意让它指向
    // 另一个存在的用户：证明个人单的相关人一律取下单人，不看操作成员。
    await state.repo!.createUser({
      id: "requester-9",
      phone: "+64210000009",
      role: "requester",
    });
    await state.repo!.updateUserDisplayName("requester-9", "Someone Else");
    const job = await seedRejectedAndAccepted(
      new Date("2027-01-10T01:00:00Z"),
      undefined,
      undefined,
      "requester-9",
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.organizationName).toBeNull();
    const acceptedRows = data.events.filter((row) => row.label === "Accepted");
    expect(acceptedRows).toHaveLength(1);
    expect(acceptedRows[0]!.person).toBe("Requester 1");
  });

  it("打回快照了提交时刻：返工前那次完工凭证也出行（#3327）", async () => {
    const { route } = await loadRoute();
    const job = await seedRejectedAndAccepted(
      new Date("2027-01-10T01:00:00Z"),
      // 打回时快照第一次提交的时刻（生产在 reject() 里写入）。
      T_SUBMIT_1,
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // 两次提交都在：第一次（打回快照）→ 打回 → 第二次（当前 evidence）。
    // 同一 Assignment 提交两次各带序号（#3422）。
    expect(data.events.map((row) => row.label)).toEqual([
      "Grab",
      "Completion evidence submitted (#1)",
      "Rework requested",
      "Completion evidence submitted (#2)",
      "Accepted",
    ]);
    // 历史行的相关人还是提交的 Worker。
    const [historical, current] = data.events.filter((row) =>
      row.label.startsWith("Completion evidence submitted (#"),
    );
    expect(historical?.person).toBe("Worker 1");
    expect(historical?.time).toBe("9 Jan 2027, 1:00 pm");
    expect(current?.person).toBe("Worker 1");
  });

  it("自动验收行：相关人是「System」、详情标注自动验收", async () => {
    const { route } = await loadRoute();
    // 重交 73 小时后才验收：超过 72 小时窗口，按自动显示。
    const job = await seedRejectedAndAccepted(
      new Date("2027-01-13T01:00:00Z"),
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    const accepted = data.events.find((row) => row.label === "Accepted");
    expect(accepted?.person).toBe("System");
    expect(accepted?.detail).toBe("Auto-accepted");
  });

  it("三条 Assignment 的 Worker 名一次批量取：getUsersByIds 只调一次（#1101）", async () => {
    const { route } = await loadRoute();
    const job = await seedThreeAssignments();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const spy = vi.spyOn(state.repo!, "getUsersByIds");

    await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(spy).toHaveBeenCalledTimes(1);
  });

  // 单页路由的 .data 请求走同一个 loader：序列化后的载荷不得带出任何
  // 坐标（ADR 0017）。先断言 events 非空（含定位行），否定断言才不空过。
  it(".data 请求：events 非空且序列化后不含 lat / lng / 原始定位", async () => {
    const { route } = await loadRoute();
    const job = await seedThreeAssignments();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(
      loaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/operator/jobs/${job.id}.data`,
      ),
    );

    expect(data.events.length).toBeGreaterThan(0);
    expect(data.events.some((row) => row.detail?.includes("from the address"))).toBe(
      true,
    );
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain('"lat"');
    expect(serialized).not.toContain('"lng"');
    expect(serialized).not.toContain('"checkInLocation"');
    expect(serialized).not.toContain('"addressLat"');
  });
});

// #2824：取消事件的 loader 下发契约。谁取消、何时、退款与 Call-out 金额
// 的推导在 app/operator/job-event-timeline.test.ts，这里只测路由接线：
// 金额按语言格式化成串、取消分录缺失时时间列是「—」、已取消的 Job 对
// 非 Operator 依旧 403（页面与 .data 都挡）。
describe("/operator/jobs/:jobId loader：取消事件下发（#2824）", () => {
  const T_CANCEL = new Date("2027-01-08T21:00:00Z"); // 9 Jan 2027, 10:00 am NZDT

  /**
   * 造一张 Grab 后取消的 Job：worker Grab 后 Job 转 cancelled，账本按
   * 入参落分录（与 marketplace.cancelJob 写的各路径同形状，存储直写
   * 造数）；Assignment 可按用例补 noShowAt / Variation 退出。
   */
  async function seedCancelledJob(
    entries: (jobId: string) => NewLedgerEntry[],
    assignmentPatch: Partial<Assignment> = {},
  ) {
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
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const [stored] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    await repo.transitionAssignmentAndJobWithEntries(
      { ...stored, status: "withdrawn", ...assignmentPatch },
      preconditionOf("grabbed", stored!),
      "cancelled",
      entries(job.id),
    );
    return job;
  }

  /** Grab 后取消的两条分录（postGrabCancelSplit：Refund + Call-out Fee）。 */
  function postGrabEntries(jobId: string): NewLedgerEntry[] {
    return [
      {
        at: T_CANCEL,
        from: `SECURED:${jobId}`,
        to: "REQUESTER:requester-1",
        amount: 9_000,
        jobId,
        memo: "Refund",
      },
      {
        at: T_CANCEL,
        from: `SECURED:${jobId}`,
        to: "PAYABLE:worker-1",
        amount: 3_000,
        jobId,
        memo: "Call-out Fee",
      },
    ];
  }

  it("general 与 finance Operator：取消事件都下发，相关人是 Requester、详情是退款与 Call-out 金额", async () => {
    const { route } = await loadRoute();
    const job = await seedCancelledJob(postGrabEntries);

    const rows = [];
    for (const [id, phone, permission] of [
      ["operator-2", "+64210000005", "general"],
      ["operator-1", "+64210000004", "finance"],
    ] as const) {
      const cookie = await createOperator(id, phone, permission);
      const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));
      rows.push(data.events.find((row) => row.label === "Cancelled"));
    }

    // 两种档位拿到的行完全一致：时间在服务端格式化，金额按 en 拼
    //（refund 9_000 分、Call-out 3_000 分）。退款没发出网关记录：与
    // 资金流水同口径显示「Refund processing」（#3327，LEDG-005）。
    expect(rows).toEqual([
      {
        label: "Cancelled",
        time: "9 Jan 2027, 10:00 am",
        person: "Requester 1",
        detail: "Refund processing NZ$90.00 · Call-out NZ$30.00",
      },
      {
        label: "Cancelled",
        time: "9 Jan 2027, 10:00 am",
        person: "Requester 1",
        detail: "Refund processing NZ$90.00 · Call-out NZ$30.00",
      },
    ]);
  });

  it("Organization 单 Check-in 后 Requester 取消：相关人是 Organization 名而不是下单 Member", async () => {
    const { route } = await loadRoute();
    const repo = state.repo!;
    await repo.createUser({
      id: "member-1",
      phone: "+64219999999",
      role: "requester",
    });
    await repo.updateUserDisplayName("member-1", "Mia Member");
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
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
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    // Grab → Check-in → Requester 取消（Refund + Call-out Fee，存储直写）。
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const grabbed = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id,
    )!;
    await repo.transitionAssignment(
      {
        ...grabbed,
        status: "checkedIn",
        checkedInAt: new Date("2027-01-08T20:05:00Z"),
      },
      preconditionOf("grabbed", grabbed),
    );
    const checkedIn = (await repo.listAssignments()).find(
      (a) => a.id === grabbed.id,
    )!;
    await repo.transitionAssignmentAndJobWithEntries(
      { ...checkedIn, status: "withdrawn" },
      preconditionOf("checkedIn", checkedIn),
      "cancelled",
      postGrabEntries(job.id).map((entry) =>
        entry.memo === "Refund"
          ? { ...entry, to: `REQUESTER:${org.id}` }
          : entry,
      ),
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    const row = data.events.find((r) => r.label === "Cancelled");
    expect(data.placedByName).toBe("Mia Member");
    expect(row?.person).toBe("Acme Ltd");
    expect(row?.person).not.toBe(data.placedByName);
    expect(row?.detail).toBe("Refund processing NZ$90.00 · Call-out NZ$30.00");
  });

  it("No-show 后到点自动取消：相关人是「System auto-cancel (No-show)」、退款未发出时按处理中显示（#3327）", async () => {
    const { route } = await loadRoute();
    // 判定 20:30 → 自动取消时限 = min(判定 + 2h, 窗口结束 22:00) = 22:00；
    // 分录落在时限上 → 系统自动取消。Refund Secured + Service Fee
    //（ADR 0022：No-show 全额退款）+ Refund Payment Fee（ADR 0033）→
    // 12_000 + 600 + 370 = 12_970（#2996：退款金额按三项合计）。
    const T_AUTO = new Date("2027-01-08T22:00:00Z");
    const job = await seedCancelledJob(
      (jobId) => [
        {
          at: T_AUTO,
          from: `SECURED:${jobId}`,
          to: "REQUESTER:requester-1",
          amount: 12_000,
          jobId,
          memo: "Refund Secured Amount",
        },
        {
          at: T_AUTO,
          from: "FEE",
          to: "REQUESTER:requester-1",
          amount: 600,
          jobId,
          memo: "Refund Service Fee",
        },
        {
          at: T_AUTO,
          from: "PAYMENT_FEE",
          to: "REQUESTER:requester-1",
          amount: 370,
          jobId,
          memo: "Refund Payment Fee",
        },
      ],
      { noShowAt: new Date("2027-01-08T20:30:00Z") },
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // 退款还没发出网关记录：与资金流水同口径按「Refund processing」
    // 显示（#3327，LEDG-005），非「已退」不接 Full refund。
    expect(data.events.find((row) => row.label === "Cancelled")).toEqual({
      label: "Cancelled",
      time: "9 Jan 2027, 11:00 am",
      person: "System auto-cancel (No-show)",
      detail: "Refund processing NZ$129.70",
    });
  });

  it("Worker 免责退出：相关人是 Worker 名、详情以「Worker exited」开头再接退款与 Call-out", async () => {
    const { route } = await loadRoute();
    // 免责退出在 Assignment 上留 Variation.withdrawnAt（#402）；分录与
    // Requester 取消完全相同（分不出取消方，退出身份由 Assignment 推导）。
    const job = await seedCancelledJob(postGrabEntries, {
      variations: [
        {
          amount: 2_000,
          status: "rejected",
          note: { text: "More work", lang: "en" },
          proposedAt: new Date("2027-01-02T00:00:00Z"),
          respondedAt: T_CANCEL,
          withdrawnAt: T_CANCEL,
        },
      ],
    });
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.events.find((row) => row.label === "Cancelled")).toEqual({
      label: "Cancelled",
      time: "9 Jan 2027, 10:00 am",
      person: "Worker 1",
      detail: "Worker exited · Refund processing NZ$90.00 · Call-out NZ$30.00",
    });
  });

  it("退款网关失败：取消行按「Refund failed」显示、不接 Full refund（#3327，LEDG-005）", async () => {
    const { route } = await loadRoute();
    const job = await seedCancelledJob(postGrabEntries);
    const repo = state.repo!;
    const entries = await repo.listLedgerEntries();
    const refundEntry = entries.find(
      (candidate) => candidate.jobId === job.id && candidate.memo === "Refund",
    );
    expect(refundEntry).toBeDefined();
    // 与资金流水同一份写入路径：网关退款记录 + failed 事件行。
    await repo.recordGatewayRefund({
      ledgerEntryId: refundEntry!.id,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: 9_000,
      reference: "re_fail_1",
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_fail_1",
      paymentIntentId: "pi_1",
      amount: 9_000,
      origin: "platform",
      status: "failed",
      at: new Date("2027-01-08T23:00:00Z"),
    });
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.events.find((row) => row.label === "Cancelled")).toEqual({
      label: "Cancelled",
      time: "9 Jan 2027, 10:00 am",
      person: "Requester 1",
      detail: "Refund failed NZ$90.00 · Call-out NZ$30.00",
    });
  });

  it("已取消的 Job：Worker / Requester 页面与 .data 请求仍 403", async () => {
    const { route } = await loadRoute();
    const job = await seedCancelledJob(postGrabEntries);
    const { commitLogin } = await import("../auth/session.server");

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      for (const url of [
        `http://x/operator/jobs/${job.id}`,
        `http://x/operator/jobs/${job.id}.data`,
      ]) {
        const caught = await catchThrown(() =>
          route.loader(loaderArgs(job.id, { Cookie: cookie }, url)),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      }
    }
  });

  it("已取消但没有取消分录（脏数据）：时间列是「—」、详情是「时间未记录」文案，不报错", async () => {
    const { route } = await loadRoute();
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
      status: "cancelled",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.events.at(-1)).toEqual({
      label: "Cancelled",
      time: "—",
      person: "Requester 1",
      detail: "Cancelled (time not recorded)",
    });
  });
});

// #3795（CAN-025/CAN-042）：无人抢单过期的工单，事件记录补「已过期」与
// 过期退款两行。金额推导在 app/operator/job-event-timeline.test.ts，这
// 里只测路由接线：两行下发、相关人是系统、退款金额文案与取消行同一
// 格式（#3327 同口径）、zh-CN 文案、开工后放弃的过期单不下发。
describe("/operator/jobs/:jobId loader：过期事件下发（#3795）", () => {
  const T_EXPIRE = new Date("2027-01-08T22:00:00Z"); // 9 Jan 2027, 11:00 am NZDT

  /**
   * 造一张无人抢、到点过期的 Job（status 直接过期，账本按入参落分录，
   * 分录与到期规则写的 refundEntriesForJob 同形状）。
   */
  async function seedExpiredJob(
    entries: (jobId: string) => NewLedgerEntry[] = (jobId) => [
      {
        at: T_EXPIRE,
        from: `SECURED:${jobId}`,
        to: "REQUESTER:requester-1",
        amount: 12_000,
        jobId,
        memo: "Refund Secured Amount",
      },
      {
        at: T_EXPIRE,
        from: "FEE",
        to: "REQUESTER:requester-1",
        amount: 600,
        jobId,
        memo: "Refund Service Fee",
      },
      {
        at: T_EXPIRE,
        from: "PAYMENT_FEE",
        to: "REQUESTER:requester-1",
        amount: 370,
        jobId,
        memo: "Refund Payment Fee",
      },
    ],
  ) {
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
      status: "expired",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    for (const entry of entries(job.id)) {
      await repo.appendLedgerEntry(entry);
    }
    return job;
  }

  it("无人抢单过期：下发「已过期」与过期退款两行，相关人是系统、退款金额与取消行同一格式", async () => {
    const { route } = await loadRoute();
    const job = await seedExpiredJob();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // 时间线末尾恰是这两行；退款没发出网关记录：与资金流水同口径按
    // 「Refund processing」显示（#3327，LEDG-005）——与取消行的退款段
    // 同一格式，金额是三项合计 12_970。
    expect(data.events.slice(-2)).toEqual([
      {
        label: "Expired",
        time: "9 Jan 2027, 11:00 am",
        person: "System",
        detail: null,
      },
      {
        label: "Expired refund",
        time: "9 Jan 2027, 11:00 am",
        person: "System",
        detail: "Refund processing NZ$129.70",
      },
    ]);
  });

  it("zh-CN：两行下发中文事件名，相关人「系统」", async () => {
    const { route } = await loadRoute();
    const job = await seedExpiredJob();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    // lang cookie 是签名的，不能手拼（写法同 requester.jobs.$jobId.test.ts）。
    const { serializeLangCookie } = await import("../i18n/lang.server");
    const langCookie = await serializeLangCookie("zh-CN");

    const data = await route.loader(
      loaderArgs(job.id, { Cookie: `${cookie}; ${langCookie}` }),
    );

    expect(data.events.slice(-2).map((row) => row.label)).toEqual([
      "已过期",
      "过期退款",
    ]);
    expect(
      data.events.slice(-2).every((row) => row.person === "系统"),
    ).toBe(true);
  });

  it("开工后放弃（Abandonment）导致的过期单：不下发这两行", async () => {
    const { route } = await loadRoute();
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
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-02T00:00:00Z"));
    const [grabbed] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    // 开工后放弃走生产同一条转移：Assignment 置 withdrawn + abandonedAt
    //（窗口开始之后）、Job 转 expired，退 Secured 净额的 Abandonment 分录
    // 一并落库（不是整单退款那三种 memo）。
    await repo.transitionAssignmentAndJobWithEntries(
      {
        ...grabbed!,
        status: "withdrawn",
        checkedInAt: new Date("2027-01-08T20:05:00Z"),
        abandonedAt: new Date("2027-01-08T20:30:00Z"),
      },
      preconditionOf("grabbed", grabbed!),
      "expired",
      [
        {
          at: new Date("2027-01-08T20:30:00Z"),
          from: `SECURED:${job.id}`,
          to: "REQUESTER:requester-1",
          amount: 12_000,
          jobId: job.id,
          memo: "Refund Secured Amount (Abandonment)",
        },
      ],
    );
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // expired 两行不出现，放弃行照常下发（先断言存在，否定断言才不空过）。
    expect(data.events.some((row) => row.label === "Abandoned")).toBe(true);
    expect(data.events.some((row) => row.label === "Expired")).toBe(false);
    expect(data.events.some((row) => row.label === "Expired refund")).toBe(
      false,
    );
  });

  it("退款分录缺失（脏数据）：时间列是「—」、详情是「时间未记录」文案，不报错", async () => {
    const { route } = await loadRoute();
    const job = await seedExpiredJob(() => []);
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.events.slice(-2)).toEqual([
      {
        label: "Expired",
        time: "—",
        person: "System",
        detail: "Expired (time not recorded)",
      },
      {
        label: "Expired refund",
        time: "—",
        person: "System",
        detail: "Expired (time not recorded)",
      },
    ]);
  });
});

// #3024：Dispute 事件行的 loader 下发契约。事件编排与口径在
// app/operator/job-event-timeline.test.ts 与 app/operator/job-detail.test.ts；
// 这里只测路由接线：事件名按语言下发、相关人取 DisputeRecord 上留痕
// 操作人的名字（一次批量取）。造数走真实门面（mock 提供的内存
// Disputes），裁决留痕的时刻是运行当下——fixture 的 disputedAt 用过去的
// 时刻，时间线才按 提交 → 裁决 排序。
describe("/operator/jobs/:jobId loader：Dispute 事件下发（#3024）", () => {
  const T_GRAB = new Date("2026-12-20T00:00:00Z"); // 20 Dec 2026, 1:00 pm NZDT
  const T_RAISE = new Date("2026-12-22T02:00:00Z"); // 22 Dec 2026, 3:00 pm NZDT

  /** 造一张进 disputed 的 Job：Worker Grab 后存储直写推进 disputed。 */
  async function seedDisputedJob() {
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
        start: new Date("2026-12-26T20:00:00Z"),
        end: new Date("2026-12-26T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2026-12-01T00:00:00Z"),
    });
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await repo.claimJob(job.id, "worker-1", T_GRAB);
    const [stored] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    await repo.transitionAssignment(
      { ...stored!, status: "disputed", disputedAt: T_RAISE },
      preconditionOf("grabbed", stored!),
    );
    return { job, assignment: stored! };
  }

  /** 裁决留痕的操作人建成真用户（带姓名），相关人断言才有名字可查。 */
  async function seedOperators() {
    const repo = state.repo!;
    await repo.createUser({
      id: "op-1",
      phone: "+64210000007",
      role: "operator",
    });
    await repo.updateUserDisplayName("op-1", "Operator One");
    await repo.createUser({
      id: "fin-1",
      phone: "+64210000008",
      role: "operator",
    });
    await repo.updateUserDisplayName("fin-1", "Finance One");
  }

  it("general Operator（en）：Dispute 提交与返工指令两行按时间排，相关人是发起 Worker 与下达运营", async () => {
    const { route } = await loadRoute();
    const { job, assignment } = await seedDisputedJob();
    await seedOperators();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const { getServerDisputes } = await import("../core/marketplace.server");
    const disputes = getServerDisputes();
    await disputes.recordRaise("worker-1", assignment.id, {
      statement: { text: "I finished the hedge.", lang: "en" },
      photos: [],
    });
    await disputes.orderRework("op-1", assignment.id);

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.events.map((row) => [row.label, row.person])).toEqual([
      ["Grab", "Worker 1"],
      ["Dispute raised", "Worker 1"],
      ["Rework ordered", "Operator One"],
    ]);
    // Dispute 提交的时刻是 Assignment.disputedAt（服务端格式化成串）。
    expect(data.events[1]!.time).toBe("22 Dec 2026, 3:00 pm");
  });

  it("资金类裁决经财务确认（zh）：裁决提交、财务确认、裁决生效三行，相关人分别是提交人、确认财务、确认财务（#3366）", async () => {
    const { route } = await loadRoute();
    const { job, assignment } = await seedDisputedJob();
    await seedOperators();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    // Operator 的用户语言设为 zh：getLang 按 users.lang 优先（中英都显示
    // 新事件是本票的验收标准 3）。
    await state.repo!.updateUserLang("operator-2", "zh-CN");
    const { getServerDisputes } = await import("../core/marketplace.server");
    const disputes = getServerDisputes();
    await disputes.recordRaise("worker-1", assignment.id, {
      statement: { text: "凭据说明", lang: "zh-CN" },
      photos: [],
    });
    await disputes.submitMoneyVerdict("op-1", assignment.id, {
      kind: "refundRequester",
    });
    await disputes.confirmVerdict("fin-1", assignment.id);

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.events.map((row) => [row.label, row.person])).toEqual([
      ["抢单", "工人 1"],
      ["Dispute 提交", "工人 1"],
      ["裁决提交", "Operator One"],
      ["财务确认", "Finance One"],
      // 裁决生效的相关人是确认裁决的 finance 运营（R5-19，#3366）。
      ["裁决生效", "Finance One"],
    ]);
    expect(data.events[1]!.time).toBe("2026年12月22日 15:00");
  });

  it("相关人一次批量取：getUsersByIds 只调一次（#1101，含 Dispute 操作人）", async () => {
    const { route } = await loadRoute();
    const { job, assignment } = await seedDisputedJob();
    await seedOperators();
    const cookie = await createOperator("operator-2", "+64210000005", "general");
    const { getServerDisputes } = await import("../core/marketplace.server");
    await getServerDisputes().recordRaise("worker-1", assignment.id, {
      statement: { text: "Wrongly rejected.", lang: "en" },
      photos: [],
    });
    await getServerDisputes().orderRework("op-1", assignment.id);
    const spy = vi.spyOn(state.repo!, "getUsersByIds");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // Worker 1、Operator One 都按批量的名字解析（不是 id 回落）。
    expect(data.events.map((row) => row.person)).toContain("Worker 1");
    expect(data.events.map((row) => row.person)).toContain("Operator One");
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

// #3050：放弃事件带 Variation 退款三项与合计的 loader 下发契约。推导在
// app/operator/job-event-timeline.test.ts；这里测路由按语言拼串：两次
// 开始前放弃各归各（金额不同、其中一次没有支付手续费分录），没有退款
// 的放弃行只有分档文案。事件编排与文案键在服务端完成，断言 detail 整串。
describe("/operator/jobs/:jobId loader：放弃事件的 Variation 退款（#3050）", () => {
  const T_GRAB_1 = new Date("2027-01-02T00:00:00Z");
  const T_ABANDON_A = new Date("2027-01-03T00:00:00Z"); // 距开始 5+ 天，light
  const T_REOPEN_A = new Date("2027-01-03T06:00:00Z");
  const T_GRAB_2 = new Date("2027-01-04T00:00:00Z");
  const T_ABANDON_B = new Date("2027-01-08T19:50:00Z"); // 距开始 10 分钟，heavy
  const T_REOPEN_B = new Date("2027-01-08T19:52:00Z");
  const T_GRAB_3 = new Date("2027-01-08T19:55:00Z");
  const T_ABANDON_C = new Date("2027-01-08T20:10:00Z"); // 开始后，afterStart
  const T_REOPEN_C = new Date("2027-01-08T20:12:00Z");

  /**
   * #3048 会写的 Variation 退款分录（abandonmentVariationRefundEntries，
   * 与生产写入同 memo、同形状），at 就是该次放弃的时刻。
   */
  function variationRefundEntries(
    jobId: string,
    assignmentId: string,
    at: Date,
    amounts: { amount: number; fee: number; paymentFee: number },
  ): NewLedgerEntry[] {
    return abandonmentVariationRefundEntries({
      topUps: [
        {
          id: "tu-fixture",
          jobId,
          kind: "variation",
          assignmentId,
          variationIndex: 0,
          status: "applied",
          createdAt: at,
          updatedAt: at,
          ...amounts,
        },
      ],
      assignmentId,
      requesterId: "requester-1",
      jobId,
      at,
    });
  }

  /**
   * 造一张三次放弃的 Job：worker-1 开始前放弃（三项全退）、worker-2
   * 开始前放弃（支付手续费为 0 没写分录）、worker-3 开工后放弃（没有
   * 退款）。每次放弃 → Job 回 open 都是一次转移，分录随转移同笔写入。
   */
  async function seedThreeAbandons() {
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
      addressStreet: "12 Main Street",
      addressSuburb: "Parnell",
      addressCity: "Auckland",
      addressPostcode: "1010",
    });
    for (const [id, phone] of [
      ["worker-1", "+64210000002"],
      ["worker-2", "+64210000003"],
      ["worker-3", "+64210000006"],
    ] as const) {
      await repo.createUser({ id, phone, role: "worker" });
    }
    // 放弃 + 重新放出是一次转移（写法同上面 #2821 的 seedThreeAssignments）。
    await repo.claimJob(job.id, "worker-1", T_GRAB_1);
    const first = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id,
    )!;
    await repo.transitionAssignmentAndJobWithEntries(
      { ...first, status: "withdrawn", abandonedAt: T_ABANDON_A },
      preconditionOf("grabbed", first),
      "open",
      variationRefundEntries(job.id, first.id, T_ABANDON_A, {
        amount: 1_000,
        fee: 50,
        paymentFee: 10,
      }),
      { reopenedAt: T_REOPEN_A },
    );
    await repo.claimJob(job.id, "worker-2", T_GRAB_2);
    const second = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id && a.abandonedAt === undefined,
    )!;
    await repo.transitionAssignmentAndJobWithEntries(
      { ...second, status: "withdrawn", abandonedAt: T_ABANDON_B },
      preconditionOf("grabbed", second),
      "open",
      variationRefundEntries(job.id, second.id, T_ABANDON_B, {
        amount: 2_000,
        fee: 100,
        paymentFee: 0,
      }),
      { reopenedAt: T_REOPEN_B },
    );
    await repo.claimJob(job.id, "worker-3", T_GRAB_3);
    const third = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id && a.abandonedAt === undefined,
    )!;
    await repo.transitionAssignmentAndJobWithEntries(
      { ...third, status: "withdrawn", abandonedAt: T_ABANDON_C },
      preconditionOf("grabbed", third),
      "open",
      [],
      { reopenedAt: T_REOPEN_C },
    );
    return job;
  }

  it("general Operator：三次放弃的详情按各自退款下发，无退款的只有分档文案", async () => {
    const { route } = await loadRoute();
    const job = await seedThreeAbandons();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    const abandons = data.events.filter((row) => row.label === "Abandoned");
    // 三行放弃都下发（否定断言的目标存在且唯一，#1101）。
    expect(abandons).toHaveLength(3);
    // worker-1：三项都有，detail 整串（金额 1_000/50/10 分，合计 1_060 分）。
    expect(abandons[0]!.detail).toBe(
      "24+ hours before the time window · Variation amount refund NZ$10.00" +
        " · Variation Service Fee refund NZ$0.50" +
        " · Variation Payment Fee refund NZ$0.10 · Total refund NZ$10.60",
    );
    // worker-2：支付手续费没写分录，detail 不含 payment fee 段
    //（金额 2_000/100 分，合计只算两项 2_100 分）。
    expect(abandons[1]!.detail).toBe(
      "Less than 24 hours before the time window" +
        " · Variation amount refund NZ$20.00 · Variation Service Fee refund NZ$1.00" +
        " · Total refund NZ$21.00",
    );
    // worker-3：开工后放弃、没有退款，只有分档文案、不出现金额。
    expect(abandons[2]!.detail).toBe("After the time window started");
  });
});
