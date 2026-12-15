// /operator/reconciliation 的 loader 契约（#1498，#1446 拆 2/2）：财务门禁
//（ADR 0006——未登录 302 到登录页，Worker / Requester / general Operator /
// 未设权限或权限列是脏值的 Operator 403，页面与 .data 请求都挡）与四组
// 对账数据（reconcile 的结果原样下发，金额仍是整数分，由组件的 Money 加
// NZ$ 前缀）。mock、账号与登录夹具和打款页测试共用（app/test/payout-routes.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.reconciliation";
// 夹具要排在其余模块前面 import：vi.mock 提升到文件最前面，下面一 import
// session.server → repository.server 就会触发 mock 工厂，那时夹具必须已经
// 初始化（写法同打款页测试）。
import { countingProxy } from "../test/counting-proxy";
import {
  catchThrown,
  createOperator,
  createUserAndLogin,
  dirtyOperatorPermission,
  DIRTY_PERMISSIONS,
  PAYOUT_ROUTE_NOW as NOW,
  payoutRouteMarketplaceModule,
  payoutRouteRepositoryModule,
  payoutRouteState as state,
  resetPayoutRouteState,
} from "../test/payout-routes";
import { t, userNameKey } from "../i18n";
import { serializeLangCookie } from "../i18n/lang.server";

vi.mock("../db/repository.server", () => payoutRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => payoutRouteMarketplaceModule());

const PAGE_URL = "http://x/operator/reconciliation";
const DATA_URL = "http://x/operator/reconciliation.data";

async function loadRoute() {
  vi.resetModules();
  const operatorReconciliation = await import("./operator.reconciliation");
  const { commitLogin } = await import("../auth/session.server");
  return { operatorReconciliation, commitLogin };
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
  const { operatorReconciliation } = await loadRoute();

  const caught = await catchThrown(() =>
    operatorReconciliation.loader(loaderArgs(headers, url)),
  );

  expect(thrownStatus(caught)).toBe(403);
}

/** 一行待转账的批次行（#1307 起批次的明细在批次行里）。 */
function pendingLine(workerId: string, amount: number) {
  return {
    workerId,
    amount,
    recovered: 0,
    accountName: "Alex Sample",
    accountNumber: "12-3456-7890123-00",
    payableEntryIds: [],
  };
}

const NEW_PAYOUT = { at: NOW, operatorId: "operator-1" };

/** 建一个 finance Operator 并登录，返回 Cookie。 */
async function loginFinance(): Promise<string> {
  await loadRoute();
  return createOperator("operator-1", "+64210000004", "finance");
}

beforeEach(resetPayoutRouteState);

describe("/operator/reconciliation loader：财务门禁", () => {
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Freconciliation", async () => {
    const { operatorReconciliation } = await loadRoute();

    const caught = await catchThrown(() =>
      operatorReconciliation.loader(loaderArgs()),
    );

    expect(thrownStatus(caught)).toBe(302);
    const location =
      caught instanceof Response ? caught.headers.get("Location") : null;
    expect(location).toBe("/login?redirectTo=%2Foperator%2Freconciliation");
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
  ] as const)("general Operator，请求 %s：403（对账只归财务，ADR 0006）", async (url) => {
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

  // 权限列的脏值（造法见 dirtyOperatorPermission）：对账页下发全部账本余额，
  // 页面与 .data 都要挡。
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

  it("finance Operator：放行，空数据时四组差异都是 0", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();

    const data = await operatorReconciliation.loader(
      loaderArgs({ Cookie: cookie }),
    );

    expect(data.lang).toBe("en");
    expect(data.reconciliation.payoutPending.total.diff).toBe(0);
    expect(data.reconciliation.payoutPending.byWorker).toEqual([]);
    expect(data.reconciliation.paidOut.diff).toBe(0);
    expect(data.reconciliation.guarantee.diff).toBe(0);
    expect(data.reconciliation.recovery.diff).toBe(0);
    expect(data.reconciliation.recovery.overRecovered).toEqual([]);
    // 没有要显示名字的 Worker：名字表是空对象（键总是下发）。
    expect(data.workerNames).toEqual({});
  });
});

describe("/operator/reconciliation loader：四组对账数据", () => {
  it("有待转账批次：PAYOUT_PENDING 按 Worker 下发账本 / 对照 / 差异，Worker 用显示名、不下发裸 id；四组差异都是 0", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    // 预置账号的 id 能映射到显示名；其余三组照旧是 0。
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.savePayoutWithLines(
      NEW_PAYOUT,
      [pendingLine("worker-1", 10_000)],
      [
        {
          at: NOW,
          from: "PAYABLE:worker-1",
          to: "PAYOUT_PENDING:worker-1",
          amount: 10_000,
          memo: "Payout batch (test fixture)",
        },
      ],
    );

    const data = await operatorReconciliation.loader(
      loaderArgs({ Cookie: cookie }),
    );

    expect(data.reconciliation.payoutPending.byWorker).toEqual([
      {
        workerId: "worker-1",
        ledger: 10_000,
        expected: 10_000,
        diff: 0,
      },
    ]);
    expect(data.reconciliation.payoutPending.total).toEqual({
      ledger: 10_000,
      expected: 10_000,
      diff: 0,
    });
    expect(data.reconciliation.paidOut.diff).toBe(0);
    expect(data.reconciliation.guarantee.diff).toBe(0);
    expect(data.reconciliation.recovery.diff).toBe(0);
    expect(data.workerNames).toEqual({ "worker-1": "Worker 1" });
  });

  it("显示名按界面语言取：zh-CN 的 cookie 下发中文名，非预置账号回落到「未知用户」", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    const langCookie = await serializeLangCookie("zh-CN");
    await state.repo!.savePayoutWithLines(
      NEW_PAYOUT,
      [pendingLine("worker-1", 5_000), pendingLine("w9", 3_000)],
      [],
    );

    const data = await operatorReconciliation.loader(
      loaderArgs({ Cookie: `${cookie}; ${langCookie}` }),
    );

    expect(data.lang).toBe("zh-CN");
    expect(data.workerNames).toEqual({
      "worker-1": t("zh-CN", userNameKey("worker-1")),
      w9: t("zh-CN", userNameKey("w9")),
    });
    expect(data.workerNames).toEqual({ "worker-1": "工人 1", w9: "未知用户" });
  });

  it("批次行是 pending、账本里却没有 PAYOUT_PENDING 条目：只有 PAYOUT_PENDING 组有差异，其余三组是 0", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    await state.repo!.savePayoutWithLines(
      NEW_PAYOUT,
      [pendingLine("w1", 10_000)],
      [],
    );

    const data = await operatorReconciliation.loader(
      loaderArgs({ Cookie: cookie }),
    );

    expect(data.reconciliation.payoutPending.total).toEqual({
      ledger: 0,
      expected: 10_000,
      diff: -10_000,
    });
    expect(data.reconciliation.payoutPending.byWorker).toEqual([
      { workerId: "w1", ledger: 0, expected: 10_000, diff: -10_000 },
    ]);
    expect(data.reconciliation.paidOut.diff).toBe(0);
    expect(data.reconciliation.guarantee.diff).toBe(0);
    expect(data.reconciliation.recovery.diff).toBe(0);
    expect(data.reconciliation.recovery.overRecovered).toEqual([]);
  });

  it("两位 Worker 的差异在总计里相抵：总计差异是 0，但按 Worker 的两行各自有差异", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    // w1 有待转账行、账本没记（−10_000）；w2 的账本记了待转账、却没有待转账行（+10_000）。
    await state.repo!.savePayoutWithLines(
      NEW_PAYOUT,
      [pendingLine("w1", 10_000)],
      [],
    );
    await state.repo!.appendLedgerEntry({
      at: NOW,
      from: "PAYABLE:w2",
      to: "PAYOUT_PENDING:w2",
      amount: 10_000,
      memo: "Payout batch (test fixture)",
    });

    const data = await operatorReconciliation.loader(
      loaderArgs({ Cookie: cookie }),
    );

    expect(data.reconciliation.payoutPending.total.diff).toBe(0);
    expect(data.reconciliation.payoutPending.byWorker).toEqual([
      { workerId: "w1", ledger: 0, expected: 10_000, diff: -10_000 },
      { workerId: "w2", ledger: 10_000, expected: 0, diff: 10_000 },
    ]);
  });

  it("多扣但汇总后相抵：守恒式四组差异都是 0，Recovery 组下发未结 < 0 的 Worker 和多扣的金额", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    await state.repo!.createUser({
      id: "worker-2",
      phone: "+64210000003",
      role: "worker",
    });
    const entry = (from: string, to: string, amount: number) => ({
      at: NOW,
      from,
      to,
      amount,
      memo: "Recovery (test fixture)",
    });
    // w1 还欠 500、w2 多扣了 800：未结合计 −300，守恒式照样对得上。
    await state.repo!.appendLedgerEntry(entry("RECOVERY:w1", "GUARANTEE", 500));
    await state.repo!.appendLedgerEntry(entry("GUARANTEE", "PAYABLE:w1", 500));
    await state.repo!.appendLedgerEntry(
      entry("PAYABLE:worker-2", "RECOVERY:worker-2", 800),
    );

    const data = await operatorReconciliation.loader(
      loaderArgs({ Cookie: cookie }),
    );

    expect(data.reconciliation.payoutPending.total.diff).toBe(0);
    expect(data.reconciliation.paidOut.diff).toBe(0);
    expect(data.reconciliation.guarantee.diff).toBe(0);
    expect(data.reconciliation.recovery).toEqual({
      ledger: 500,
      expected: 500,
      diff: 0,
      recovered: 800,
      writeOff: 0,
      externalReceipt: 0,
      outstanding: -300,
      overRecovered: [{ workerId: "worker-2", amount: 800 }],
    });
    // 多扣的 Worker 也要有显示名。
    expect(data.workerNames).toEqual({ "worker-2": "Worker 2" });
  });

  it("调用 reconcile 时第三个参数传全部批次：老批次（只有 jsonb lines）记了 PAIDOUT，这一组的差异是 0", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    // #1307 之前的老 runPayout：直接记 PAYABLE → PAIDOUT，没有批次行。
    await state.repo!.savePayout({
      at: NOW,
      operatorId: "operator-1",
      lines: [{ workerId: "w1", amount: 6_000, reference: "ref-1" }],
    });
    await state.repo!.appendLedgerEntry({
      at: NOW,
      from: "PAYABLE:w1",
      to: "PAIDOUT:w1",
      amount: 6_000,
      memo: "Payout (test fixture)",
    });

    const data = await operatorReconciliation.loader(
      loaderArgs({ Cookie: cookie }),
    );

    // 少传批次时对照值是 0、差异是 6_000：这里对得上说明批次传进去了。
    expect(data.reconciliation.paidOut).toEqual({
      ledger: 6_000,
      expected: 6_000,
      diff: 0,
    });
  });

  it("查库次数固定：1 位和 3 位待转账 Worker 时 Repository 的调用表相同，三次查询各一次，不逐个 Worker 查", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    const batchEntry = (workerId: string, amount: number) => ({
      at: NOW,
      from: `PAYABLE:${workerId}`,
      to: `PAYOUT_PENDING:${workerId}`,
      amount,
      memo: "Payout batch (test fixture)",
    });
    await state.repo!.savePayoutWithLines(
      NEW_PAYOUT,
      [pendingLine("w1", 10_000)],
      [batchEntry("w1", 10_000)],
    );
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;

    // 造数的调用不计入：每次跑 loader 之前清零，跑完断言整份调用表。
    const countLoader = async () => {
      counted.reset();
      const data = await operatorReconciliation.loader(
        loaderArgs({ Cookie: cookie }),
      );
      return {
        calls: { ...counted.calls },
        workerCount: data.reconciliation.payoutPending.byWorker.length,
      };
    };
    const withOne = await countLoader();
    await state.repo!.savePayoutWithLines(
      { at: NOW, operatorId: "operator-1" },
      [pendingLine("w2", 2_000), pendingLine("w3", 3_000)],
      [batchEntry("w2", 2_000), batchEntry("w3", 3_000)],
    );
    const withThree = await countLoader();

    // 先确认两次的数据量确实不同（否则下面的断言空过）。
    expect(withOne.workerCount).toBe(1);
    expect(withThree.workerCount).toBe(3);
    expect(withOne.calls).toEqual(withThree.calls);
    expect(withThree.calls.listLedgerEntries).toBe(1);
    expect(withThree.calls.listPayoutLines).toBe(1);
    expect(withThree.calls.listPayouts).toBe(1);
  });
});
