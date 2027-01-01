// /operator/fee-rates 的 loader 契约（#2934，费率 2a/6）：财务门禁
//（ADR 0006——未登录 302 到登录页，Worker / Requester / general Operator /
// 未设权限或权限列是脏值的 Operator 403，页面与 .data 请求都挡）与只读
// 展示数据（当前生效 / 待生效 / 历史三组，同刻被覆盖标「已被替代」，初始
// 行录入人显示「系统」，0 费率的叫法按列分开（#3723：服务费「不收」、
// 支付手续费「不收（平台承担）」），生效时刻与录入
// 时间是新西兰时间的展示串），以及查库次数固定（录入人名字一次批量查）。
// mock、账号与登录夹具和打款页测试共用（app/test/payout-routes.ts）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import { InMemoryAuditLog } from "../core/audit-log";
import type { FeeRates } from "../core/ports";

vi.mock("../db/repository.server", () => payoutRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => payoutRouteMarketplaceModule());

// 审计走内存实现（#3103，写法照 operator.credential-types.test.ts）：
// 共享夹具 payoutRouteState 没有 audit 字段，测试文件里自己建一个状态
// 对象，不改共享夹具。
const auditState = vi.hoisted(() => ({
  audit: undefined as InstanceType<typeof InMemoryAuditLog> | undefined,
  tick: 0,
}));

vi.mock("../core/audit-log.server", async () => {
  const { InMemoryAuditLog } = await import("../core/audit-log");
  const NOW_MS = Date.parse("2026-12-27T05:00:00Z");
  return {
    getServerAuditLog: () =>
      (auditState.audit ??= new InMemoryAuditLog({
        now: () => new Date(NOW_MS + auditState.tick++ * 1000),
      })),
  };
});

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

beforeEach(() => {
  auditState.tick = 0;
  // 直接建 InMemoryAuditLog：单例不能等 getServerAuditLog 首次调用才
  // 创建，mock 里的 ??= 与这里共用同一份。
  auditState.audit = new InMemoryAuditLog({
    now: () =>
      new Date(Date.parse("2026-12-27T05:00:00Z") + auditState.tick++ * 1000),
  });
});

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
    // 排期表单预填当前生效值（初始行就是默认费率，#3041）。
    expect(data.formPrefill).toEqual({
      serviceFeePercent: "5",
      serviceFeeFixed: "0.00",
      paymentFeePercent: "2.7",
      paymentFeeFixed: "0.30",
    });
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
    // 时刻取 2099 / 2026 初：不依赖测试运行的真实时钟也分得出前后（待生效
    // 那条原来写 2030，真实时钟过了 2030-01-01 就会掉进历史）。
    const pastEffectiveFrom = new Date("2026-01-01T00:00:00.000Z");
    const pastCreatedAt = new Date("2025-11-01T09:30:00.000Z");
    const futureEffectiveFrom = new Date("2099-01-01T00:00:00.000Z");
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
    // 待生效：2099-01-01 那条。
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
    // 预填当前生效值（两项都不是 0/0，#3041）。
    expect(data.formPrefill).toEqual({
      serviceFeePercent: "7",
      serviceFeeFixed: "0.00",
      paymentFeePercent: "3",
      paymentFeeFixed: "0.10",
    });
    // 同刻的两条按 createdAt 升序：前一条「已被替代」，后一条不标；初始
    // 行生效时刻不同，不受影响。
    const sameTime = data.history.filter(
      (row) => row.effectiveFrom === formatDateTime(effectiveFrom, "en"),
    );
    expect(sameTime).toHaveLength(2);
    expect(sameTime.map((row) => row.superseded)).toEqual([true, false]);
    expect(data.history[0].superseded).toBe(false);
  });

  it("同一生效时刻同毫秒并列：只有列表最后一条不标「已被替代」，前一条标出（FEE-012）", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    // 两名财务并发追加：createdAt 落在同一毫秒，只剩插入顺序可分。
    const effectiveFrom = new Date("2099-03-01T00:00:00.000Z"); // 远期待生效（原 2031，真实时钟过了就掉进历史）
    const createdAt = new Date("2030-12-01T00:00:00.000Z");
    await appendSchedule({ effectiveFrom, createdAt, createdBy: "operator-1" });
    await appendSchedule({ effectiveFrom, createdAt, createdBy: "operator-2" });

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );

    const sameTime = data.pending.filter(
      (row) => row.effectiveFrom === formatDateTime(effectiveFrom, "en"),
    );
    expect(sameTime).toHaveLength(2);
    expect(sameTime.map((row) => row.superseded)).toEqual([true, false]);
  });

  it("服务费 0/0 显示「不收」、支付手续费非 0 照常拼串：当前卡与历史行都按列分开（#3723）", async () => {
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

    // 服务费用短叫法（operator.categoryEdit.feeMode.off，#3426/#3480），
    // 不带「平台承担」；支付手续费的长叫法只在支付手续费列用。
    const serviceFeeOff = t("en", "operator.categoryEdit.feeMode.off");
    expect(serviceFeeOff).toBe("Not charged");
    const notCharged = t("en", "operator.feeRates.notCharged");
    expect(notCharged).toBe("Not charged (covered by the platform)");
    // 当前卡：服务费列「不收」，支付手续费照常拼比例 + 固定额。
    expect(data.current.serviceFee).toBe(serviceFeeOff);
    expect(data.current.paymentFee).toBe("1% + NZ$0.00");
    // 历史行同样按列分开。
    expect(data.history[1].serviceFee).toBe(serviceFeeOff);
    expect(data.history[1].paymentFee).toBe("1% + NZ$0.00");
    // 平台服务费当前 0/0：预填回落默认费率，支付手续费预填当前值（#3041）。
    expect(data.formPrefill).toEqual({
      serviceFeePercent: "5",
      serviceFeeFixed: "0.00",
      paymentFeePercent: "1",
      paymentFeeFixed: "0.00",
    });
  });

  it("两项都 0/0 的历史行：服务费列「不收」、支付手续费列「不收（平台承担）」，两列叫法逐项分开（#3723）", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    await appendSchedule({
      effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
      rates: {
        serviceFee: { bps: 0, fixed: 0 },
        paymentFee: { bps: 0, fixed: 0 },
      },
      createdAt: new Date("2025-12-01T00:00:00.000Z"),
    });

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );

    const serviceFeeOff = t("en", "operator.categoryEdit.feeMode.off");
    const notCharged = t("en", "operator.feeRates.notCharged");
    // 历史表按列断言：服务费列短叫法、支付手续费列长叫法——两列共用
    // 一个文案键时这里不变红（去掉按列分开即红）。
    expect(data.history[1].serviceFee).toBe(serviceFeeOff);
    expect(data.history[1].paymentFee).toBe(notCharged);
  });

  it("zh-CN：到点后「不收」的项显示中文文案、另一项不受影响，0/0 项的预填回落默认费率", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const langCookie = await serializeLangCookie("zh-CN");
    await appendSchedule({
      effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
      rates: {
        serviceFee: { bps: 600, fixed: 0 },
        paymentFee: { bps: 0, fixed: 0 },
      },
      createdAt: new Date("2025-12-01T00:00:00.000Z"),
    });

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: `${cookie}; ${langCookie}` }),
    );

    const notCharged = t("zh-CN", "operator.feeRates.notCharged");
    expect(notCharged).toBe("不收（平台承担）");
    // 当前生效卡：支付手续费「不收（平台承担）」，平台服务费照常。
    expect(data.current.paymentFee).toBe(notCharged);
    expect(data.current.serviceFee).toBe("6% + NZ$0.00");
    // 支付手续费当前 0/0：预填回落默认费率（数字串与语言无关）。
    expect(data.formPrefill).toEqual({
      serviceFeePercent: "6",
      serviceFeeFixed: "0.00",
      paymentFeePercent: "2.7",
      paymentFeeFixed: "0.30",
    });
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
    await appendSchedule({
      effectiveFrom: new Date("2026-04-01T00:00:00.000Z"),
      createdAt: new Date("2025-12-01T00:00:00.000Z"),
      createdBy: "0f1e2d3c-4b5a-4987-8c9d-0e1f2a3b4c5d",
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
    // 仓库查不到的短 id（不存在或形状非法）回落到 id 本身，不下发空值。
    expect(enteredBy(formatDateTime(new Date("2026-03-01T00:00:00.000Z"), "en"))).toBe("user-gone");
    // 长 id 回落时显缩短 id，完整 UUID 不进展示串（#3306）。
    expect(enteredBy(formatDateTime(new Date("2026-04-01T00:00:00.000Z"), "en"))).toBe("0f1e2d3c…");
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

// ---------------------------------------------------------------------------
// action（#2936）：排期 / 校验 / 撤销 / 门禁。action 里 new Date() 取「现在」，
// 用假时钟固定，排期与到点的断言才确定（写法同 operator.bonus-candidates
// 的 NOW 固定）。

/** 固定的「现在」：新西兰时间 2026-12-25 16:00（NZDT，UTC+13）。 */
const ACTION_NOW = new Date("2026-12-25T03:00:00.000Z");

/** action 的请求参数：POST，Origin 默认同站；noOrigin 供「只带外站
 *  Referer」的用例去掉它（headers 展开只能覆盖不能删除）。 */
function actionArgs(
  body: BodyInit,
  headers: Record<string, string> = {},
  options: { url?: string; noOrigin?: boolean } = {},
): Route.ActionArgs {
  const base: Record<string, string> = options.noOrigin
    ? {}
    : { Origin: "http://x" };
  return {
    request: new Request(options.url ?? PAGE_URL, {
      method: "post",
      body,
      headers: { ...base, ...headers },
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

/** 一份合法的排期表单：1 分钟后生效（新西兰时间 16:01 = 03:01Z），
 *  费率 6% + $0 / 3% + $0.50（与默认值不同，「新值生效」才看得出来）。 */
function scheduleForm(): FormData {
  const form = new FormData();
  form.set("intent", "schedule");
  form.set("effectiveDate", "2026-12-25");
  form.set("effectiveTime", "16:01");
  form.set("serviceFeePercent", "6");
  form.set("serviceFeeFixed", "0");
  form.set("paymentFeePercent", "3");
  form.set("paymentFeeFixed", "0.50");
  return form;
}

/** 排期条数（拒绝路径的「不写库」全靠它）。 */
async function scheduleCount(): Promise<number> {
  return (await state.repo!.listFeeRateSchedules()).length;
}

describe("action：排期", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(ACTION_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("财务排一条 1 分钟后生效的新费率：302 回 ?saved=1，待生效显示它（新西兰时刻、录入人是自己），到点后进「当前生效」", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();

    const result = (await operatorFeeRates.action(
      actionArgs(scheduleForm(), { Cookie: cookie }),
    )) as Response;

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/operator/fee-rates?saved=1");

    // 提交后：待生效一行，生效时刻按新西兰时间展示，录入人是提交的财务。
    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    expect(data.pending).toHaveLength(1);
    expect(data.pending[0].effectiveFrom).toBe(
      formatDateTime(new Date("2026-12-25T03:01:00.000Z"), "en"),
    );
    expect(data.pending[0].enteredBy).toBe(t("en", userNameKey("operator-1")));
    expect(data.pending[0].superseded).toBe(false);
    expect(data.saved).toBe(false);

    // 成功标记只认 ?saved=1（redirect 落地的 URL），普通进入不显示。
    const saved = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }, `${PAGE_URL}?saved=1`),
    );
    expect(saved.saved).toBe(true);

    // 时间过了以后刷新：换到「当前生效」，排下的那条进历史。
    vi.setSystemTime(new Date("2026-12-25T03:03:00.000Z"));
    const after = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    expect(after.current.serviceFee).toBe("6% + NZ$0.00");
    expect(after.current.paymentFee).toBe("3% + NZ$0.50");
    expect(after.pending).toHaveLength(0);
    expect(after.history).toHaveLength(2);
    expect(after.history[1].enteredBy).toBe(t("en", userNameKey("operator-1")));
  });

  it("勾「立即生效」提交 Service Fee 0% + $0：当前生效的 Service Fee 显示「不收」，支付手续费照常", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const form = new FormData();
    form.set("intent", "schedule");
    form.set("immediate", "on");
    form.set("serviceFeePercent", "0");
    form.set("serviceFeeFixed", "0");
    form.set("paymentFeePercent", "2.7");
    form.set("paymentFeeFixed", "0.30");

    const result = (await operatorFeeRates.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/operator/fee-rates?saved=1");

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    expect(data.current.serviceFee).toBe(
      t("en", "operator.categoryEdit.feeMode.off"),
    );
    expect(data.current.serviceFee).toBe("Not charged");
    expect(data.current.paymentFee).toBe("2.7% + NZ$0.30");
    // 立即生效的那条直接进历史（effectiveFrom = 提交时刻，已到点）。
    expect(data.pending).toHaveLength(0);
    expect(data.history).toHaveLength(2);
  });

  it("只勾「支付手续费不收」（数字框整个缺失）：排期行支付手续费 0/0、平台服务费等于表单值；到点后只有这一项显示「不收」，预填回落默认费率", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const form = new FormData();
    form.set("intent", "schedule");
    form.set("immediate", "on");
    form.set("serviceFeePercent", "6");
    form.set("serviceFeeFixed", "0");
    // 勾选后浏览器不再提交被禁用的数字框：paymentFeePercent / Fixed 缺失。
    form.set("paymentFeeOff", "on");

    const result = (await operatorFeeRates.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/operator/fee-rates?saved=1");

    // 新排期行：勾选的那一项 0/0，另一项等于表单值。
    const schedules = await state.repo!.listFeeRateSchedules();
    const appended = schedules[schedules.length - 1];
    expect(appended.rates.paymentFee).toEqual({ bps: 0, fixed: 0 });
    expect(appended.rates.serviceFee).toEqual({ bps: 600, fixed: 0 });

    // 立即生效已到点：当前生效卡只有支付手续费显示「不收（平台承担）」。
    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    const notCharged = t("en", "operator.feeRates.notCharged");
    expect(data.current.paymentFee).toBe(notCharged);
    expect(data.current.serviceFee).toBe("6% + NZ$0.00");
    // 预填：0/0 的一项回落默认费率，另一项预填当前生效值（#3041）。
    expect(data.formPrefill).toEqual({
      serviceFeePercent: "6",
      serviceFeeFixed: "0.00",
      paymentFeePercent: "2.7",
      paymentFeeFixed: "0.30",
    });
  });

  it("当前支付手续费 0/0（#3079）：loader 下发 formOff 勾上，模拟浏览器按预填提交「只改服务费」后支付手续费仍 0/0（去掉预填即红）", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    // 造「支付手续费不收、平台服务费 6%」的当前生效（初始行之后追加）。
    await appendSchedule({
      effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
      rates: {
        serviceFee: { bps: 600, fixed: 0 },
        paymentFee: { bps: 0, fixed: 0 },
      },
      createdAt: new Date("2025-12-01T00:00:00.000Z"),
    });

    const data = await operatorFeeRates.loader(loaderArgs({ Cookie: cookie }));
    // 勾选框预填：0/0 的项勾上、另一项不勾；数字框预填不变（0/0 的一项
    // 照旧回落默认费率）。
    expect(data.formOff).toEqual({ serviceFeeOff: false, paymentFeeOff: true });
    expect(data.formPrefill).toEqual({
      serviceFeePercent: "6",
      serviceFeeFixed: "0.00",
      paymentFeePercent: "2.7",
      paymentFeeFixed: "0.30",
    });

    // 按 loader 的下发模拟浏览器提交：勾上的项带回 on、禁用的两个数字框
    // 不提交；只改服务费。formOff 若恒为 false（预填逻辑被去掉），浏览器
    // 会把预填的默认 2.7 / 0.30 带回，下面的断言变红。
    const form = new FormData();
    form.set("intent", "schedule");
    form.set("immediate", "on");
    form.set("serviceFeePercent", "7");
    form.set("serviceFeeFixed", "0");
    if (data.formOff.paymentFeeOff) {
      form.set("paymentFeeOff", "on");
    } else {
      form.set("paymentFeePercent", data.formPrefill.paymentFeePercent);
      form.set("paymentFeeFixed", data.formPrefill.paymentFeeFixed);
    }
    const result = (await operatorFeeRates.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;
    expect(result.status).toBe(302);

    const schedules = await state.repo!.listFeeRateSchedules();
    const appended = schedules[schedules.length - 1];
    expect(appended.rates.paymentFee).toEqual({ bps: 0, fixed: 0 });
    expect(appended.rates.serviceFee).toEqual({ bps: 700, fixed: 0 });
  });

  it("两项当前生效都非 0/0（#3079）：formOff 都不勾，勾选框默认不勾的行为不变", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();

    const data = await operatorFeeRates.loader(loaderArgs({ Cookie: cookie }));

    expect(data.formOff).toEqual({ serviceFeeOff: false, paymentFeeOff: false });
  });

  it("只勾「平台服务费不收」（数字框留空串）：排期行平台服务费 0/0、支付手续费等于表单值；待生效行两项各自显示", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const form = scheduleForm();
    form.set("serviceFeeOff", "on");
    // 勾选后对应的数字框留空也通过校验。
    form.set("serviceFeePercent", "");
    form.set("serviceFeeFixed", "");

    const result = (await operatorFeeRates.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;
    expect(result.status).toBe(302);

    const schedules = await state.repo!.listFeeRateSchedules();
    const appended = schedules[schedules.length - 1];
    expect(appended.rates.serviceFee).toEqual({ bps: 0, fixed: 0 });
    expect(appended.rates.paymentFee).toEqual({ bps: 300, fixed: 50 });

    // 排的是未来时刻：待生效行平台服务费显示「不收」（短叫法），支付
    // 手续费照常。
    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    expect(data.pending).toHaveLength(1);
    expect(data.pending[0].serviceFee).toBe(
      t("en", "operator.categoryEdit.feeMode.off"),
    );
    expect(data.pending[0].serviceFee).toBe("Not charged");
    expect(data.pending[0].paymentFee).toBe("3% + NZ$0.50");
  });

  it("两项都勾（数字框缺失）：两项都按 0/0 写进排期行，当前生效服务费「不收」、支付手续费「不收（平台承担）」（#3723）", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const form = new FormData();
    form.set("intent", "schedule");
    form.set("immediate", "on");
    form.set("serviceFeeOff", "on");
    form.set("paymentFeeOff", "on");

    const result = (await operatorFeeRates.action(
      actionArgs(form, { Cookie: cookie }),
    )) as Response;
    expect(result.status).toBe(302);

    const schedules = await state.repo!.listFeeRateSchedules();
    const appended = schedules[schedules.length - 1];
    expect(appended.rates).toEqual({
      serviceFee: { bps: 0, fixed: 0 },
      paymentFee: { bps: 0, fixed: 0 },
    });

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    // 两列都 0/0，但叫法按列分开（#3723）：服务费短叫法、支付手续费长叫法。
    expect(data.current.serviceFee).toBe(
      t("en", "operator.categoryEdit.feeMode.off"),
    );
    expect(data.current.paymentFee).toBe(
      t("en", "operator.feeRates.notCharged"),
    );
    // 两项都是 0/0：预填整体回落默认费率。
    expect(data.formPrefill).toEqual({
      serviceFeePercent: "5",
      serviceFeeFixed: "0.00",
      paymentFeePercent: "2.7",
      paymentFeeFixed: "0.30",
    });
  });

  it("排期的 createdBy / createdAt 由 action 补：录入人是提交的财务、createdAt 是提交时刻（表单不收这两个字段）", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();

    await operatorFeeRates.action(
      actionArgs(scheduleForm(), { Cookie: cookie }),
    );

    const schedules = await state.repo!.listFeeRateSchedules();
    const appended = schedules[schedules.length - 1];
    expect(appended.createdBy).toBe("operator-1");
    expect(appended.createdAt.getTime()).toBe(ACTION_NOW.getTime());
  });
});

describe("action：校验", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(ACTION_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 跑一次排期，断言 400 且条数不变，返回落字段的错误与回填值。 */
  async function rejectSchedule(form: FormData): Promise<{
    errors: Record<string, string | undefined>;
    values: Record<string, string>;
  }> {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const before = await scheduleCount();

    const result = (await operatorFeeRates.action(
      actionArgs(form, { Cookie: cookie }),
    )) as {
      data: {
        errors: Record<string, string | undefined>;
        values: Record<string, string>;
      };
      init: ResponseInit;
    };

    expect(result.init.status).toBe(400);
    expect(await scheduleCount()).toBe(before);
    return result.data;
  }

  function formWith(overrides: Record<string, string>): FormData {
    const form = scheduleForm();
    for (const [name, value] of Object.entries(overrides)) {
      form.set(name, value);
    }
    return form;
  }

  it.each([
    ["生效时刻早于现在（昨天 16:00）", formWith({ effectiveDate: "2026-12-24", effectiveTime: "16:00" }), "effectiveDate", "inThePast"],
    ["日期格式不对（26-12-2026）", formWith({ effectiveDate: "26-12-2026" }), "effectiveDate", "invalidDate"],
    ["时间格式不对（16:）", formWith({ effectiveTime: "16:" }), "effectiveDate", "invalidDate"],
    ["生效时刻超过 366 天（2028-01-01）", formWith({ effectiveDate: "2028-01-01", effectiveTime: "10:00" }), "effectiveDate", "tooFarFuture"],
    ["Service Fee 比例超过 30%（31）", formWith({ serviceFeePercent: "31" }), "serviceFeePercent", "percentOutOfRange"],
    ["固定额超过 $10（10.01）", formWith({ serviceFeeFixed: "10.01" }), "serviceFeeFixed", "fixedOutOfRange"],
    ["负数（-1）", formWith({ serviceFeePercent: "-1" }), "serviceFeePercent", "invalidNumber"],
    ["空串", formWith({ serviceFeePercent: "" }), "serviceFeePercent", "invalidNumber"],
    ["控制字符（TAB）", formWith({ serviceFeePercent: "\t" }), "serviceFeePercent", "invalidNumber"],
    ["全角数字（３）", formWith({ serviceFeePercent: "３" }), "serviceFeePercent", "invalidNumber"],
    ["不是数字（abc）", formWith({ paymentFeePercent: "abc" }), "paymentFeePercent", "invalidNumber"],
  ] as const)("%s：400 落对应字段，不写库", async (_label, form, field, code) => {
    const data = await rejectSchedule(form);
    expect(data.errors[field]).toBe(code);
    // 其他字段没有连带错误（错误只落在被灌的字段）。
    expect(Object.keys(data.errors)).toEqual([field]);
  });

  it("一次提交三处非法（过去时刻 + 31 + abc）：400 同时落三个字段、各是自己的错误码，不写库（#3810）", async () => {
    // 支付手续费 abc 解析不出：走「解析失败」那条 400，已解析出的生效
    // 时刻与比例照样过 core。
    const data = await rejectSchedule(
      formWith({
        effectiveDate: "2026-12-24",
        effectiveTime: "16:00",
        serviceFeePercent: "31",
        paymentFeePercent: "abc",
      }),
    );
    // toStrictEqual：键集合恰好这三个（toEqual 会放过值为 undefined 的键）。
    expect(data.errors).toStrictEqual({
      effectiveDate: "inThePast",
      serviceFeePercent: "percentOutOfRange",
      paymentFeePercent: "invalidNumber",
    });
    // 非法输入原样回填，没动的字段回填表单原值。
    expect(data.values.effectiveDate).toBe("2026-12-24");
    expect(data.values.serviceFeePercent).toBe("31");
    expect(data.values.paymentFeePercent).toBe("abc");
    expect(data.values.paymentFeeFixed).toBe("0.50");
  });

  it("一次提交三处规则非法（过去时刻 + 31 + 固定额 10.01）：400 同时落三个字段、各是自己的错误码，不写库（#3810）", async () => {
    // 四个数都解析得出：走「规则校验失败」那条 400，core 不再只报第一处。
    const data = await rejectSchedule(
      formWith({
        effectiveDate: "2026-12-24",
        effectiveTime: "16:00",
        serviceFeePercent: "31",
        serviceFeeFixed: "10.01",
      }),
    );
    expect(data.errors).toStrictEqual({
      effectiveDate: "inThePast",
      serviceFeePercent: "percentOutOfRange",
      serviceFeeFixed: "fixedOutOfRange",
    });
    expect(data.values.serviceFeeFixed).toBe("10.01");
  });

  // 恶意值与规则错误同在一次提交里，走 action 这条真实的入参路径：恶意值
  // 只落自己那一格，另一格的规则错误照常报出，照旧不写库。
  it.each([
    ["控制字符（TAB 夹在数字里）", "5\t5"],
    ["反斜杠", "5\\5"],
    ["全角数字（３）", "３"],
    ["零宽字符（U+200B）", "5\u200B"],
    ["超长串（10k 字符）", "5".repeat(10_000)],
  ] as const)(
    "一次提交恶意输入（%s）+ 过去时刻：400 两处各报各的，不写库（#3810）",
    async (_label, value) => {
      const data = await rejectSchedule(
        formWith({
          effectiveDate: "2026-12-24",
          effectiveTime: "16:00",
          serviceFeePercent: value,
        }),
      );
      expect(data.errors).toStrictEqual({
        effectiveDate: "inThePast",
        serviceFeePercent: "invalidNumber",
      });
      expect(data.values.serviceFeePercent).toBe(value);
    },
  );

  it("非字符串（File）：400 落字段、回填空串，不写库", async () => {
    const form = scheduleForm();
    form.set("serviceFeePercent", new File(["evil"], "evil.txt", { type: "text/plain" }));

    const data = await rejectSchedule(form);
    expect(data.errors.serviceFeePercent).toBe("invalidNumber");
    expect(data.values.serviceFeePercent).toBe("");
  });

  it("同名字段提交两次：400 落字段、回填空串，不写库", async () => {
    const form = scheduleForm();
    form.append("paymentFeeFixed", "0.30");
    form.append("paymentFeeFixed", "0.50");

    const data = await rejectSchedule(form);
    expect(data.errors.paymentFeeFixed).toBe("invalidNumber");
    expect(data.values.paymentFeeFixed).toBe("");
  });

  it("非法值原样回填（values 带回用户输入，改一个字符就行）", async () => {
    const data = await rejectSchedule(formWith({ serviceFeePercent: "31" }));
    expect(data.values.serviceFeePercent).toBe("31");
    expect(data.values.paymentFeePercent).toBe("3");
  });

  it("勾「支付手续费不收」且生效日期非法：400 落日期字段，勾选状态原样回填、跳过的数字框回填空串，不写库", async () => {
    const form = scheduleForm();
    form.set("paymentFeeOff", "on");
    // 勾选后浏览器不再提交被禁用的数字框。
    form.delete("paymentFeePercent");
    form.delete("paymentFeeFixed");
    form.set("effectiveDate", "26-12-2026");

    const data = await rejectSchedule(form);
    expect(data.errors.effectiveDate).toBe("invalidDate");
    expect(Object.keys(data.errors)).toEqual(["effectiveDate"]);
    // 勾选保持勾上（重渲染时框保持禁用），跳过的框回填空串。
    expect(data.values.paymentFeeOff).toBe("on");
    expect(data.values.paymentFeePercent).toBe("");
    expect(data.values.paymentFeeFixed).toBe("");
    // 没勾的那一项照常回填原值。
    expect(data.values.serviceFeePercent).toBe("6");
  });

  it("不认识的 intent（含 File / 重复键）：400，不写库", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const before = await scheduleCount();

    for (const form of [
      formWith({ intent: "evil" }),
      (() => {
        const duplicated = scheduleForm();
        duplicated.append("intent", "schedule");
        return duplicated;
      })(),
      (() => {
        const file = scheduleForm();
        file.set("intent", new File(["evil"], "evil.txt", { type: "text/plain" }));
        return file;
      })(),
    ]) {
      const caught = await catchThrown(() =>
        operatorFeeRates.action(actionArgs(form, { Cookie: cookie })),
      );
      expect(thrownStatus(caught)).toBe(400);
    }
    expect(await scheduleCount()).toBe(before);
  });
});

describe("action：撤销", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(ACTION_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 两条待生效：A 在 1 小时后（T1）生效、费率 OTHER_RATES；B 在 2 小时后
  // （T2）、费率 RATES_B。撤销 B 时「目标前一刻的值」是 A 的费率——不是
  // 当时的当前生效值（默认 5% / 2.7%），两个断言才能分开。
  const T1 = new Date("2026-12-25T04:00:00.000Z");
  const T2 = new Date("2026-12-25T05:00:00.000Z");
  const RATES_B: FeeRates = {
    serviceFee: { bps: 900, fixed: 0 },
    paymentFee: { bps: 300, fixed: 10 },
  };

  function revokeForm(id: string): FormData {
    const form = new FormData();
    form.set("intent", "revoke");
    form.set("id", id);
    return form;
  }

  /** 造 A、B 两条待生效（fake 不校验，直接写越界时刻也行）。 */
  async function appendTwoPending(): Promise<{ a: string; b: string }> {
    await appendSchedule({
      effectiveFrom: T1,
      rates: OTHER_RATES,
      createdBy: "operator-1",
      createdAt: new Date("2026-12-24T00:00:00.000Z"),
    });
    await appendSchedule({
      effectiveFrom: T2,
      rates: RATES_B,
      createdBy: "operator-1",
      createdAt: new Date("2026-12-24T01:00:00.000Z"),
    });
    const schedules = await state.repo!.listFeeRateSchedules();
    return {
      a: schedules.find((s) => s.effectiveFrom.getTime() === T1.getTime())!.id,
      b: schedules.find((s) => s.effectiveFrom.getTime() === T2.getTime())!.id,
    };
  }

  it("撤销后一条待生效：同一生效时刻追加一条，rates 等于目标前一刻的值（前一条的费率，不是当时的当前生效值）", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const { b } = await appendTwoPending();
    const before = await scheduleCount();

    const result = (await operatorFeeRates.action(
      actionArgs(revokeForm(b), { Cookie: cookie }),
    )) as Response;

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe("/operator/fee-rates?saved=1");

    // 只追加：多出一行，且与目标同刻。
    const after = await state.repo!.listFeeRateSchedules();
    expect(after).toHaveLength(before + 1);
    const sameTime = after.filter(
      (s) => s.effectiveFrom.getTime() === T2.getTime(),
    );
    expect(sameTime).toHaveLength(2);
    const appended = sameTime.find((s) => s.id !== b)!;
    // 值等于撤销前一刻的生效值 = A 的费率；若错取「当前生效值」会是
    // 默认的 5% / 2.7%，断言即可分开。
    expect(appended.rates).toEqual(OTHER_RATES);
    expect(appended.createdBy).toBe("operator-1");
    // 「已被替代」要求 createdAt 严格更晚：max(now, 目标.createdAt + 1ms)。
    const target = await state.repo!.listFeeRateSchedules().then((all) =>
      all.find((s) => s.id === b)!,
    );
    expect(appended.createdAt.getTime()).toBe(
      Math.max(ACTION_NOW.getTime(), target.createdAt.getTime() + 1),
    );

    // 页面上原那条显示「已被替代」，新条不标（同刻按 createdAt 升序）。
    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    const pendingRows = data.pending.filter(
      (row) => row.effectiveFrom === formatDateTime(T2, "en"),
    );
    expect(pendingRows).toHaveLength(2);
    expect(pendingRows.map((row) => row.superseded)).toEqual([true, false]);
  });

  it("撤销后到点：生效的是旧值（目标前一刻的值），被撤那条的费率不再生效", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    const { b } = await appendTwoPending();

    await operatorFeeRates.action(
      actionArgs(revokeForm(b), { Cookie: cookie }),
    );

    vi.setSystemTime(new Date(T2.getTime() + 60_000));
    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    // A 的费率（= 撤销行带进去的旧值），不是 B 的 9% / 3% + NZ$0.10。
    expect(data.current.serviceFee).toBe("1% + NZ$0.05");
    expect(data.current.paymentFee).toBe("2% + NZ$0.06");
  });

  // 目标 createdAt 等于「现在」时，max(now, 目标.createdAt + 1ms) 走 +1ms 那边：
  // 少了这 1ms，撤销行与目标同毫秒，「已被替代」的严格更晚判定失效，
  // 撤销等于没撤，到点后生效的仍是被撤那条的费率。
  it("目标 createdAt 等于现在：撤销行 createdAt = 目标 + 1ms，目标显示已被替代，到点后生效旧值", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    await appendSchedule({
      effectiveFrom: T1,
      rates: OTHER_RATES,
      createdBy: "operator-1",
      createdAt: new Date("2026-12-24T00:00:00.000Z"),
    });
    await appendSchedule({
      effectiveFrom: T2,
      rates: RATES_B,
      createdBy: "operator-1",
      createdAt: ACTION_NOW,
    });
    const target = (await state.repo!.listFeeRateSchedules()).find(
      (s) => s.effectiveFrom.getTime() === T2.getTime(),
    )!;
    expect(target.createdAt.getTime()).toBe(ACTION_NOW.getTime());

    vi.setSystemTime(ACTION_NOW);
    const result = (await operatorFeeRates.action(
      actionArgs(revokeForm(target.id), { Cookie: cookie }),
    )) as Response;
    expect(result.status).toBe(302);

    const appended = (await state.repo!.listFeeRateSchedules()).find(
      (s) => s.effectiveFrom.getTime() === T2.getTime() && s.id !== target.id,
    )!;
    expect(appended.createdAt.getTime()).toBe(target.createdAt.getTime() + 1);

    const data = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    const targetRow = data.pending.find((row) => row.id === target.id)!;
    expect(targetRow.superseded).toBe(true);

    vi.setSystemTime(new Date(T2.getTime() + 60_000));
    const later = await operatorFeeRates.loader(
      loaderArgs({ Cookie: cookie }),
    );
    // A 的费率（撤销前一刻的值），不是被撤 B 的 9% / 3% + NZ$0.10。
    expect(later.current.serviceFee).toBe("1% + NZ$0.05");
    expect(later.current.paymentFee).toBe("2% + NZ$0.06");
  });

  it("撤销已生效的排期：400（notRevocable），不写库", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    await appendSchedule({
      effectiveFrom: new Date("2026-12-24T00:00:00.000Z"),
      rates: OTHER_RATES,
      createdBy: "operator-1",
      createdAt: new Date("2026-12-23T00:00:00.000Z"),
    });
    const target = (await state.repo!.listFeeRateSchedules()).find(
      (s) => s.effectiveFrom.getTime() === new Date("2026-12-24T00:00:00.000Z").getTime(),
    )!;
    const before = await scheduleCount();

    const result = (await operatorFeeRates.action(
      actionArgs(revokeForm(target.id), { Cookie: cookie }),
    )) as { data: { intent: string; error: string }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.intent).toBe("revoke");
    expect(result.data.error).toBe("notRevocable");
    expect(await scheduleCount()).toBe(before);
  });

  it("撤销已被替代的排期：400，不写库", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    // 同刻两条：D 先录入（被 E 替代），E 不标。
    const t3 = new Date("2026-12-25T06:00:00.000Z");
    await appendSchedule({
      effectiveFrom: t3,
      rates: OTHER_RATES,
      createdBy: "operator-1",
      createdAt: new Date("2026-12-24T00:00:00.000Z"),
    });
    await appendSchedule({
      effectiveFrom: t3,
      rates: RATES_B,
      createdBy: "operator-1",
      createdAt: new Date("2026-12-24T01:00:00.000Z"),
    });
    const superseded = (await state.repo!.listFeeRateSchedules()).find(
      (s) =>
        s.effectiveFrom.getTime() === t3.getTime() &&
        s.rates.serviceFee.bps === OTHER_RATES.serviceFee.bps,
    )!;
    const before = await scheduleCount();

    const result = (await operatorFeeRates.action(
      actionArgs(revokeForm(superseded.id), { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(await scheduleCount()).toBe(before);
  });

  it("撤销同毫秒并列里已被替代的前一条：400，不写库", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    // 同刻同毫秒两条（FEE-012）：前一条按插入顺序被判「已被替代」。
    const t4 = new Date("2026-12-26T06:00:00.000Z");
    const sameMs = new Date("2026-12-25T00:00:00.000Z");
    await appendSchedule({
      effectiveFrom: t4,
      rates: OTHER_RATES,
      createdBy: "operator-1",
      createdAt: sameMs,
    });
    await appendSchedule({
      effectiveFrom: t4,
      rates: RATES_B,
      createdBy: "operator-1",
      createdAt: sameMs,
    });
    const superseded = (await state.repo!.listFeeRateSchedules()).find(
      (s) =>
        s.effectiveFrom.getTime() === t4.getTime() &&
        s.rates.serviceFee.bps === OTHER_RATES.serviceFee.bps,
    )!;
    const before = await scheduleCount();

    const result = (await operatorFeeRates.action(
      actionArgs(revokeForm(superseded.id), { Cookie: cookie }),
    )) as { init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(await scheduleCount()).toBe(before);
  });

  it.each(["no-such-id", "", "\u0000"] as const)(
    "撤销不存在的 id（%j）：400，不写库",
    async (id) => {
      const { operatorFeeRates } = await loadRoute();
      const cookie = await loginFinance();
      await appendTwoPending();
      const before = await scheduleCount();

      const result = (await operatorFeeRates.action(
        actionArgs(revokeForm(id), { Cookie: cookie }),
      )) as { init: ResponseInit };

      expect(result.init.status).toBe(400);
      expect(await scheduleCount()).toBe(before);
    },
  );
});

describe("action：门禁", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(ACTION_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("未登录 POST：302 到登录页，不写库", async () => {
    const { operatorFeeRates } = await loadRoute();
    const before = await scheduleCount();

    const caught = await catchThrown(() =>
      operatorFeeRates.action(actionArgs(scheduleForm())),
    );

    expect(thrownStatus(caught)).toBe(302);
    const location =
      caught instanceof Response ? caught.headers.get("Location") : null;
    expect(location).toMatch(/^\/login\?redirectTo=/);
    expect(await scheduleCount()).toBe(before);
  });

  it.each(
    (
      [
        ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
        [
          "Requester",
          () => createUserAndLogin("requester-1", "+64210000001", "requester"),
        ],
      ] as const
    ).flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, login] as const),
    ),
  )("%s POST %s：403，不写库", async (_label, url, login) => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await login();
    const before = await scheduleCount();

    const caught = await catchThrown(() =>
      operatorFeeRates.action(
        actionArgs(scheduleForm(), { Cookie: cookie }, { url }),
      ),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await scheduleCount()).toBe(before);
  });

  it("general Operator POST 合法排期表单：403（费率只归财务），不写库", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );
    const before = await scheduleCount();

    const caught = await catchThrown(() =>
      operatorFeeRates.action(
        actionArgs(scheduleForm(), { Cookie: cookie }),
      ),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await scheduleCount()).toBe(before);
  });

  /** 带勾选框的排期表单：勾一项、对应数字框缺失（同页面勾选后的提交）。 */
  function offScheduleForm(): FormData {
    const form = scheduleForm();
    form.set("paymentFeeOff", "on");
    form.delete("paymentFeePercent");
    form.delete("paymentFeeFixed");
    return form;
  }

  // 带勾选框也一样：费率的写权限只看权限档位，与表单里带没带新字段无关。
  it.each(
    (
      [
        ["general Operator", () => createOperator("operator-2", "+64210000005", "general")],
        ["未设权限的 Operator", () => createOperator("operator-none", "+64219941099")],
      ] as const
    ).flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, login] as const),
    ),
  )("%s 带勾选框 POST %s：403，不写库", async (_label, url, login) => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await login();
    const before = await scheduleCount();

    const caught = await catchThrown(() =>
      operatorFeeRates.action(
        actionArgs(offScheduleForm(), { Cookie: cookie }, { url }),
      ),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await scheduleCount()).toBe(before);
  });

  it.each([
    ["外站 Origin（finance Operator）", "finance"],
    ["只带外站 Referer（general Operator）", "general"],
  ] as const)("%s：403，不写库（#226）", async (_label, permission) => {
    const { operatorFeeRates } = await loadRoute();
    const cookie =
      permission === "finance"
        ? await loginFinance()
        : await createOperator("operator-2", "+64210000005", "general");
    const before = await scheduleCount();

    const caught = await catchThrown(() =>
      operatorFeeRates.action(
        permission === "finance"
          ? actionArgs(scheduleForm(), {
              Cookie: cookie,
              Origin: "https://evil.example",
            })
          : actionArgs(
              scheduleForm(),
              { Cookie: cookie, Referer: "https://evil.example/x" },
              { noOrigin: true },
            ),
      ),
    );

    // 同源检查 throw 裸 Response（不是 data()），直接读 .status。
    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).status).toBe(403);
    expect(await scheduleCount()).toBe(before);
  });
});

// 审计（#3103，ADR 0027）：成功与写库同一事务（内存实现只保留成功后
// 追加的顺序语义）；审计只记对象 id，不复制费率数值。
describe("action：审计（#3103）", () => {
  /** 审计记录（发生时刻倒序）：走 vi.mock 换上的 InMemoryAuditLog。 */
  async function auditRows() {
    return (await auditState.audit!.list({}, { page: 1, pageSize: 50 })).rows;
  }

  /** 排期之外新追加的那一行的 id（预置只有 id 为 initial 的一条）。 */
  async function appendedScheduleId(): Promise<string> {
    const all = await state.repo!.listFeeRateSchedules();
    const appended = all.find((s) => s.id !== "initial");
    if (appended === undefined) {
      throw new Error("expected an appended fee rate schedule");
    }
    return appended.id;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(ACTION_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("排期成功：恰好一条 feeRate.schedule，整条字段与票面一致，object 是新排期 id", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();

    const response = (await operatorFeeRates.action(
      actionArgs(scheduleForm(), { Cookie: cookie }),
    )) as Response;

    expect(response.status).toBe(302);
    const newId = await appendedScheduleId();
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-1" });
    expect(rows[0].action).toBe("feeRate.schedule");
    expect(rows[0].subject).toBeNull();
    expect(rows[0].object).toEqual({ type: "feeRateSchedule", id: newId });
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("撤销成功：恰好一条 feeRate.revoke，object 是被撤销的排期 id，不是新追加行的 id", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    // 造一条待生效（1 小时后生效，与 ACTION_NOW 错开）再撤销它。
    const T1 = new Date("2026-12-25T04:00:00.000Z");
    await appendSchedule({
      effectiveFrom: T1,
      rates: OTHER_RATES,
      createdBy: "operator-1",
      createdAt: new Date("2026-12-24T00:00:00.000Z"),
    });
    const revokedId = await appendedScheduleId();

    const response = (await operatorFeeRates.action(
      actionArgs(
        (() => {
          const form = new FormData();
          form.set("intent", "revoke");
          form.set("id", revokedId);
          return form;
        })(),
        { Cookie: cookie },
      ),
    )) as Response;

    expect(response.status).toBe(302);
    // 撤销会在同一生效时刻追加一条「目标前一刻的值」：新追加行的 id 与
    // 被撤销的 id 不同——审计记的是被撤销那条。
    const appendedId = (await state.repo!.listFeeRateSchedules())
      .map((s) => s.id)
      .filter((id) => id !== "initial" && id !== revokedId)[0];
    expect(appendedId).toBeDefined();
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe("feeRate.revoke");
    expect(rows[0].actor).toEqual({ kind: "user", userId: "operator-1" });
    expect(rows[0].object).toEqual({ type: "feeRateSchedule", id: revokedId });
    expect(rows[0].object!.id).not.toBe(appendedId);
    expect(rows[0].subject).toBeNull();
    expect(rows[0].scopeOrganizationId).toBeNull();
    expect(rows[0].reason).toBeNull();
  });

  it("排期校验失败（400）：审计 0 条", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await loginFinance();
    // 生效时刻早于 ACTION_NOW：parseFeeRateForm 就拒绝，进不了写库。
    const form = scheduleForm();
    form.set("effectiveDate", "2026-12-24");
    form.set("effectiveTime", "16:00");

    const result = (await operatorFeeRates.action(
      actionArgs(form, { Cookie: cookie }),
    )) as { init: { status: number } };

    expect(result.init.status).toBe(400);
    expect(await auditRows()).toHaveLength(0);
  });

  it("general Operator POST 合法排期表单：403，审计 0 条", async () => {
    const { operatorFeeRates } = await loadRoute();
    const cookie = await createOperator("operator-2", "+64210000005", "general");

    const caught = await catchThrown(() =>
      operatorFeeRates.action(actionArgs(scheduleForm(), { Cookie: cookie })),
    );

    expect(thrownStatus(caught)).toBe(403);
    expect(await auditRows()).toHaveLength(0);
  });
});
