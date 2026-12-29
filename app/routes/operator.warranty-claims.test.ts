// /operator/warranty-claims 与 /operator/warranty-claims/:claimId 的
// loader 契约（#1544，质保 4a/6）：运营后台的只读 Warranty Claim 队列与
// 详情页。两种权限的 Operator 都放行（ADR 0006：非资金功能不区分档位），
// 权限列空值 / 脏值也放行；未登录 302 到登录页、Worker / Requester 403
//（页面与 .data 请求都挡，队列和详情各测一遍）。行拼装在
// app/operator/warranty-claims.test.ts，这里只测路由接线：四种队列状态的
// 行（#3328 起 recoveryEscalated 也在默认队列）、详情的说明与返修单、
// Claim 不存在的 404。mock 写法照
// app/routes/operator.disputes.test.ts。
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route as ListRoute } from "./+types/operator.warranty-claims";
import type { Route as DetailRoute } from "./+types/operator.warranty-claims.$claimId";
import {
  InMemoryWarrantyClaimStore,
  type NewWarrantyClaim,
  type NewWarrantyDispute,
  type WarrantyClaim,
} from "../core/warranty-claim";
import { InMemoryRepository } from "../core/fakes";
import { countingProxy } from "../test/counting-proxy";
import { headingTagsByName, linkHrefsByName } from "../test/markup";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // getServerWarrantyClaims 与测试共用的 store：懒建挂到 state——vi.mock
  // 工厂的结果跨 resetModules 缓存，不能在工厂体里建；beforeEach 清掉即与
  // repo 同轮换新（写法同 app/routes/operator.disputes.test.ts）。传 repo
  // 当账本：测试里用 store.assignRepair 造带返修单的 Claim。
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
// 只提供 getServerWarrantyClaims：内存 store 组装（InMemoryWarrantyClaimStore
// 在 core，不在 fakes）。
vi.mock("../core/marketplace.server", async () => {
  const { createWarrantyClaims } = await import("../core/warranty-claim");
  const { FakeClock, InMemoryPhotoStore } = await import("../core/fakes");
  return {
    getServerWarrantyClaims: () =>
      createWarrantyClaims({
        clock: new FakeClock(new Date()),
        repo: state.repo!,
        store: claimStore(),
        // 质保期 Dispute 的照片上传（#1334）
        photos: new InMemoryPhotoStore(),
      }),
    // 详情页 loader 另查 listByAssignment 判断另派是否被挡（#1698），
    // 与上面共用同一份内存 store。
    getServerWarrantyClaimStore: () => claimStore(),
  };
});

/** 测试与 getServerWarrantyClaims 共用的 claim store：懒建——造数据发生在
 *  路由 loader 之前，不能等 loader 第一次调用时才建。 */
function claimStore(): InMemoryWarrantyClaimStore {
  return (state.claimStore ??= new InMemoryWarrantyClaimStore(state.repo));
}

async function loadRoutes() {
  vi.resetModules();
  const list = await import("./operator.warranty-claims");
  const detail = await import("./operator.warranty-claims.$claimId");
  return { list, detail };
}

const PAGE_URL = "http://x/operator/warranty-claims";
const DATA_URL = "http://x/operator/warranty-claims.data";
function detailArgs(
  claimId: string,
  suffix: string,
  headers: Record<string, string> = {},
): DetailRoute.LoaderArgs {
  return {
    request: new Request(`http://x/operator/warranty-claims/${claimId}${suffix}`, {
      headers,
    }),
    params: { claimId },
    context: {},
  } as DetailRoute.LoaderArgs;
}

function listArgs(
  headers: Record<string, string> = {},
  url: string = PAGE_URL,
): ListRoute.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    params: {},
    context: {},
  } as ListRoute.LoaderArgs;
}

type DetailRoutes = Awaited<ReturnType<typeof loadRoutes>>["detail"];
type DetailLoaderData = Awaited<ReturnType<DetailRoutes["loader"]>>;

/** 用 loader 的真实输出渲染详情页静态标记（写法照
 *  operator.disputes.warranty.$claimId.test.ts 的 renderPage）。 */
function renderDetailPage(
  component: ComponentType,
  loaderData: DetailLoaderData,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.warranty-claims.$claimId",
      path: "/operator/warranty-claims/:claimId",
      Component: component,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: [`/operator/warranty-claims/${loaderData.claimId}`],
      hydrationData: {
        loaderData: {
          "routes/operator.warranty-claims.$claimId": loaderData,
        },
      },
    }),
  );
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

/** 详情页门禁用的 Claim id：beforeEach 里造一张 refused Claim 后记下来
 *  （id 由 store 分配）。 */
let gatedClaimId = "claim-1";

/** 队列、详情两个 loader 的页面请求与 .data 请求：门禁对每一个都要成立。 */
const GATE_TARGETS = [
  {
    name: "队列页 /operator/warranty-claims",
    page: PAGE_URL,
    data: DATA_URL,
    load: (
      routes: Awaited<ReturnType<typeof loadRoutes>>,
      headers: Record<string, string>,
      url: string,
    ) => routes.list.loader(listArgs(headers, url)),
  },
  {
    name: "详情页 /operator/warranty-claims/:claimId",
    // getter：门禁的 beforeEach 造完 Claim 才有 id。
    get page() {
      return `http://x/operator/warranty-claims/${gatedClaimId}`;
    },
    get data() {
      return `http://x/operator/warranty-claims/${gatedClaimId}.data`;
    },
    load: (
      routes: Awaited<ReturnType<typeof loadRoutes>>,
      headers: Record<string, string>,
      url: string,
    ) =>
      routes.detail.loader(
        detailArgs(gatedClaimId, url.endsWith(".data") ? ".data" : "", headers),
      ),
  },
] as const;

/** Claim 所属 Job 的 id：saveJob 分配，seedJob 记下来（断言标题回落时用）。 */
let jobId = "";
// en：8 Dec 2026, 9:00 pm；zh-CN：2026年12月8日 21:00。
const RAISED_AT = new Date("2026-12-08T08:00:00.000Z");
// en：9 Dec 2026, 9:00 pm。
const ASSIGNED_AT = new Date("2026-12-09T08:00:00.000Z");
const DESCRIPTION = "Tap is leaking again after the repair.";
// Dispute 的发起时间与说明：说明不下发到详情页，断言在整份 loader 输出里
// 搜不到它（#2026）。
const DISPUTE_RAISED_AT = new Date("2026-12-10T08:00:00.000Z");
const DISPUTE_STATEMENT = "Worker broke the tap instead of fixing it.";

/** 造 Claim 所属的 Job（标题给列表与详情用）。 */
async function seedJob(title = "Fix kitchen tap"): Promise<void> {
  jobId = (
    await state.repo!.saveJob({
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
    })
  ).id;
}

/**
 * 直接走 store 端口造一张 Claim（路由只读，不经门面流转；id 由 store
 * 分配，用返回值）。
 */
async function seedClaim(
  overrides: Partial<NewWarrantyClaim> = {},
): Promise<WarrantyClaim> {
  return claimStore().insert({
    assignmentId: crypto.randomUUID(),
    jobId: jobId,
    requesterId: "requester-1",
    workerId: "worker-1",
    description: { text: DESCRIPTION, lang: "en" },
    status: "refused",
    raisedAt: RAISED_AT,
    respondedAt: new Date("2026-12-08T09:00:00.000Z"),
    ...overrides,
  });
}

/** refused 的 Claim 另派返修（reassigned，带 assigned 的返修单）。 */
async function seedRepair(
  claimId: string,
  overrides: Partial<{
    workerId: string;
    fee: number;
    status: "assigned" | "submitted" | "completed" | "timedOut" | "cancelled";
  }> = {},
): Promise<void> {
  const reassigned = await claimStore().assignRepair(
    claimId,
    ["refused"],
    { status: "reassigned" },
    {
      claimId,
      jobId: jobId,
      workerId: "worker-2",
      fee: 8000,
      status: "assigned",
      assignedBy: "operator-1",
      assignedAt: ASSIGNED_AT,
      ...overrides,
    },
    // 额度上限给足：同一个 Job 上会连派几张返修单（上限算法在 core 测）。
    { jobId: jobId, limit: 1_000_000 },
  );
  expect(reassigned?.status).toBe("reassigned");
}

/**
 * 直接走 store 端口给 Claim 造一条质保期 Dispute：不走门面 raiseDispute
 *（本文件的 FakeClock、Assignment 不全，过不了质保期判断）。发起人不传
 * 就是 Claim 的 Requester；传 resolvedAt / verdictKind 即已结案。
 */
async function seedDispute(
  claim: WarrantyClaim,
  overrides: Partial<NewWarrantyDispute> = {},
): Promise<void> {
  await claimStore().insertDispute({
    claimId: claim.id,
    assignmentId: claim.assignmentId,
    jobId: claim.jobId,
    raisedBy: claim.requesterId,
    raisedAt: DISPUTE_RAISED_AT,
    statement: { text: DISPUTE_STATEMENT, lang: "en" },
    photoRefs: [],
    ...overrides,
  });
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  state.claimStore = undefined;
});

// target.page / target.data 是 getter（详情页的 Claim id 在 beforeEach 里才有），所以每个
// 用例里现取 target.page / target.data，不在 describe 回调里解构。
describe.each(GATE_TARGETS)("$name loader：权限门禁", (target) => {
  // 放行用例要查得到 Claim；门禁用例带上它，证明被挡的请求不是「本来就
  // 没有」。外层 beforeEach 先跑（repo 已换新）。
  beforeEach(async () => {
    await seedJob();
    gatedClaimId = (await seedClaim()).id;
  });

  it("未登录：302 到 /login?redirectTo=<本页>", async () => {
    const routes = await loadRoutes();

    const caught = await catchThrown(() => target.load(routes, {}, target.page));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    const location = response.headers.get("Location")!;
    const redirectTo = new URL(location, "http://x").searchParams.get("redirectTo");
    expect(redirectTo).toBe(new URL(target.page).pathname);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，未登录也要跳登录页。
  it("未登录用 .data 请求：302 到登录页", async () => {
    const routes = await loadRoutes();

    const caught = await catchThrown(() => target.load(routes, {}, target.data));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
  });

  it("Worker 登录：403", async () => {
    const routes = await loadRoutes();
    const cookie = await createUserAndLogin(
      "worker-1",
      "+64210000002",
      "worker",
    );

    const caught = await catchThrown(() => target.load(routes, { Cookie: cookie }, target.page));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const routes = await loadRoutes();
    const cookie = await createUserAndLogin(
      "requester-1",
      "+64210000001",
      "requester",
    );

    const caught = await catchThrown(() => target.load(routes, { Cookie: cookie }, target.page));

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const routes = await loadRoutes();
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
        target.load(routes, { Cookie: cookie }, target.data),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  // 全部视图（#2950）的 URL 带查询串，门禁对页面与 .data 两种请求都要挡。
  it.each([
    ["Worker", "worker-1", "+64210000002", "worker"],
    ["Requester", "requester-1", "+64210000001", "requester"],
  ] as const)("%s 登录用 ?view=all 的页面与 .data 请求：同样 403", async (_who, id, phone, role) => {
    const routes = await loadRoutes();
    const cookie = await createUserAndLogin(id, phone, role);

    for (const url of [`${PAGE_URL}?view=all`, `${DATA_URL}?view=all`]) {
      const caught = await catchThrown(() =>
        routes.list.loader(listArgs({ Cookie: cookie }, url)),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it("general Operator：放行", async () => {
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const result = await target.load(routes, { Cookie: cookie }, target.page);

    // 过了门禁才有 loader 的返回值（被挡时上面已经抛出）。
    expect(result).toBeDefined();
    expect(JSON.stringify(result)).toContain(gatedClaimId);
  });

  it("finance Operator：同样放行（非资金功能不区分权限，ADR 0006）", async () => {
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const result = await target.load(routes, { Cookie: cookie }, target.page);

    expect(result).toBeDefined();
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
      [
        ["页面请求", target.page],
        [".data 请求", target.data],
      ].map(([kind, url]) => [label, kind, url, permission] as const),
    ),
  )(
    "权限列为 %s 的 Operator 用%s：放行",
    async (_label, _kind, url, permission) => {
      await seedJob();
      await seedClaim();
      const routes = await loadRoutes();
      const cookie = await createOperator("operator-dirty", "+64219941098");
      const repo = state.repo!;
      const getUser = repo.getUser.bind(repo);
      vi.spyOn(repo, "getUser").mockImplementation(async (id) => {
        const user = await getUser(id);
        return user === undefined
          ? user
          : { ...user, operatorPermission: permission as never };
      });

      const result = await target.load(routes, { Cookie: cookie }, url);

      expect(JSON.stringify(result)).toContain(gatedClaimId);
    },
  );
});

describe("/operator/warranty-claims loader：行接线", () => {
  /** 四种队列状态各一张，外加两张队列外的（open、closed）。 */
  async function seedQueue() {
    await seedJob();
    const refused = await seedClaim();
    const timedOut = await seedClaim({
      status: "timedOut",
      raisedAt: new Date("2026-12-10T08:00:00.000Z"),
      respondedAt: undefined,
      closedAt: new Date("2026-12-10T08:00:00.000Z"),
    });
    const reassigned = await seedClaim({
      raisedAt: new Date("2026-12-09T08:00:00.000Z"),
    });
    await seedRepair(reassigned.id);
    const escalated = await seedClaim({
      status: "recoveryEscalated",
      raisedAt: new Date("2026-12-11T08:00:00.000Z"),
    });
    const open = await seedClaim({ status: "open", respondedAt: undefined });
    const closed = await seedClaim({
      status: "closed",
      respondedAt: undefined,
      closedAt: new Date("2026-12-12T08:00:00.000Z"),
    });
    return { refused, timedOut, reassigned, escalated, open, closed };
  }

  it("general Operator：refused、timedOut、reassigned、recoveryEscalated 四种 Claim 各一行，按提出时间倒序（WAR-035，#3328）", async () => {
    const { refused, timedOut, reassigned, escalated } = await seedQueue();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.list.loader(listArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([
      {
        claimId: escalated.id,
        title: "Fix kitchen tap",
        requesterName: "Requester 1",
        workerName: "Worker 1",
        statusLabel: "Recovery of the refund escalated",
        raisedAt: "11 Dec 2026, 9:00 pm",
      },
      {
        claimId: timedOut.id,
        title: "Fix kitchen tap",
        requesterName: "Requester 1",
        workerName: "Worker 1",
        statusLabel: "Timed out",
        raisedAt: "10 Dec 2026, 9:00 pm",
      },
      {
        claimId: reassigned.id,
        title: "Fix kitchen tap",
        requesterName: "Requester 1",
        workerName: "Worker 1",
        statusLabel: "Reassigned",
        raisedAt: "9 Dec 2026, 9:00 pm",
      },
      {
        claimId: refused.id,
        title: "Fix kitchen tap",
        requesterName: "Requester 1",
        workerName: "Worker 1",
        statusLabel: "Refused",
        raisedAt: "8 Dec 2026, 9:00 pm",
      },
    ]);
  });

  it("finance Operator：看到同样的四种行", async () => {
    const { refused, timedOut, reassigned, escalated } = await seedQueue();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await routes.list.loader(listArgs({ Cookie: cookie }));

    expect(data.rows.map((row) => row.claimId)).toEqual([
      escalated.id,
      timedOut.id,
      reassigned.id,
      refused.id,
    ]);
    expect(data.rows.map((row) => row.statusLabel)).toEqual([
      "Recovery of the refund escalated",
      "Timed out",
      "Reassigned",
      "Refused",
    ]);
  });

  // 先断言队列外的两张确实在 store 里、行数恰好 3，否定断言才有定位
  //（#1101）。
  it("open、closed 等其他状态不出行", async () => {
    const { open, closed } = await seedQueue();
    expect(await claimStore().get(open.id)).toMatchObject({ status: "open" });
    expect(await claimStore().get(closed.id)).toMatchObject({
      status: "closed",
    });
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.list.loader(listArgs({ Cookie: cookie }));

    expect(data.view).toBe("queue");
    expect(data.rows).toHaveLength(4);
    const ids = data.rows.map((row) => row.claimId);
    expect(ids).not.toContain(open.id);
    expect(ids).not.toContain(closed.id);
  });

  // 全部视图（#2950，方案 B）：队列外的 Claim 也出行、带状态文案，能点进
  // 详情；默认队列的含义不变（上面的用例守住）。
  it("?view=all：六张 Claim 都出行、队列外状态带文案，按提出时间倒序", async () => {
    const { refused, timedOut, reassigned, escalated, open, closed } =
      await seedQueue();
    // 先断言两张队列外的确实在 store 里，「都出行」才有定位（#1101）。
    expect(await claimStore().get(open.id)).toMatchObject({ status: "open" });
    expect(await claimStore().get(closed.id)).toMatchObject({
      status: "closed",
    });
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.list.loader(
      listArgs({ Cookie: cookie }, `${PAGE_URL}?view=all`),
    );

    expect(data.view).toBe("all");
    expect(data.rows.map((row) => [row.claimId, row.statusLabel])).toEqual([
      [escalated.id, "Recovery of the refund escalated"],
      [timedOut.id, "Timed out"],
      [reassigned.id, "Reassigned"],
      [refused.id, "Refused"],
      // 同一提出时间的三张保持插入顺序（稳定排序）。
      [open.id, "Waiting for Worker response"],
      [closed.id, "Closed"],
    ]);
  });

  // ?view= 只认 "all"：白名单外的值（大小写不同、空串、脏值）一律回落
  // 默认队列（写法照 operator.jobs 的 ?status=bogus）。先断言默认队列的
  // 行在、再断言 closed 不在，否定断言才有定位（#1101）。
  it.each([
    ["?view=bogus", "?view=bogus"],
    ["?view=ALL（大小写不对）", "?view=ALL"],
    ["?view=（空值）", "?view="],
  ])("%s：回落默认队列，closed 不出行", async (_label, query) => {
    const { closed } = await seedQueue();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.list.loader(
      listArgs({ Cookie: cookie }, `${PAGE_URL}${query}`),
    );

    expect(data.view).toBe("queue");
    expect(data.rows).toHaveLength(4);
    expect(data.rows.map((row) => row.claimId)).not.toContain(closed.id);
  });

  it("没有队列内的 Claim：空列表", async () => {
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.list.loader(listArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([]);
  });

  it("zh-CN Operator：状态、人名、时间都用 zh-CN 文案", async () => {
    await seedQueue();
    const routes = await loadRoutes();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64210000004",
      role: "operator",
      operatorPermission: "finance",
      lang: "zh-CN",
    });
    const { commitLogin } = await import("../auth/session.server");
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const data = await routes.list.loader(listArgs({ Cookie: cookie }));

    expect(data.lang).toBe("zh-CN");
    expect(data.rows).toHaveLength(4);
    expect(data.rows[0]).toEqual({
      claimId: data.rows[0].claimId,
      title: "Fix kitchen tap",
      requesterName: "发单方 1",
      workerName: "工人 1",
      statusLabel: "Recovery 追偿已升级",
      raisedAt: "2026年12月11日 21:00",
    });
    expect(data.rows.map((row) => row.statusLabel)).toEqual([
      "Recovery 追偿已升级",
      "超时",
      "已另派",
      "已拒绝",
    ]);
  });

  it("非种子账号没有 displayName：Requester / Worker 显示 id 本身，不显示「Unknown user」（#1690）", async () => {
    await seedJob();
    await seedClaim({ requesterId: "requester-x", workerId: "worker-x" });
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.list.loader(listArgs({ Cookie: cookie }));

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0].requesterName).toBe("requester-x");
    expect(data.rows[0].workerName).toBe("worker-x");
    expect(JSON.stringify(data.rows)).not.toContain("Unknown user");
  });

  it("Job 已删（查不到标题）：标题回落 jobId，整页不 500", async () => {
    const claim = await seedClaim();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.list.loader(listArgs({ Cookie: cookie }));

    expect(data.rows).toEqual([
      {
        claimId: claim.id,
        title: jobId,
        requesterName: "Requester 1",
        workerName: "Worker 1",
        statusLabel: "Refused",
        raisedAt: "8 Dec 2026, 9:00 pm",
      },
    ]);
  });
});

// 名字口径（#1690，#1689 同款）：队列两列的 Requester / Worker 名按
// displayName → 种子预置名 → id 本身取，helper 是
// app/operator/user-names.ts 的 loadUserNames。
describe("/operator/warranty-claims loader：名字口径（#1690）", () => {
  it("有 displayName 的 Worker：行显示 displayName，不再是种子预置名", async () => {
    await seedJob();
    await state.repo!.createUser({
      id: "worker-d",
      phone: "+64210000006",
      role: "worker",
    });
    await state.repo!.updateUserDisplayName("worker-d", "Alice");
    await seedClaim({ workerId: "worker-d" });
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.list.loader(listArgs({ Cookie: cookie }));

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0].workerName).toBe("Alice");
  });

  it("查库次数固定：两列的 id 去重后一次批量取回，getUsersByIds 只调 1 次，不随行数增长（#1690）", async () => {
    await seedJob();
    // 三行共 6 个 id：requester-1 / worker-1 反复出现（去重后 2 个）。
    await seedClaim();
    await seedClaim({ status: "timedOut" });
    await seedClaim();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    const data = await routes.list.loader(listArgs({ Cookie: cookie }));

    expect(data.rows).toHaveLength(3);
    expect(counted.calls.getUsersByIds).toBe(1);
  });
});

// 详情页的名字口径（#1690）：Claim 的 Requester、原 Worker 与返修单
// Worker（取消另派确认弹窗的 Worker 行同源）按同一顺序取。
describe("/operator/warranty-claims/:claimId loader：名字口径（#1690）", () => {
  it("有 displayName：详情的 Worker 与返修单 Worker 显示 displayName，Requester（种子账号）仍显示预置名", async () => {
    await seedJob();
    await state.repo!.createUser({
      id: "worker-d",
      phone: "+64210000006",
      role: "worker",
    });
    await state.repo!.updateUserDisplayName("worker-d", "Alice");
    const claim = await seedClaim({ workerId: "worker-d" });
    await seedRepair(claim.id, { workerId: "worker-d" });
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data.requesterName).toBe("Requester 1");
    expect(data.workerName).toBe("Alice");
    expect(data.repair?.workerName).toBe("Alice");
  });

  it("非种子账号没有 displayName：Requester / Worker / 返修单 Worker 显示 id 本身，不显示「Unknown user」", async () => {
    await seedJob();
    await state.repo!.createUser({
      id: "requester-x",
      phone: "+64210000007",
      role: "requester",
    });
    await state.repo!.createUser({
      id: "worker-x",
      phone: "+64210000008",
      role: "worker",
    });
    const claim = await seedClaim({
      requesterId: "requester-x",
      workerId: "worker-x",
    });
    await seedRepair(claim.id, { workerId: "worker-x" });
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data.requesterName).toBe("requester-x");
    expect(data.workerName).toBe("worker-x");
    expect(data.repair?.workerName).toBe("worker-x");
    expect(JSON.stringify(data)).not.toContain("Unknown user");
  });

  it("查库次数固定：三处 id 去重后一次批量取回，getUsersByIds 只调 1 次；Dispute 一次 getDisputeByClaim，不随 Claim、Dispute 的数量增长（#1690、#2026）", async () => {
    await seedJob();
    const claim = await seedClaim();
    await seedRepair(claim.id);
    // 另两张 Claim 各带一条 Dispute：详情页的查库次数不该随之增长。
    for (const workerId of ["worker-3", "worker-4"]) {
      await seedDispute(await seedClaim({ workerId }));
    }
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;
    // claim store 另包一层：门面每次调用时才取 store，换上 proxy 后的
    // getDisputeByClaim 计得进来（#2026）。
    const countedStore = countingProxy(claimStore());
    state.claimStore = countedStore.proxy;

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data.workerName).toBe("Worker 1");
    expect(counted.calls.getUsersByIds).toBe(1);
    expect(countedStore.calls.getDisputeByClaim).toBe(1);
  });
});

describe("/operator/warranty-claims/:claimId loader：详情", () => {
  it("general Operator：没有返修单的 refused Claim，逐字段下发", async () => {
    await seedJob();
    const claim = await seedClaim();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data).toEqual({
      lang: "en",
      // 默认队列（不带 ?from）：返回链接不带 query（#2983），fromAll 是 false。
      backHref: "/operator/warranty-claims",
      fromAll: false,
      claimId: claim.id,
      jobId: jobId,
      title: "Fix kitchen tap",
      requesterName: "Requester 1",
      workerName: "Worker 1",
      statusLabel: "Refused",
      raisedAt: "8 Dec 2026, 9:00 pm",
      description: DESCRIPTION,
      descriptionLangLabel: "English",
      repair: null,
      repairSubmittedAt: null,
      repairPhotos: [],
      repairNote: null,
      // #1546：普通运营没有表单入口；Claim 是 refused，财务能另派。
      // #1698：没有别的 Claim 挡住另派。
      isFinance: false,
      canAssign: true,
      canCancel: false,
      blockingClaimId: null,
      // Claim 没有质保期 Dispute：不出「查看 Dispute」链接（#2026）。
      hasWarrantyDispute: false,
    });
  });

  it("finance Operator：reassigned Claim 带返修单（工人、返修费、状态、指派时间）", async () => {
    await seedJob();
    const claim = await seedClaim();
    await seedRepair(claim.id);
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data).toEqual({
      lang: "en",
      backHref: "/operator/warranty-claims",
      fromAll: false,
      claimId: claim.id,
      jobId: jobId,
      title: "Fix kitchen tap",
      requesterName: "Requester 1",
      workerName: "Worker 1",
      statusLabel: "Reassigned",
      raisedAt: "8 Dec 2026, 9:00 pm",
      description: DESCRIPTION,
      descriptionLangLabel: "English",
      // #1546：返修单带 id（取消表单带回），财务能取消这张 assigned 的返修单。
      repair: {
        id: (await claimStore().getRepairByClaim(claim.id))!.id,
        workerName: "Worker 2",
        fee: "NZ$80.00",
        statusLabel: "Assigned",
        assignedAt: "9 Dec 2026, 9:00 pm",
      },
      repairSubmittedAt: null,
      repairPhotos: [],
      repairNote: null,
      isFinance: true,
      canAssign: false,
      canCancel: true,
      // 挡住另派的是这张 Claim 自己（reassigned），不算别的 Claim（#1698）。
      blockingClaimId: null,
      hasWarrantyDispute: false,
    });
  });

  it("返修单的五种状态各有文案（已指派 / 已提交 / 已完成 / 超时 / 已取消）", async () => {
    await seedJob();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    const labels: Array<Record<string, string>> = [];
    for (const status of [
      "assigned",
      "submitted",
      "completed",
      "timedOut",
      "cancelled",
    ] as const) {
      const claim = await seedClaim();
      await seedRepair(claim.id, { status });

      const data = await routes.detail.loader(
        detailArgs(claim.id, "", { Cookie: cookie }),
      );

      labels.push({ [status]: data.repair?.statusLabel ?? "(none)" });
    }

    expect(labels).toEqual([
      { assigned: "Assigned" },
      { submitted: "Submitted" },
      { completed: "Completed" },
      { timedOut: "Timed out" },
      { cancelled: "Cancelled" },
    ]);
  });

  it("zh-CN Operator：人名、状态、金额、时间、原文语言都用 zh-CN 文案", async () => {
    await seedJob();
    const claim = await seedClaim({
      description: { text: "修完以后水龙头又漏了。", lang: "zh-CN" },
    });
    await seedRepair(claim.id);
    const routes = await loadRoutes();
    await state.repo!.createUser({
      id: "operator-1",
      phone: "+64210000004",
      role: "operator",
      operatorPermission: "finance",
      lang: "zh-CN",
    });
    const { commitLogin } = await import("../auth/session.server");
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data).toEqual({
      lang: "zh-CN",
      backHref: "/operator/warranty-claims",
      fromAll: false,
      claimId: claim.id,
      jobId: jobId,
      title: "Fix kitchen tap",
      requesterName: "发单方 1",
      workerName: "工人 1",
      statusLabel: "已另派",
      raisedAt: "2026年12月8日 21:00",
      description: "修完以后水龙头又漏了。",
      descriptionLangLabel: "简体中文",
      repair: {
        id: (await claimStore().getRepairByClaim(claim.id))!.id,
        workerName: "工人 2",
        fee: "NZ$80.00",
        statusLabel: "已指派",
        assignedAt: "2026年12月9日 21:00",
      },
      repairSubmittedAt: null,
      repairPhotos: [],
      repairNote: null,
      isFinance: true,
      canAssign: false,
      canCancel: true,
      blockingClaimId: null,
      hasWarrantyDispute: false,
    });
  });

  // 返回链接跟随来源（#2983）：?from=all 回全部视图，无 from 回默认队列。
  it("来源 ?from=all：backHref 带 ?view=all；无 from：backHref 不带 query", async () => {
    await seedJob();
    const claim = await seedClaim();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const fromAll = await routes.detail.loader(
      detailArgs(claim.id, "?from=all", { Cookie: cookie }),
    );
    const noFrom = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(fromAll.backHref).toBe("/operator/warranty-claims?view=all");
    expect(noFrom.backHref).toBe("/operator/warranty-claims");
  });

  // from 的非法取值一律回落默认队列的返回链接（#2983 验收标准 2）：
  // 大小写、空白、控制字符、斜杠、协议形式、全角近形、空串、超长串、
  // 重复键（多值取不到「恰好一个」）。
  it("from 非法值：backHref 一律是 /operator/warranty-claims", async () => {
    await seedJob();
    const claim = await seedClaim();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const suffixes = [
      "?from=ALL",
      "?from=%20all",
      "?from=%09all",
      "?from=%0Aall",
      "?from=%0Dall",
      "?from=%00",
      "?from=%7F",
      "?from=//all",
      "?from=https://evil.example",
      "?from=ａｌｌ",
      "?from=",
      `?from=${"a".repeat(400)}`,
      "?from=all&from=all",
    ];
    for (const suffix of suffixes) {
      const data = await routes.detail.loader(
        detailArgs(claim.id, suffix, { Cookie: cookie }),
      );
      expect(data.backHref, suffix).toBe("/operator/warranty-claims");
    }
  });

  it("Claim 不在队列的三种状态里（open）：详情照常，状态行出具体文案（#2950）", async () => {
    await seedJob();
    const claim = await seedClaim({ status: "open", respondedAt: undefined });
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data.statusLabel).toBe("Waiting for Worker response");
    expect(data.description).toBe(DESCRIPTION);
    expect(data.repair).toBeNull();
  });

  it("说明的原文语言不是 en / zh-CN（如 fr）：不标语言，说明原文照常显示", async () => {
    await seedJob();
    const claim = await seedClaim({
      description: { text: "Le robinet fuit de nouveau.", lang: "fr" },
    });
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data.descriptionLangLabel).toBeNull();
    expect(data.description).toBe("Le robinet fuit de nouveau.");
  });

  it("Claim 不存在：404", async () => {
    await seedJob();
    await seedClaim();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const caught = await catchThrown(() =>
      routes.detail.loader(
        detailArgs("no-such-claim", "", { Cookie: cookie }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });
});

describe("/operator/warranty-claims/:claimId 渲染：查看 Dispute 的链接（#2026）", () => {
  it("general Operator：Claim 有未结案的质保期 Dispute：Claim 卡片出「View dispute」链接指向证据页，Dispute 的说明不下发到本页", async () => {
    await seedJob();
    const claim = await seedClaim();
    await seedDispute(claim);
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    // loader 只下发布尔：Dispute 的说明留在证据页（#2025），不进本页数据。
    expect(data.hasWarrantyDispute).toBe(true);
    expect(JSON.stringify(data)).not.toContain(DISPUTE_STATEMENT);

    const html = renderDetailPage(routes.detail.default, data);
    expect(linkHrefsByName(html, "View dispute")).toEqual([
      `/operator/disputes/warranty/${claim.id}`,
    ]);
  });

  it("finance Operator：已结案的质保期 Dispute 也算：链接照常出（证据页只读）", async () => {
    await seedJob();
    const claim = await seedClaim();
    await seedDispute(claim, {
      verdictKind: "refund",
      amountCents: 5000,
      submittedBy: "operator-1",
      submittedAt: DISPUTE_RAISED_AT,
      confirmedBy: "operator-1",
      resolvedAt: DISPUTE_RAISED_AT,
    });
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data.hasWarrantyDispute).toBe(true);
    const html = renderDetailPage(routes.detail.default, data);
    expect(linkHrefsByName(html, "View dispute")).toEqual([
      `/operator/disputes/warranty/${claim.id}`,
    ]);
  });

  it("没有 Dispute：Claim 卡片存在且唯一，没有「View dispute」链接", async () => {
    await seedJob();
    const claim = await seedClaim();
    const routes = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const data = await routes.detail.loader(
      detailArgs(claim.id, "", { Cookie: cookie }),
    );

    expect(data.hasWarrantyDispute).toBe(false);
    const html = renderDetailPage(routes.detail.default, data);
    // 否定断言前先确认 Claim 卡片渲染出来了（存在且唯一），不算空过。
    expect(headingTagsByName(html, 2, "Claim")).toHaveLength(1);
    expect(linkHrefsByName(html, "View dispute")).toEqual([]);
  });
});
