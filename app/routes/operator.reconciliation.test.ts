// /operator/reconciliation 的 loader 契约（#1498，#1446 拆 2/2）：财务门禁
//（ADR 0006——未登录 302 到登录页，Worker / Requester / general Operator /
// 未设权限或权限列是脏值的 Operator 403，页面与 .data 请求都挡）与四组
// 对账数据（reconcile 的结果原样下发，金额仍是整数分，由组件的 Money 加
// NZ$ 前缀），以及缺银行账户的待付（#1448：第四个查询 previewPayout() 取
// 缺账户的 Worker id，金额取对账同一份账本快照）。mock、账号与登录夹具和打款页测试共用（app/test/payout-routes.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.reconciliation";
// 夹具要排在其余模块前面 import：vi.mock 提升到文件最前面，下面一 import
// session.server → repository.server 就会触发 mock 工厂，那时夹具必须已经
// 初始化（写法同打款页测试）。
import { countingProxy } from "../test/counting-proxy";
import {
  GUARANTEE_PAYOUT_MEMO_PREFIX,
  LEGACY_OPERATOR_MARKER,
} from "../core/guarantee-refund";
import {
  bankedWorker,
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
    accountNumber: "12-3456-7890123-000",
    payableEntryIds: [],
  };
}

const NEW_PAYOUT = { at: NOW, operatorId: "operator-1" };

/** 跑一次 loader 会调到的 Repository 方法（整份调用表的键）：会话取用户
 *  一次，对账自己查账本、批次行、批次，Guarantee 两列口径再按 jobId 批量
 *  查一次网关退款结果、一次线下转账登记（#3403，没有赔付分录时也照常
 *  以空数组调用），previewPayout 再查一次账本和银行账户。没有别的——
 *  查库次数不随 Worker 数、赔付工单数增长。 */
const REPO_METHODS = [
  "getUser",
  "getUsersByIds",
  "listGatewayRefundOutcomes",
  "listGuaranteeOfflineTransfers",
  "listLedgerEntries",
  "listPayoutLines",
  "listPayouts",
  "listWorkerBankAccounts",
];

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

  it("批次行的完整账号不下发：序列化后的 loader 返回值不含建批账号串（#1722）", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.savePayoutWithLines(
      NEW_PAYOUT,
      [pendingLine("worker-1", 10_000)],
      [],
    );
    // 先确认库里确实有这一批的批次行、且建批账号确实是断言里的那个串：
    // 否定断言才不是空过（listPayoutLines 只回掩码，#1722）。
    const stored = await state.repo!.listPayoutLines();
    expect(stored.length).toBeGreaterThan(0);
    expect(stored[0]).toMatchObject({
      accountNumberMasked: "12-••••-•••••23-00",
    });
    const batch = await state.repo!.getPayoutBatch(stored[0]!.payoutId);
    expect(batch?.lines[0]?.accountNumber).toBe("12-3456-7890123-000");

    const data = await operatorReconciliation.loader(
      loaderArgs({ Cookie: cookie }),
    );

    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("12-3456-7890123-000");
    expect(serialized).not.toContain("accountNumber");
  });

  it("显示名按界面语言取：zh-CN 的 cookie 下发中文名，非预置账号回落到 id 本身（#1689）", async () => {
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
      w9: "w9",
    });
    expect(data.workerNames).toEqual({ "worker-1": "工人 1", w9: "w9" });
  });

  it("有 displayName 的 Worker：workerNames 显示 displayName，不再是种子预置名（#1689）", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    await state.repo!.updateUserDisplayName("worker-1", "Alice");
    await state.repo!.savePayoutWithLines(
      NEW_PAYOUT,
      [pendingLine("worker-1", 10_000)],
      [],
    );

    const data = await operatorReconciliation.loader(
      loaderArgs({ Cookie: cookie }),
    );

    expect(data.workerNames).toEqual({ "worker-1": "Alice" });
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
    // 多扣的 Worker 要有显示名。w1 也有：上面的夹具给它记了 500 应付
    //（GUARANTEE → PAYABLE:w1）、它没有银行账户，所以同时出现在「缺银行
    // 账户的待付」里（#1448），金额是这 500。
    expect(data.reconciliation.missingBankAccount).toEqual({
      byWorker: [{ workerId: "w1", amount: 500 }],
      total: 500,
    });
    expect(data.workerNames).toEqual({
      w1: "w1",
      "worker-2": "Worker 2",
    });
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

  it("查库次数固定：1 位和 3 位待转账 Worker 时 Repository 的调用表相同，查询次数不随 Worker 数增长，不逐个 Worker 查", async () => {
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
    // previewPayout 固定三次查询（账本、银行账户、批次行，#3329 起预览也
    // 要读批次行算每人笔数），加上对账自己的三次。
    expect(withThree.calls.listLedgerEntries).toBe(2);
    expect(withThree.calls.listPayoutLines).toBe(2);
    expect(withThree.calls.listPayouts).toBe(1);
    expect(withThree.calls.listWorkerBankAccounts).toBe(1);
    expect(Object.keys(withThree.calls).sort()).toEqual(REPO_METHODS);
  });

  it("Guarantee 两列口径（#3403）：1 笔和 3 笔赔付工单时调用表相同，网关结果与线下转账登记各批量查一次，不逐单查", async () => {
    const { operatorReconciliation } = await loadRoute();
    const cookie = await loginFinance();
    // 新格式的 Guarantee 赔付分录 + 一条 #3035 之前的存量分录：两列都有
    // 值，loader 绑定的状态判断才两头都被验到（状态 null 归已退成功，
    // 派发器还没跑的新格式分录归处理中 / 失败）。
    const payoutEntry = (jobId: string, memo: string) => ({
      at: NOW,
      from: "GUARANTEE",
      to: "REQUESTER:r1",
      amount: 10_000,
      jobId,
      memo,
    });
    await state.repo!.appendLedgerEntry(
      payoutEntry(
        "job-legacy",
        `${GUARANTEE_PAYOUT_MEMO_PREFIX}claim-old${LEGACY_OPERATOR_MARKER}operator-1`,
      ),
    );
    await state.repo!.appendLedgerEntry(
      payoutEntry("job-1", `${GUARANTEE_PAYOUT_MEMO_PREFIX}claim-1`),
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
        guarantee: data.reconciliation.guarantee,
      };
    };
    const withOne = await countLoader();
    await state.repo!.appendLedgerEntry(
      payoutEntry("job-2", `${GUARANTEE_PAYOUT_MEMO_PREFIX}claim-2`),
    );
    await state.repo!.appendLedgerEntry(
      payoutEntry("job-3", `${GUARANTEE_PAYOUT_MEMO_PREFIX}claim-3`),
    );
    const withThree = await countLoader();

    // 先确认两列口径确实经 loader 生效、两轮数据量确实不同（否则下面
    // 的计数断言空过）：存量归已退成功，赔付工单每多一笔处理中 +10_000。
    expect(withOne.guarantee.paidToRequesters).toBe(20_000);
    expect(withOne.guarantee.refundedToRequesters).toBe(10_000);
    expect(withOne.guarantee.pendingToRequesters).toBe(10_000);
    expect(withThree.guarantee.paidToRequesters).toBe(40_000);
    expect(withThree.guarantee.refundedToRequesters).toBe(10_000);
    expect(withThree.guarantee.pendingToRequesters).toBe(30_000);
    expect(withOne.calls).toEqual(withThree.calls);
    expect(withThree.calls.listGatewayRefundOutcomes).toBe(1);
    expect(withThree.calls.listGuaranteeOfflineTransfers).toBe(1);
    // 没有别的查询：整份调用表和上面待转账用例相同（jobIds 为空时两个
    // 方法也照常调用，各请求的查询次数一致）。
    expect(Object.keys(withThree.calls).sort()).toEqual(REPO_METHODS);
  });

  describe("缺银行账户的待付（#1448）", () => {
    /** Acceptance 后 Job 价格从 SECURED 转进 PAYABLE。 */
    const payableEntry = (workerId: string, amount: number) => ({
      at: NOW,
      from: `SECURED:job-${workerId}`,
      to: `PAYABLE:${workerId}`,
      amount,
      memo: "Acceptance (test fixture)",
    });

    it("一位有银行账户、一位没有：只有没有账户的 Worker 出现在这一组（显示名 + 金额）；下发数据里没有账号、户名，也没有打款预览的行", async () => {
      const { operatorReconciliation } = await loadRoute();
      const cookie = await loginFinance();
      // worker-1 有银行账户、应付 10_000；worker-2 没有账户、应付 5_500。
      await bankedWorker("worker-1", "+64210000012");
      await state.repo!.createUser({
        id: "worker-2",
        phone: "+64210000013",
        role: "worker",
      });
      await state.repo!.appendLedgerEntry(payableEntry("worker-1", 10_000));
      await state.repo!.appendLedgerEntry(payableEntry("worker-2", 5_500));
      // 对照对象：worker-1 的账户确实在库里，户名、账号是下面不许出现的值。
      const accountName = "Worker worker-1";
      const accountNumber = "12-3456-0000001-000";
      // 普通读取只回掩码（#1463）：完整账号走解密入口核对。
      expect(
        (await state.repo!.listWorkerBankAccountsForPayout()).find(
          (account) => account.userId === "worker-1",
        ),
      ).toMatchObject({ accountName, accountNumber });

      const data = await operatorReconciliation.loader(
        loaderArgs({ Cookie: cookie }),
      );

      expect(data.reconciliation.missingBankAccount).toEqual({
        byWorker: [{ workerId: "worker-2", amount: 5_500 }],
        total: 5_500,
      });
      // 显示名只给这一组里的 Worker：有账户的 worker-1 不在这组，也不下发名字。
      expect(data.workerNames).toEqual({ "worker-2": "Worker 2" });
      // 只下发显示名和金额：loaderData 的形状里没有打款预览（lines），
      // 每一行只有 workerId 和 amount，序列化后不含账号、户名。
      expect(Object.keys(data).sort()).toEqual([
        "lang",
        "reconciliation",
        "workerNames",
      ]);
      expect(
        Object.keys(data.reconciliation.missingBankAccount).sort(),
      ).toEqual(["byWorker", "total"]);
      expect(
        Object.keys(data.reconciliation.missingBankAccount.byWorker[0]).sort(),
      ).toEqual(["amount", "workerId"]);
      const serialized = JSON.stringify(data);
      expect(serialized).not.toContain(accountNumber);
      expect(serialized).not.toContain(accountName);
    });

    it("PAYABLE 余额为 0 的 Worker 不出现在这一组：没有应付的，和应付已经入批（转进 PAYOUT_PENDING）的", async () => {
      const { operatorReconciliation } = await loadRoute();
      const cookie = await loginFinance();
      await state.repo!.createUser({
        id: "worker-1",
        phone: "+64210000002",
        role: "worker",
      });
      await state.repo!.createUser({
        id: "worker-2",
        phone: "+64210000003",
        role: "worker",
      });
      await state.repo!.appendLedgerEntry(payableEntry("worker-2", 5_500));
      await state.repo!.appendLedgerEntry(payableEntry("worker-1", 10_000));
      await state.repo!.appendLedgerEntry({
        at: NOW,
        from: "PAYABLE:worker-1",
        to: "PAYOUT_PENDING:worker-1",
        amount: 10_000,
        memo: "Payout batch (test fixture)",
      });

      const data = await operatorReconciliation.loader(
        loaderArgs({ Cookie: cookie }),
      );

      expect(data.reconciliation.missingBankAccount).toEqual({
        byWorker: [{ workerId: "worker-2", amount: 5_500 }],
        total: 5_500,
      });
      // 对照：入批的 worker-1 出现在待转账组，余额确实是 0。
      expect(data.reconciliation.payoutPending.byWorker).toEqual([
        { workerId: "worker-1", ledger: 10_000, expected: 0, diff: 10_000 },
      ]);
    });

    it("没有缺账户的待付（账本为空）：空组，没有行、合计是 0", async () => {
      const { operatorReconciliation } = await loadRoute();
      const cookie = await loginFinance();

      const data = await operatorReconciliation.loader(
        loaderArgs({ Cookie: cookie }),
      );

      expect(data.reconciliation.missingBankAccount).toEqual({
        byWorker: [],
        total: 0,
      });
      expect(data.workerNames).toEqual({});
    });

    it("查库次数固定：1 位和 3 位缺银行账户 Worker 时 Repository 的调用表相同，银行账户和账本各查固定次数，不逐个 Worker 查", async () => {
      const { operatorReconciliation } = await loadRoute();
      const cookie = await loginFinance();
      // 三位都没有银行账户：应付留在 PAYABLE。
      await state.repo!.appendLedgerEntry(payableEntry("worker-1", 10_000));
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
          rows: data.reconciliation.missingBankAccount.byWorker,
          names: data.workerNames,
        };
      };
      const withOne = await countLoader();
      await state.repo!.appendLedgerEntry(payableEntry("worker-2", 2_000));
      await state.repo!.appendLedgerEntry(payableEntry("worker-3", 3_000));
      const withThree = await countLoader();

      // 先确认两次的数据量确实不同（否则下面的断言空过）。
      expect(withOne.rows).toEqual([{ workerId: "worker-1", amount: 10_000 }]);
      expect(withThree.rows).toEqual([
        { workerId: "worker-1", amount: 10_000 },
        { workerId: "worker-2", amount: 2_000 },
        { workerId: "worker-3", amount: 3_000 },
      ]);
      expect(withOne.names).toEqual({ "worker-1": "Worker 1" });
      expect(withThree.names).toEqual({
        "worker-1": "Worker 1",
        "worker-2": "Worker 2",
        "worker-3": "worker-3",
      });
      expect(withOne.calls).toEqual(withThree.calls);
      // previewPayout 固定三次查询（账本、银行账户、批次行，#3329 起预览也
      // 要读批次行算每人笔数），加上对账自己的三次。
      // Worker 名（#1689）合并去重后一次批量取回，不随 Worker 数增长。
      expect(withThree.calls.getUsersByIds).toBe(1);
      expect(withThree.calls.listWorkerBankAccounts).toBe(1);
      expect(withThree.calls.listLedgerEntries).toBe(2);
      expect(withThree.calls.listPayoutLines).toBe(2);
      expect(withThree.calls.listPayouts).toBe(1);
      // 没有别的查询：整份调用表只有会话取用户（getUser）和上面四个方法，
      // 不会跟着 Worker 数多出别的方法。
      expect(Object.keys(withThree.calls).sort()).toEqual(REPO_METHODS);
      expect(Object.keys(withOne.calls).sort()).toEqual(REPO_METHODS);
    });
  });
});
