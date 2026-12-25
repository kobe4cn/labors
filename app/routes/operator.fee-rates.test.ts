// /operator/fee-rates 的 loader 契约（#2934，费率 2a/6）：财务门禁
//（ADR 0006——未登录 302 到登录页，Worker / Requester / general Operator /
// 未设权限或权限列是脏值的 Operator 403，页面与 .data 请求都挡）与只读
// 展示数据（当前生效 / 待生效 / 历史三组，同刻被覆盖标「已被替代」，初始
// 行录入人显示「系统」，0 费率显示「不收（平台承担）」，生效时刻与录入
// 时间是新西兰时间的展示串），以及查库次数固定（录入人名字一次批量查）。
// mock、账号与登录夹具和打款页测试共用（app/test/payout-routes.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.fee-rates";
// 夹具要排在其余模块前面 import：vi.mock 提升到文件最前面，下面一 import
// session.server → repository.server 就会触发 mock 工厂，那时夹具必须已经
// 初始化（写法同对账页测试）。
import { countingProxy } from "../test/counting-proxy";
import {
  catchThrown,
  createOperator,
  createUserAndLogin,
  dirtyOperatorPermission,
  DIRTY_PERMISSIONS,
  payoutRouteMarketplaceModule,
  payoutRouteRepositoryModule,
  payoutRouteState as state,
  resetPayoutRouteState,
} from "../test/payout-routes";
import { formatDateTime } from "../i18n/datetime";
import { t, userNameKey } from "../i18n";
import { serializeLangCookie } from "../i18n/lang.server";
import type { FeeRates } from "../core/ports";

vi.mock("../db/repository.server", () => payoutRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => payoutRouteMarketplaceModule());

const PAGE_URL = "http://x/operator/fee-rates";
const DATA_URL = "http://x/operator/fee-rates.data";

/** 与初始值不同的费率，断言「新值生效」时用它（同 core/fee-rates.test.ts）。 */
const OTHER_RATES: FeeRates = {
  serviceFee: { bps: 100, fixed: 5 },
  paymentFee: { bps: 200, fixed: 6 },
};

async function loadRoute() {
  vi.resetModules();
  const operatorFeeRates = await import("./operator.fee-rates");
  const { commitLogin } = await import("../auth/session.server");
  return { operatorFeeRates, commitLogin };
}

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

function hasInit(value: unknown): value is { init?: ResponseInit } {
  return typeof value === "object" && value !== null && "init" in value;
}

/** loader 抛出的状态码：403 是带 init 的 data，302 是 Response。 */
function thrownStatus(thrown: unknown): number | undefined {
  if (thrown instanceof Response) {
    return thrown.status;
  }
  return hasInit(thrown) ? thrown.init?.status : undefined;
}

/** 跑一次 loader，断言抛出的是 403（不是放行、也不是跳登录页）。 */
async function expectForbidden(headers: Record<string, string>, url: string) {
  const { operatorFeeRates } = await loadRoute();

  const caught = await catchThrown(() =>
    operatorFeeRates.loader(loaderArgs(headers, url)),
  );

  expect(thrownStatus(caught)).toBe(403);
}

/** 追加一条排期（fake 不校验，测试直接造越界时刻）。 */
async function appendSchedule(input: {
  effectiveFrom: Date;
  rates?: FeeRates;
  createdBy?: string;
  createdAt: Date;
}) {
  await state.repo!.appendFeeRateSchedule({
    effectiveFrom: input.effectiveFrom,
    rates: input.rates ?? OTHER_RATES,
    ...(input.createdBy === undefined ? {} : { createdBy: input.createdBy }),
    createdAt: input.createdAt,
  });
}

/** 建一个 finance Operator 并登录，返回 Cookie。 */
async function loginFinance(): Promise<string> {
  await loadRoute();
  return createOperator("operator-1", "+64210000004", "finance");
}

beforeEach(resetPayoutRouteState);

describe("/operator/fee-rates loader：财务门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Ffee-rates", async () => {
    const { operatorFeeRates } = await loadRoute();

    const caught = await catchThrown(() =>
      operatorFeeRates.loader(loaderArgs()),
    );

    expect(thrownStatus(caught)).toBe(302);
    const location =
      caught instanceof Response ? caught.headers.get("Location") : null;
    expect(location).toBe("/login?redirectTo=%2Foperator%2Ffee-rates");
  });

  // 页面请求和 .data 请求走同一个 loader：门禁不能只挡页面。
  it.each([
    ["Worker", PAGE_URL, "worker", "worker-1", "+64210000002"],
    ["Worker", DATA_URL, "worker", "worker-1", "+64210000002"],
    ["Requester", PAGE_URL, "requester", "requester-1", "+64210000001"],
    ["Requester", DATA_URL, "requester", "requester-1", "+64210000001"],
  ] as const)(
    "%s 登录，请求 %s：403",
    async (_label, url, role, id, phone) => {
      await loadRoute();
      const cookie = await createUserAndLogin(id, phone, role);

      await expectForbidden({ Cookie: cookie }, url);
    },
  );

  it.each([
    [PAGE_URL],
    [DATA_URL],
  ] as const)("general Operator，请求 %s：403（费率只归财务，ADR 0006 / 0033）", async (url) => {
    await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    await expectForbidden({ Cookie: cookie }, url);
  });

  it("未设权限的 Operator：页面与 .data 都是 403（按最小权限处理）", async () => {
    await loadRoute();
    const cookie = await createOperator("operator-none", "+64219941099");

    for (const url of [PAGE_URL, DATA_URL]) {
      await expectForbidden({ Cookie: cookie }, url);
    }
  });

  // 权限列的脏值（造法见 dirtyOperatorPermission）：费率页只读，页面与
  // .data 都要挡。
  it.each(
    DIRTY_PERMISSIONS.flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )("权限列为 %s 的 Operator 请求 %s：同样 403", async (_label, url, permission) => {
    await loadRoute();
    const cookie = await createOperator("operator-dirty", "+64219941098");
    dirtyOperatorPermission(state.repo!, permission);

    await expectForbidden({ Cookie: cookie }, url);
  });
});

describe("/operator/fee-rates loader：只读展示数据", () => {
  it("finance Operator 放行：只有初始行时当前生效是默认费率，历史一行录入人显示「系统」，无待生效", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );

    expect(data.lang).toBe("en");
    expect(data.current.serviceFee).toBe("5% + NZ$0.00");
    expect(data.current.paymentFee).toBe("2.7% + NZ$0.30");
    expect(data.pending).toEqual([]);
    expect(data.history).toHaveLength(1);
    expect(data.history[0].enteredBy).toBe(
      t("en", "operator.feeRates.enteredBy.system"),
    );
    expect(data.history[0].enteredBy).toBe("System");
    expect(data.history[0].superseded).toBe(false);
    expect(data.history[0].serviceFee).toBe("5% + NZ$0.00");
    expect(data.history[0].paymentFee).toBe("2.7% + NZ$0.30");
  });

  it("zh-CN 的 cookie：录入人「系统」等文案按界面语言下发", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const langCookie = await serializeLangCookie("zh-CN");

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: `${cookie}; ${langCookie}` }),
    );

    expect(data.lang).toBe("zh-CN");
    expect(data.current.serviceFee).toBe("5% + NZ$0.00");
    expect(data.history[0].enteredBy).toBe("系统");
  });

  it("分组：生效时刻未过的排期在待生效，已过的在历史；当前生效取最新已生效的一条", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    // 时刻取 2030 / 2026 初：不依赖测试运行的真实时钟也分得出前后。
    const pastEffectiveFrom = new Date("2026-01-01T00:00:00.000Z");
    const pastCreatedAt = new Date("2025-11-01T09:30:00.000Z");
    const futureEffectiveFrom = new Date("2030-01-01T00:00:00.000Z");
    const futureCreatedAt = new Date("2026-12-01T14:00:00.000Z");
    await appendSchedule({
      effectiveFrom: pastEffectiveFrom,
      createdAt: pastCreatedAt,
      createdBy: "operator-1",
    });
    await appendSchedule({
      effectiveFrom: futureEffectiveFrom,
      createdAt: futureCreatedAt,
      createdBy: "operator-2",
    });

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );

    // 当前生效换成了 2026-01-01 生效的那条（初始行更早）。
    expect(data.current.serviceFee).toBe("1% + NZ$0.05");
    expect(data.current.paymentFee).toBe("2% + NZ$0.06");
    // 历史：初始行在前（升序），后跟 2026-01-01 那条；生效时刻与录入时间
    // 是新西兰时间的展示串（formatDateTime 同一函数）。
    expect(data.history).toHaveLength(2);
    expect(data.history[1].effectiveFrom).toBe(
      formatDateTime(pastEffectiveFrom, "en"),
    );
    expect(data.history[1].enteredAt).toBe(formatDateTime(pastCreatedAt, "en"));
    // operator-1 是种子账号：显示预置名，不下发裸 id（#1689 口径）。
    expect(data.history[1].enteredBy).toBe(t("en", userNameKey("operator-1")));
    // 待生效：2030-01-01 那条。
    expect(data.pending).toHaveLength(1);
    expect(data.pending[0].effectiveFrom).toBe(
      formatDateTime(futureEffectiveFrom, "en"),
    );
    expect(data.pending[0].enteredBy).toBe(t("en", userNameKey("operator-2")));
    expect(data.pending[0].superseded).toBe(false);
  });

  it("同一生效时刻后来又追加了一条：前一条标「已被替代」，当前生效取 createdAt 最晚的", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const effectiveFrom = new Date("2026-01-01T00:00:00.000Z");
    await appendSchedule({
      effectiveFrom,
      rates: OTHER_RATES,
      createdAt: new Date("2025-12-01T00:00:00.000Z"),
      createdBy: "operator-1",
    });
    const latestRates: FeeRates = {
      serviceFee: { bps: 700, fixed: 0 },
      paymentFee: { bps: 300, fixed: 10 },
    };
    await appendSchedule({
      effectiveFrom,
      rates: latestRates,
      createdAt: new Date("2025-12-02T00:00:00.000Z"),
      createdBy: "operator-2",
    });

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );

    // 生效费率取后追加的一条。
    expect(data.current.serviceFee).toBe("7% + NZ$0.00");
    expect(data.current.paymentFee).toBe("3% + NZ$0.10");
    // 同刻的两条按 createdAt 升序：前一条「已被替代」，后一条不标；初始
    // 行生效时刻不同，不受影响。
    const sameTime = data.history.filter(
      (row) => row.effectiveFrom === formatDateTime(effectiveFrom, "en"),
    );
    expect(sameTime).toHaveLength(2);
    expect(sameTime.map((row) => row.superseded)).toEqual([true, false]);
    expect(data.history[0].superseded).toBe(false);
  });

  it("0 费率显示「不收（平台承担）」：按费用各自判断，只收其中一项时另一项照常显示", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    await appendSchedule({
      effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
      rates: {
        serviceFee: { bps: 0, fixed: 0 },
        paymentFee: { bps: 100, fixed: 0 },
      },
      createdAt: new Date("2025-12-01T00:00:00.000Z"),
    });

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );

    const notCharged = t("en", "operator.feeRates.notCharged");
    expect(notCharged).toBe("Not charged (covered by the platform)");
    // 两项都为 0 才是「不收」；只免其中一项时另一项照常拼比例 + 固定额。
    expect(data.current.serviceFee).toBe(notCharged);
    expect(data.current.paymentFee).toBe("1% + NZ$0.00");
    expect(data.history[1].serviceFee).toBe(notCharged);
    expect(data.history[1].paymentFee).toBe("1% + NZ$0.00");
  });

  it("录入人名字：displayName 优先，种子预置名次之，非预置账号回落到 id 本身（#1689 口径）", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    await state.repo!.createUser({
      id: "operator-named",
      phone: "+64219941097",
      role: "operator",
      operatorPermission: "finance",
    });
    await state.repo!.updateUserDisplayName("operator-named", "Alice");
    await appendSchedule({
      effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
      createdAt: new Date("2025-12-01T00:00:00.000Z"),
      createdBy: "operator-named",
    });
    await appendSchedule({
      effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
      createdAt: new Date("2025-12-01T00:00:00.000Z"),
      createdBy: "worker-1",
    });
    await appendSchedule({
      effectiveFrom: new Date("2026-03-01T00:00:00.000Z"),
      createdAt: new Date("2025-12-01T00:00:00.000Z"),
      createdBy: "user-gone",
    });

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );

    const enteredBy = (effectiveFrom: string) =>
      data.history.find((row) => row.effectiveFrom === effectiveFrom)?.enteredBy;
    expect(enteredBy(formatDateTime(new Date("2026-01-01T00:00:00.000Z"), "en"))).toBe("Alice");
    expect(enteredBy(formatDateTime(new Date("2026-02-01T00:00:00.000Z"), "en"))).toBe(
      t("en", userNameKey("worker-1")),
    );
    // 仓库查不到的 id（不存在或形状非法）回落到 id 本身，不下发空值。
    expect(enteredBy(formatDateTime(new Date("2026-03-01T00:00:00.000Z"), "en"))).toBe("user-gone");
  });

  it("查库次数固定：0 条和 3 条追加排期（不同录入人）时 Repository 的调用表相同，录入人名字一次批量查", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    // 造数的调用不计入：每次跑 loader 之前清零，跑完断言整份调用表。
    const countLoader = async () => {
      counted.reset();
      const data = await operatorFeeRates.loader(
        loaderArgs({ Cookie: cookie }),
      );
      return {
        calls: { ...counted.calls },
        rowCount: data.history.length + data.pending.length,
      };
    };
    const withInitialOnly = await countLoader();
    for (const [id, month] of [
      ["operator-1", "01"],
      ["operator-2", "02"],
      ["worker-1", "03"],
    ] as const) {
      await appendSchedule({
        effectiveFrom: new Date(`2030-${month}-01T00:00:00.000Z`),
        createdAt: new Date("2026-12-01T00:00:00.000Z"),
        createdBy: id,
      });
    }
    const withFourRows = await countLoader();

    // 先确认两次的数据量确实不同（否则下面的断言空过）。
    expect(withInitialOnly.rowCount).toBe(1);
    expect(withFourRows.rowCount).toBe(4);
    expect(withInitialOnly.calls).toEqual(withFourRows.calls);
    // 会话相关固定两次（门禁取用户、语言偏好各读一次 getCurrentUser），
    // 排期一次、录入人名字批量一次——不随排期条数或录入人数增长。
    expect(withFourRows.calls.getUser).toBe(2);
    expect(withFourRows.calls.listFeeRateSchedules).toBe(1);
    expect(withFourRows.calls.getUsersByIds).toBe(1);
    expect(Object.keys(withFourRows.calls).sort()).toEqual([
      "getUser",
      "getUsersByIds",
      "listFeeRateSchedules",
    ]);
  });
});
