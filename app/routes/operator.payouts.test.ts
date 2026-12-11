// /operator/payouts 的 loader 契约（#374）：财务门禁（ADR 0006——未登录
// 302 到登录页，Worker / Requester / general Operator / 未设权限的 Operator
// 403，页面与 .data 请求都挡）与统计卡 / 历史表格数据（展示串在服务端拼
// 好；金额仍下发 cents，由组件的 Money 加 NZ$ 前缀）。
// #375：mock 补 isPaymentGatewayAvailable（state.production 驱动，真实实现
// 是 !isProduction()，fake 网关不许进生产），执行打款 action 的用例加在
// 后续提交。
// repository.server / marketplace.server 换成内存 fake（写法同
// app/test/worker-routes.ts，本文件单独持有 state）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.payouts";
import type { Marketplace } from "../core/marketplace";
import { FakeClock, InMemoryRepository } from "../core/fakes";
import { PRESET_CATEGORIES } from "../core/category";
import { formatDateTime } from "../i18n/datetime";
import { serializeLangCookie } from "../i18n/lang.server";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  clock: undefined as FakeClock | undefined,
  // 网关可用性由 state 驱动：loader / action 的网关分支用例切换它。
  production: false,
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
    FakeTranslator,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  return {
    getServerMarketplace: () =>
      createMarketplace({
        clock: (state.clock ??= new FakeClock(new Date())),
        repo: (state.repo ??= new InMemoryRepository()),
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        translator: new FakeTranslator(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      }),
    // 真实实现是 !isProduction()（fake 网关不许进生产）；测试里由 state 驱动。
    isPaymentGatewayAvailable: () => !state.production,
  };
});

/** 零费率测试 Category（写法同 app/core/marketplace.test.ts 的 setup）。 */
const ZERO_FEE_CATEGORY_ID = "test-zero-fee";

const NOW = new Date("2026-12-08T08:00:00.000Z");

async function loadRoutes() {
  vi.resetModules();
  const operatorPayouts = await import("./operator.payouts");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerMarketplace } = await import("../core/marketplace.server");
  return { operatorPayouts, commitLogin, getServerMarketplace };
}

function payoutsLoaderArgs(
  headers: Record<string, string> = {},
  url = "http://x/operator/payouts",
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
  state.clock = new FakeClock(NOW);
  state.production = false;
  const generalRepair = PRESET_CATEGORIES.find(
    (category) => category.id === "general-repair",
  );
  if (generalRepair === undefined) {
    throw new Error("preset category general-repair is required");
  }
  void state.repo.saveCategory({
    ...generalRepair,
    id: ZERO_FEE_CATEGORY_ID,
    serviceFeeRate: { bps: 0, fixed: 0 },
  });
});

describe("/operator/payouts loader：财务门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fpayouts", async () => {
    const { operatorPayouts } = await loadRoutes();

    const caught = await catchThrown(() =>
      operatorPayouts.loader(payoutsLoaderArgs()),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fpayouts",
    );
  });

  it("Worker 登录：403", async () => {
    const { operatorPayouts } = await loadRoutes();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const { commitLogin } = await import("../auth/session.server");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const caught = await catchThrown(() =>
      operatorPayouts.loader(payoutsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester 登录：同样 403", async () => {
    const { operatorPayouts } = await loadRoutes();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const { commitLogin } = await import("../auth/session.server");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      operatorPayouts.loader(payoutsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，门禁不能只挡页面。
  it("Worker / Requester 用 .data 请求：同样 403", async () => {
    const { operatorPayouts } = await loadRoutes();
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
        operatorPayouts.loader(
          payoutsLoaderArgs(
            { Cookie: cookie },
            "http://x/operator/payouts.data",
          ),
        ),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });

  it("general Operator：403（Payout 只归财务，ADR 0006）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const caught = await catchThrown(() =>
      operatorPayouts.loader(payoutsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("未设权限的 Operator：同样 403（按最小权限处理）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator("operator-none", "+64219941099");

    const caught = await catchThrown(() =>
      operatorPayouts.loader(payoutsLoaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("general Operator 用 .data 请求：同样 403", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const caught = await catchThrown(() =>
      operatorPayouts.loader(
        payoutsLoaderArgs({ Cookie: cookie }, "http://x/operator/payouts.data"),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("finance Operator：放行并返回统计数据", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    expect(data.workerCount).toBe(0);
    expect(data.total).toBe(0);
    expect(data.rows).toEqual([]);
  });
});

/** 在共享的 fake marketplace 上把一单从发布推进到 Acceptance。 */
async function acceptedJob(
  marketplace: Marketplace,
  workerId = "w1",
  price = 10_000,
) {
  const job = await marketplace.publishJob({
    requesterId: "r1",
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price,
    categoryId: ZERO_FEE_CATEGORY_ID,
    timeWindow: {
      start: new Date("2026-12-09T08:00:00.000Z"),
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  });
  const assignment = await marketplace.grab(workerId, job.id);
  await marketplace.checkIn(workerId, assignment.id, {
    beforePhoto: "before-photo-bytes",
  });
  await marketplace.submitCompletionEvidence(workerId, assignment.id, {
    photos: ["after-photo-bytes"],
    note: { text: "Fridge moved.", lang: "en" },
  });
  await marketplace.accept("r1", assignment.id);
}

describe("/operator/payouts loader：统计卡与历史表格", () => {
  it("推进一单到验收：待打款总额与 Worker 数等于 PAYABLE 正余额合计与个数；无 Payout 时上次打款为占位、rows 为空", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await acceptedJob(getServerMarketplace());
    // 第二个 Worker 的一单：个数计 2、金额合计
    await acceptedJob(getServerMarketplace(), "w2", 5_500);

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    expect(data.total).toBe(15_500);
    expect(data.workerCount).toBe(2);
    expect(data.lastPayoutAt).toBe("—");
    expect(data.rows).toEqual([]);
  });

  it("zh-CN：上次打款占位随语言（仍为「—」）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    const langCookie = await serializeLangCookie("zh-CN");

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: `${cookie}; ${langCookie}` }),
    );

    expect(data.lang).toBe("zh-CN");
    expect(data.lastPayoutAt).toBe("—");
  });

  it("打款后：PAYABLE 清零、历史按时间倒序、执行人按预置名、每行 Worker 数与总金额来自 lines", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await acceptedJob(getServerMarketplace());

    // 更早的一次打款（直接落库，构造双行历史与另一位执行人）
    const earlier = new Date("2026-12-01T17:00:00.000Z");
    await state.repo!.savePayout({
      at: earlier,
      operatorId: "operator-2",
      lines: [
        { workerId: "w1", amount: 6_000, reference: "payout-old-1" },
        { workerId: "w2", amount: 5_150, reference: "payout-old-2" },
      ],
    });
    // 最近的一次：走真的 runPayout（时钟推进到 12-08 17:02）
    const latest = new Date("2026-12-08T17:02:00.000Z");
    state.clock!.set(latest);
    await getServerMarketplace().runPayout("operator-1");

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    // 统计卡：PAYABLE 已转出，总额 0、Worker 数 0；上次打款取最近一条
    expect(data.total).toBe(0);
    expect(data.workerCount).toBe(0);
    expect(data.lastPayoutAt).toBe(formatDateTime(latest, "en"));

    // 历史两行，倒序：runPayout 的一条在前
    expect(data.rows).toHaveLength(2);
    expect(data.rows[0]).toEqual({
      id: data.rows[0]!.id,
      at: formatDateTime(latest, "en"),
      operatorName: "Operator 1",
      workerCount: 1,
      total: 10_000,
    });
    expect(data.rows[1]).toEqual({
      id: data.rows[1]!.id,
      at: formatDateTime(earlier, "en"),
      operatorName: "Operator 2",
      workerCount: 2,
      total: 11_150,
    });
  });
});
