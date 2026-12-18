// /operator/workers 的 loader 契约（#2013，Ban 1c-1 / #1939 拆 1/3）：只读
// 列表页。普通运营与财务都放行（ADR 0006）；未登录 302 到登录页，
// Worker / Requester 403（页面与 .data 请求都挡，#339）。列表一次查回
//（listWorkersWithBan 一条 SQL），不逐个补查用户（getUsersByIds 0 次，
// 查库次数不随 Worker 数增长）；loader 只下发姓名与拼好的展示串，不下发
// 手机号（ADR 0013）。下 Ban / 解除在 #2014，Ban 历史详情页在 #2015。
// marketplace 写法照 app/routes/operator.recoveries.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.workers";
import { InMemoryRepository } from "../core/fakes";
import { countingProxy } from "../test/counting-proxy";
import { serializeLangCookie } from "../i18n/lang.server";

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

vi.mock("../core/marketplace.server", async () => {
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  return {
    getServerMarketplace: () =>
      createMarketplace({
        // clock 固定到 NOW：listWorkersWithBan 按读取时刻判定「生效中」。
        clock: { now: () => NOW },
        repo: (state.repo ??= new InMemoryRepository()),
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
  };
});

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.workers");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  headers: Record<string, string> = {},
  // .data 请求的 URL 是 <pathname>.data（#339），本路由没有 params。
  url = "http://x/operator/workers",
): Route.LoaderArgs {
  return {
    request: new Request(url, { headers }),
    context: {},
  } as Route.LoaderArgs;
}

/** 建 Operator 并登录，返回会话 cookie。 */
async function loginOperator(
  commitLogin: (request: Request, userId: string) => Promise<string>,
  operatorPermission?: "general" | "finance",
): Promise<string> {
  await state.repo!.createUser({
    id: "operator-test",
    phone: "+64210000005",
    role: "operator",
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  });
  return commitLogin(new Request("http://x/"), "operator-test");
}

/** loader / 门禁抛出的重定向 / 403 捕下来，返回抛出的值。 */
async function catchThrown(fn: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/** 两个种子 Worker（e2e 主流程用 worker-1，这里不下 Ban 它）。 */
async function seedWorkers(repo: InMemoryRepository): Promise<void> {
  await repo.createUser({
    id: "worker-1",
    phone: "+64210000002",
    role: "worker",
  });
  await repo.createUser({
    id: "worker-2",
    phone: "+64210000003",
    role: "worker",
  });
}

/** 给 worker-2 下一条 Ban 事件（repo 层直写，造数不算查库）。 */
async function seedBan(
  repo: InMemoryRepository,
  overrides: {
    workerId?: string;
    expiresAt?: Date | null;
    at?: Date;
  } = {},
): Promise<void> {
  const written = await repo.banWorker({
    workerId: overrides.workerId ?? "worker-2",
    operatorId: "operator-test",
    reason: "测试 Ban",
    expiresAt:
      overrides.expiresAt === undefined
        ? new Date("2026-12-20T11:00:00Z")
        : overrides.expiresAt,
    at: overrides.at ?? new Date("2026-12-10T05:00:00Z"),
  });
  expect(written).toBe(true);
}

type Row = {
  id: string;
  name: string;
  statusLabel: string;
  expiresLabel: string;
};

// 最近一次 loadRows 拿到的整份 loader 返回值：手机号断言要覆盖整份
// 下发数据，而不只是 rows（以后顶层多一个字段也查得到）。
let lastLoaderData: unknown;

async function loadRows(
  operatorPermission: "general" | "finance",
  lang?: "zh-CN",
): Promise<Row[]> {
  const { route, commitLogin } = await loadRoute();
  await loginOperator(commitLogin, operatorPermission);
  const cookie = await commitLogin(new Request("http://x/"), "operator-test");
  const cookieHeader =
    lang === undefined
      ? cookie
      : `${cookie}; ${await serializeLangCookie(lang)}`;
  const data = (await route.loader(
    loaderArgs({ Cookie: cookieHeader }),
  )) as { rows: Row[] };
  lastLoaderData = data;
  return data.rows;
}

// fake timers 固定到 NZ 2026-12-11（NZDT +13）：Ban 到期 2026-12-20T11:00Z
// 是「最后有效日 2026-12-20 次日的 NZ 00:00」，到期日的显示有确定结果。
const NOW = new Date("2026-12-11T05:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  state.repo = new InMemoryRepository();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("/operator/workers loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fworkers", async () => {
    const { route } = await loadRoute();
    await seedWorkers(state.repo!);

    const caught = await catchThrown(() => route.loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fworkers",
    );
  });

  it("Worker 登录：403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    for (const userId of ["worker-1", "requester-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);
      const caught = await catchThrown(() =>
        route.loader(
          loaderArgs({ Cookie: cookie }, "http://x/operator/workers.data"),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/operator/workers loader：列表内容", () => {
  it("general Operator：按 id 升序列出全部 Worker，行字段已拼好，不下发手机号", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);

    const rows = await loadRows("general");

    // 行存在且唯一（顺序断言），再断言手机号不在下发数据里。
    expect(rows.map((row) => row.id)).toEqual(["worker-1", "worker-2"]);
    // worker-1 未 Ban；worker-2 被 Ban，到期 2026-12-20T11:00Z 是「最后
    // 有效日 2026-12-20 次日的 NZ 00:00」，显示 Operator 定的那一天。
    expect(rows).toEqual([
      {
        id: "worker-1",
        name: "Worker 1",
        statusLabel: "Not banned",
        expiresLabel: "—",
      },
      {
        id: "worker-2",
        name: "Worker 2",
        statusLabel: "Banned",
        expiresLabel: "2026-12-20",
      },
    ]);
    expect(JSON.stringify(lastLoaderData)).not.toContain("+64210000002");
    expect(JSON.stringify(lastLoaderData)).not.toContain("+64210000003");
  });

  it("finance Operator：同样放行，看到同一份数据（不区分权限档位）", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);

    const rows = await loadRows("finance");

    expect(rows).toEqual([
      {
        id: "worker-1",
        name: "Worker 1",
        statusLabel: "Not banned",
        expiresLabel: "—",
      },
      {
        id: "worker-2",
        name: "Worker 2",
        statusLabel: "Banned",
        expiresLabel: "2026-12-20",
      },
    ]);
  });

  it("被 Ban 且无到期日：状态已被 Ban，到期日列显示无到期日", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!, { expiresAt: null });

    const rows = await loadRows("general");

    const row = rows.find((candidate) => candidate.id === "worker-2");
    expect(row).toBeDefined();
    expect(row!.statusLabel).toBe("Banned");
    expect(row!.expiresLabel).toBe("No expiry");
  });

  it("Ban 已到期：读取时刻起算已不生效，状态回到未被 Ban", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!, {
      at: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
      expiresAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    });

    const rows = await loadRows("general");

    const row = rows.find((candidate) => candidate.id === "worker-2");
    expect(row).toBeDefined();
    expect(row!.statusLabel).toBe("Not banned");
    // 未被 Ban 的行到期日列显示占位符，不与「无到期日」混淆。
    expect(row!.expiresLabel).toBe("—");
  });

  it("有 displayName 的 Worker：行显示 displayName，不再是种子预置名", async () => {
    await seedWorkers(state.repo!);
    await state.repo!.updateUserDisplayName("worker-2", "Alice");

    const rows = await loadRows("general");

    const row = rows.find((candidate) => candidate.id === "worker-2");
    expect(row).toBeDefined();
    expect(row!.name).toBe("Alice");
  });

  it("zh-CN 界面：Worker 名与 Ban 状态都是中文", async () => {
    await seedWorkers(state.repo!);
    await seedBan(state.repo!);

    const rows = await loadRows("general", "zh-CN");

    expect(rows.map((row) => row.id)).toEqual(["worker-1", "worker-2"]);
    expect(rows[0]!.name).toBe("工人 1");
    expect(rows[0]!.statusLabel).toBe("未被 Ban");
    expect(rows[1]!.name).toBe("工人 2");
    expect(rows[0]!.expiresLabel).toBe("—");
    expect(rows[1]!.statusLabel).toBe("已被 Ban");
    expect(rows[1]!.expiresLabel).toBe("2026-12-20");
  });

  it("查库次数固定：listWorkersWithBan 1 次、getUsersByIds 0 次，不随 Worker 数增长", async () => {
    const { route, commitLogin } = await loadRoute();
    await seedWorkers(state.repo!);
    // 多加两个 Worker：调用次数仍不随人数增长。
    await state.repo!.createUser({
      id: "worker-3",
      phone: "+64210000006",
      role: "worker",
    });
    await state.repo!.createUser({
      id: "worker-4",
      phone: "+64210000007",
      role: "worker",
    });
    await seedBan(state.repo!);
    const cookie = await loginOperator(commitLogin, "general");

    // 造数的调用不计入：跑 loader 之前换上 proxy，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    const data = (await route.loader(
      loaderArgs({ Cookie: cookie }),
    )) as { rows: Row[] };

    expect(data.rows).toHaveLength(4);
    expect(counted.calls.listWorkersWithBan).toBe(1);
    // countingProxy 只给调用过的方法记键：没调过就是 undefined。
    expect(counted.calls.getUsersByIds ?? 0).toBe(0);
  });
});
