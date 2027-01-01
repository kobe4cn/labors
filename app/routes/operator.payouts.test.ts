// /operator/payouts 的 loader / action 契约（#374 + #375）：财务门禁
//（ADR 0006——未登录 302 到登录页，Worker / Requester / general Operator /
// 未设权限的 Operator 403，页面与 .data 请求都挡）与统计卡 / 历史表格数据
//（展示串在服务端拼好；金额仍下发 cents，由组件的 Money 加 NZ$ 前缀）；
// #375 的执行打款 action：拒绝路径一律不写库（withoutWrite 回归网）。
// PERM-047 起执行打款要显式 intent=runPayout，缺 intent（无请求体 /
// 空表单 / JSON / text/plain）、未知或重复 intent 一律 400 不写库。
// #1309 起 action 不再按网关可用性挡 503（建批不调网关，ADR 0015）；
// #2366 起只认 Fake 的「动钱开关」删了，正式模块和 mock 工厂都不再导出
// 网关可用性；下面两条「网关不可用也照样成功」的用例改成只测建批 / 发奖励。
// loader 的预览（previewPayout：能入批的 Worker + 缺银行账户的 Worker）、
// 历史行按批次行统计与行状态也在这里测（#1309，ADR 0015）。
// repository.server / marketplace.server 换成内存 fake，夹具（mock 工厂、共享
// state、账号 / 批次数据）在 app/test/payout-routes.ts，批次明细页的测试共用。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.payouts";
// 夹具要排在其余模块前面 import：vi.mock 提升到文件最前面，下面的
// lang.server → session.server → repository.server 一 import 就会触发
// mock 工厂，那时夹具必须已经初始化（写法同 worker 路由测试）。
import {
  acceptedJob,
  bankedWorker,
  catchThrown,
  createOperator,
  createUserAndLogin,
  dirtyOperatorPermission,
  DIRTY_PERMISSIONS,
  PAYOUT_ROUTE_NOW as NOW,
  payoutRouteAuditLogModule,
  payoutRouteMarketplaceModule,
  payoutRouteRepositoryModule,
  payoutRouteState as state,
  resetPayoutRouteState,
} from "../test/payout-routes";
import { MAX_ADDITIONAL_BONUS_REASON_LENGTH } from "../core/additional-bonus";
import { balances } from "../core/ledger";
import { pendingPayables } from "../core/payout-summary";
import { countingProxy } from "../test/counting-proxy";
import { withoutIds } from "../test/without-ids";
import { saveWorkerBankAccountFixture } from "../test/worker-routes";
import { formatDateTime } from "../i18n/datetime";
import { serializeLangCookie } from "../i18n/lang.server";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  slashBackslash,
} from "../test/malicious-inputs";

vi.mock("../db/repository.server", () => payoutRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => payoutRouteMarketplaceModule());
vi.mock("../core/audit-log.server", () => payoutRouteAuditLogModule());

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

/** action 的请求参数：POST，Origin 默认同站；noOrigin 供「只带外站
 *  Referer」的用例去掉它（headers 展开只能覆盖不能删除）。body 可选：
 * 带请求体时 Content-Type 由 Request 构造器按 body 类型自动设置
 *（URLSearchParams → urlencoded、FormData → multipart、字符串 →
 * text/plain）；不带即无请求体（PERM-047 起 400，只有门禁 / 跨站 /
 * 无 intent 的用例才不带）。 */
function actionArgs(
  headers: Record<string, string> = {},
  options: { url?: string; noOrigin?: boolean; body?: BodyInit } = {},
): Route.ActionArgs {
  const base: Record<string, string> = options.noOrigin
    ? {}
    : { Origin: "http://x" };
  return {
    request: new Request(options.url ?? "http://x/operator/payouts", {
      method: "post",
      headers: { ...base, ...headers },
      ...(options.body === undefined ? {} : { body: options.body }),
    }),
    context: {},
  } as Route.ActionArgs;
}

/** 发放 Additional Bonus 的表单体（#1223）：intent + 幂等键 + 三个字段，
 *  默认全合法；fields 里的键用 undefined 表示从表单里去掉（缺失字段
 *  的用例）。 */
function bonusBody(
  fields: Record<string, string | undefined> = {},
): URLSearchParams {
  const body = new URLSearchParams({
    intent: "grantBonus",
    idempotencyKey: "01234567-89ab-cdef-0123-456789abcdef",
    workerId: "worker-1",
    amount: "25.00",
    reason: "Weekend overtime",
  });
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      body.delete(key);
    } else {
      body.set(key, value);
    }
  }
  return body;
}

/** 执行打款的表单体（PERM-047 + #3532）：action 只认恰好 1 个显式
 *  intent=runPayout，且要带 1 个合法形状的 expectedFingerprint（64 位
 *  小写 hex），否则 400 不写库。指纹的核对在 core 打款锁内（#3531）：
 *  够不到核对的用例（跨站 403、general 403、缺 intent 400、nothingToPay
 *  ——判空在核对之前）用形状合法的占位指纹；会走核对的用例传
 *  previewPayout() 的真指纹，传错会 409 payoutChanged。 */
function payoutIntentBody(
  fingerprint = "0".repeat(64),
): URLSearchParams {
  return new URLSearchParams({ intent: "runPayout", expectedFingerprint: fingerprint });
}

/** 当前账本下 previewPayout 的真指纹：成功类用例在 action 之前取一次，
 *  预览与提交之间没有别的写入，锁内重算必然一致。 */
async function previewFingerprintOf(
  getServerMarketplace: () => {
    previewPayout(): Promise<{ fingerprint: string }>;
  },
): Promise<string> {
  return (await getServerMarketplace().previewPayout()).fingerprint;
}

/** 拒绝路径的写库回归网：跑完一次调用，payouts 与 ledger 都没写
 *  （防回归成先写库后判权限 / 先转账后拒绝）。 */
async function withoutWrite(fn: () => Promise<unknown>) {
  const payouts = await state.repo!.listPayouts();
  const ledger = await state.repo!.listLedgerEntries();
  const lines = await state.repo!.listPayoutLines();
  await fn();
  expect(await state.repo!.listPayouts()).toEqual(payouts);
  expect(await state.repo!.listLedgerEntries()).toEqual(ledger);
  expect(await state.repo!.listPayoutLines()).toEqual(lines);
}

const PAGE_URL = "http://x/operator/payouts";
const DATA_URL = "http://x/operator/payouts.data";

beforeEach(resetPayoutRouteState);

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

  // 权限列脏值与空值（造法见 dirtyOperatorPermission，与 action 的用例
  // 同一张表）：预览、批次历史都在 loader 里下发，页面与 .data 都要挡。
  it.each(
    DIRTY_PERMISSIONS.flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )("权限列为 %s 的 Operator 请求 %s：同样 403", async (_label, url, permission) => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator("operator-dirty", "+64219941098");
    dirtyOperatorPermission(state.repo!, permission);

    const caught = await catchThrown(() =>
      operatorPayouts.loader(payoutsLoaderArgs({ Cookie: cookie }, url)),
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
    // 没有应付：缺银行账户列表也是空的（键总是下发，组件不用判空）。
    expect(data.missingBankAccount).toEqual([]);
  });

  it("每次渲染发一个新的 bonusNonce，形状是 UUID（#1282）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const first = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    const second = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(first.bonusNonce).toMatch(uuidShape);
    expect(second.bonusNonce).toMatch(uuidShape);
    // 两次 loader 各发各的键：nonce 不复用，成功后表单换新键。
    expect(second.bonusNonce).not.toBe(first.bonusNonce);
  });

  it("名单页链接带合法 workerId 与原因时下发 bonusPrefill（#2872）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs(
        { Cookie: cookie },
        "http://x/operator/payouts?workerId=worker-1&reason=2026-12+monthly+performance+bonus#grant-bonus",
      ),
    );

    // 空格编码成 +，searchParams.get 还原成原样。
    expect(data.bonusPrefill).toEqual({
      workerId: "worker-1",
      reason: "2026-12 monthly performance bonus",
    });
  });

  it("预填参数不合法时下发空串：不合法 workerId、重复键、超长或带控制字符的原因（#2872）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    // workerId 形状不合法 → 空串；reason 合法 → 保留（两项分别判断）。
    const badWorker = await operatorPayouts.loader(
      payoutsLoaderArgs(
        { Cookie: cookie },
        "http://x/operator/payouts?workerId=%0Abad&reason=x",
      ),
    );
    expect(badWorker.bonusPrefill).toEqual({ workerId: "", reason: "x" });
    // 重复键 → 该项空串。
    const duplicated = await operatorPayouts.loader(
      payoutsLoaderArgs(
        { Cookie: cookie },
        "http://x/operator/payouts?workerId=a&workerId=b",
      ),
    );
    expect(duplicated.bonusPrefill).toEqual({ workerId: "", reason: "" });
    // 原因超 500 字或带 LF → 空串，合法 workerId 保留。
    const long = "x".repeat(501);
    const badReason = await operatorPayouts.loader(
      payoutsLoaderArgs(
        { Cookie: cookie },
        `http://x/operator/payouts?workerId=worker-1&reason=${long}`,
      ),
    );
    expect(badReason.bonusPrefill).toEqual({ workerId: "worker-1", reason: "" });
    const lfReason = await operatorPayouts.loader(
      payoutsLoaderArgs(
        { Cookie: cookie },
        "http://x/operator/payouts?workerId=worker-1&reason=a%0Ab",
      ),
    );
    expect(lfReason.bonusPrefill).toEqual({ workerId: "worker-1", reason: "" });
    // 不带参数：两项都是空串（表单保持空白）。
    const none = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    expect(none.bonusPrefill).toEqual({ workerId: "", reason: "" });
  });
});
describe("/operator/payouts loader：统计卡与历史表格", () => {
  it("推进一单到验收：待打款总额与 Worker 数等于 PAYABLE 正余额合计与个数；无 Payout 时上次打款为占位、rows 为空", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    // 两人都有银行账户才进预览（#1308，ADR 0015）；缺银行账户的见下面的用例。
    await bankedWorker("w1", "+64210000012");
    await bankedWorker("w2", "+64210000013");
    await acceptedJob(getServerMarketplace());
    // 第二个 Worker 的一单：个数计 2、金额合计
    await acceptedJob(getServerMarketplace(), "w2", 5_500);

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    expect(data.total).toBe(15_500);
    expect(data.workerCount).toBe(2);
    // 没有 Recovery：实付 = 应付
    expect(data.recoveredTotal).toBe(0);
    expect(data.payoutTotal).toBe(15_500);
    expect(data.lastPayoutAt).toBe("—");
    expect(data.rows).toEqual([]);
  });

  it("有 Recovery：弹窗的实付总额与 Worker 数 = 随后 action 写出的批次行合计与行数（#375 人工决定 2）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await acceptedJob(getServerMarketplace());
    await acceptedJob(getServerMarketplace(), "w2", 5_500);
    // runPayout 只给有银行账户的 Worker 建批（#1308，ADR 0015）。
    await bankedWorker("w1", "+64210000012");
    await bankedWorker("w2", "+64210000013");
    // w1 欠 8_000 Recovery：扣 min(8_000, floor(10_000 / 2)) = 5_000
    await state.repo!.appendLedgerEntry({
      at: NOW,
      from: "RECOVERY:w1",
      to: "GUARANTEE",
      amount: 8_000,
      memo: "Recovery (test fixture)",
    });

    const before = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    // 统计卡仍是应付总额；弹窗另列扣回与实付
    expect(before.total).toBe(15_500);
    expect(before.recoveredTotal).toBe(5_000);
    expect(before.payoutTotal).toBe(10_500);
    expect(before.workerCount).toBe(2);

    await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(before.previewFingerprint) },
      ),
    );

    const payouts = await state.repo!.listPayouts();
    expect(payouts).toHaveLength(1);
    // 新批次的明细在批次行里（jsonb lines 为空，#1308）：两人各一行。
    const lines = await state.repo!.listPayoutLines();
    expect(lines).toHaveLength(before.workerCount);
    expect(lines.map((line) => [line.workerId, line.amount, line.recovered])).toEqual([
      ["w1", 5_000, 5_000],
      ["w2", 5_500, 0],
    ]);
    expect(
      lines.reduce((sum, line) => sum + line.amount, 0),
    ).toBe(before.payoutTotal);
    const after = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    // 历史行按批次行显示（#1309）：Worker 数就是弹窗里的那个数，每行带
    // 状态（刚建批是「待转账」，等财务登记，#1311）。三项合计（#1443 方案
    // B）：还没登记时全部算「待转账」，「实付合计」（已转账）是 0。
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]!.at).toBe(formatDateTime(NOW, "en"));
    expect(after.rows[0]!.workerCount).toBe(2);
    expect(after.rows[0]!.totals).toEqual({
      paid: 0,
      pending: before.payoutTotal,
      failed: 0,
    });
    expect(after.rows[0]!.lines).toEqual([
      // 非种子账号、没设姓名：显示 id 本身，不显示「Unknown user」（#1396）。
      { workerId: "w1", workerName: "w1", amount: 5_000, recovered: 5_000, status: "pending" },
      { workerId: "w2", workerName: "w2", amount: 5_500, recovered: null, status: "pending" },
    ]);
    // 打款后没有待打款：预览归零，缺银行账户列表也空。
    expect(after.workerCount).toBe(0);
    expect(after.missingBankAccount).toEqual([]);
  });

  it("确认弹窗的明细 previewLines：每人笔数只计收入分录（无冲回时与建批行 payableEntryIds 数一致），金额合计等于实付总额（#3329，POUT-006）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await acceptedJob(getServerMarketplace());
    await acceptedJob(getServerMarketplace(), "w2", 5_500);
    await bankedWorker("w1", "+64210000012");
    await bankedWorker("w2", "+64210000013");
    // w1 另有一笔 Bonus 入账：笔数按「本批将覆盖的 PAYABLE 入账条目」算，
    // 不是 Job 数——w1 有 2 个 Job 才 1 笔的是反例。
    await state.repo!.appendLedgerEntry({
      at: NOW,
      from: "BONUS",
      to: "PAYABLE:w1",
      amount: 2_550,
      memo: "Bonus (test fixture)",
    });

    const before = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    // 每人一行：显示名（非种子又没有姓名回落 id 本身）、笔数、实付金额
    expect(before.previewLines).toEqual([
      { workerId: "w1", workerName: "w1", entryCount: 2, amount: 12_550 },
      { workerId: "w2", workerName: "w2", entryCount: 1, amount: 5_500 },
    ]);
    // 明细表底部的合计：金额合计 = 实付总额（与确认按钮同源），笔数合计 = 各行之和
    expect(
      before.previewLines.reduce((sum, line) => sum + line.amount, 0),
    ).toBe(before.payoutTotal);
    expect(
      before.previewLines.reduce((sum, line) => sum + line.entryCount, 0),
    ).toBe(3);

    await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(before.previewFingerprint) },
      ),
    );

    // 无冲回场景里笔数仍与建批行 payableEntryIds 的长度一致（POUT-006 后
    // 只有冲回场景分口径，见下一条用例）。
    const lines = await state.repo!.listPayoutLines();
    expect(
      lines.map((line) => [line.workerId, line.amount, line.payableEntryIds.length]),
    ).toEqual([
      ["w1", 12_550, 2],
      ["w2", 5_500, 1],
    ]);
  });

  it("上一批转账失败后重新预览：笔数只计收入分录为 1，金额不变，建批行 payableEntryIds 仍含原收入和冲回分录（POUT-006）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator("operator-1", "+64210000004", "finance");
    await acceptedJob(getServerMarketplace(), "w1", 12_000);
    await bankedWorker("w1", "+64210000012");

    // 首批把 120 打出去，再登记转账失败：钱退回 PAYABLE，多一条冲回
    // 分录（from PAYOUT_PENDING:w1，memo "Payout failed"）。
    const first = await getServerMarketplace().runPayout("operator-1");
    const firstLine = (await state.repo!.listPayoutLines()).find(
      (line) => line.payoutId === first.id,
    )!;
    expect(firstLine).toMatchObject({
      workerId: "w1",
      amount: 12_000,
      status: "pending",
    });
    await getServerMarketplace().recordPayoutLineResult("operator-1", first.id, {
      lineId: firstLine.id,
      outcome: "failed",
      reason: "Account closed",
    });

    // 失败后重新预览：未覆盖的 PAYABLE 条目是原收入 + 冲回共 2 条，但
    // 笔数只计收入分录 → 1；金额不受冲回影响，仍是 120。
    const after = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    expect(after.previewLines).toEqual([
      { workerId: "w1", workerName: "w1", entryCount: 1, amount: 12_000 },
    ]);

    // 建批口径不变（POUT-006 只改笔数）：再建一批，payableEntryIds 仍按
    // uncoveredPayableEntryIds，含原收入与冲回分录（种子里没有失败批次，
    // 这里用真 runPayout + 逐行登记造出来）。
    await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(await previewFingerprintOf(getServerMarketplace)) },
      ),
    );
    const secondLine = (await state.repo!.listPayoutLines()).find(
      (line) => line.payoutId !== first.id,
    )!;
    expect(secondLine).toMatchObject({ workerId: "w1", amount: 12_000 });
    const reversed = (await state.repo!.listLedgerEntries()).find(
      (entry) => entry.memo === "Payout failed",
    )!;
    expect(secondLine.payableEntryIds).toEqual(
      expect.arrayContaining([firstLine.payableEntryIds[0]!, reversed.id]),
    );
    expect(secondLine.payableEntryIds).toHaveLength(2);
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

  it("打款后：PAYABLE 清零、历史按时间倒序、执行人按预置名；直接落库的旧批次每行 Worker 数与总金额来自 lines", async () => {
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
    // 最近的一次：走真的 runPayout（时钟推进到 12-08 17:02）；worker 要
    // 先有银行账户才进批次（#1308）。
    const latest = new Date("2026-12-08T17:02:00.000Z");
    await bankedWorker("w1", "+64210000012");
    state.clock!.set(latest);
    const payout = await getServerMarketplace().runPayout("operator-1");
    // 批次行带建批时刻的户名与完整账号快照（给导出与登记用，#1310、
    // #1313）：完整账号只从 getPayoutBatch 读（#1722，ADR 0015）——先
    // 确认库里确实有，再断言 loader 没有下发。
    expect(await state.repo!.getPayoutBatch(payout.id)).toMatchObject({
      lines: [
        {
          accountName: "Worker w1",
          accountNumber: "12-3456-0000001-000",
        },
      ],
    });

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    // 打款页不下发银行账号、户名和覆盖的账本条目（ADR 0015：完整账号
    // 只在财务的导出与登记页出现）。先断言历史行确实带这一批，否定断言
    // 才不是空过。
    expect(data.rows[0]!.lines).toHaveLength(1);
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("12-3456-0000001-000");
    expect(serialized).not.toContain("Worker w1");
    for (const key of ["accountNumber", "accountName", "payableEntryIds", "reference"]) {
      expect(serialized).not.toContain(`"${key}"`);
    }

    // 统计卡：PAYABLE 已转出，总额 0、Worker 数 0；上次打款取最近一条
    expect(data.total).toBe(0);
    expect(data.workerCount).toBe(0);
    expect(data.lastPayoutAt).toBe(formatDateTime(latest, "en"));

    // 历史两行，倒序：runPayout 的一条在前。新批次的明细在批次行里
    //（jsonb lines 为空，#1308）：历史行按批次行显示 1 个 Worker、
    // 10_000，每行带状态「待转账」（#1309）。
    expect(data.rows).toHaveLength(2);
    // 历史行的批次链接写 P<seq>（#1310）：seq 取 payout.seq，不是行号或 id。
    const seqById = new Map(
      (await state.repo!.listPayouts()).map((payout) => [payout.id, payout.seq]),
    );
    expect(data.rows[0]!.seq).toBe(seqById.get(data.rows[0]!.id));
    expect(data.rows[1]!.seq).toBe(seqById.get(data.rows[1]!.id));
    // 先建的批次序号小。
    expect(data.rows[1]!.seq).toBeLessThan(data.rows[0]!.seq as number);
    expect(data.rows[0]).toEqual({
      id: data.rows[0]!.id,
      seq: seqById.get(data.rows[0]!.id),
      at: formatDateTime(latest, "en"),
      operatorName: "Operator 1",
      workerCount: 1,
      // 刚建批：整笔 10_000 都在「待转账」。
      totals: { paid: 0, pending: 10_000, failed: 0 },
      lines: [
        // 非种子账号、没设姓名：显示 id 本身（#1396）。
        { workerId: "w1", workerName: "w1", amount: 10_000, recovered: null, status: "pending" },
      ],
    });
    expect(
      (await state.repo!.listPayoutLines()).map((line) => [
        line.payoutId,
        line.workerId,
        line.amount,
        line.recovered,
        line.status,
      ]),
    ).toEqual([[data.rows[0]!.id, "w1", 10_000, 0, "pending"]]);
    // 旧批次没有批次行：退回 jsonb lines，行上没有状态键（旧批次没有
    // 转账状态的数据，组件显示「—」）。
    expect(data.rows[1]).toEqual({
      id: data.rows[1]!.id,
      seq: seqById.get(data.rows[1]!.id),
      at: formatDateTime(earlier, "en"),
      operatorName: "Operator 2",
      workerCount: 2,
      // 旧批次没有批次行，也就没有转账状态：三项合计不下发（页面显示
      // 「—」），不把整笔猜成已转账或待转账（#1443 decided 评论）。
      totals: null,
      lines: [
        // 旧批次的 jsonb lines 同一套取法：非种子账号、没设姓名显示 id（#1396）。
        { workerId: "w1", workerName: "w1", amount: 6_000, recovered: null },
        { workerId: "w2", workerName: "w2", amount: 5_150, recovered: null },
      ],
    });
    for (const line of data.rows[1]!.lines) {
      expect(line).not.toHaveProperty("status");
    }
  });

  it("缺银行账户的 Worker 单独列在 missingBankAccount（按 workerId 排序），金额不计入统计卡与弹窗的数字", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    // 只有 worker-1 有银行账户；worker-2、worker-3 有应付但没有账户。
    // worker-3 设了姓名（ADR 0013）：名单显示姓名，不显示预置名或 id。
    await bankedWorker("worker-1", "+64210000012");
    await state.repo!.createUser({ id: "worker-2", phone: "+64210000013", role: "worker" });
    await state.repo!.createUser({ id: "worker-3", phone: "+64210000014", role: "worker" });
    await state.repo!.updateUserDisplayName("worker-3", "Alice");
    await acceptedJob(getServerMarketplace(), "worker-1", 10_000);
    await acceptedJob(getServerMarketplace(), "worker-2", 5_500);
    await acceptedJob(getServerMarketplace(), "worker-3", 7_000);
    // worker-1 欠 2_000 Recovery：扣 2_000，实付 8_000。
    await state.repo!.appendLedgerEntry({
      at: NOW,
      from: "RECOVERY:worker-1",
      to: "GUARANTEE",
      amount: 2_000,
      memo: "Recovery (test fixture)",
    });

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    // 名字按 displayName → 种子预置名 → id 的顺序取（#1396）：worker-2
    // 是种子账号走预置名，worker-3 有姓名走姓名，批次行的户名、账号
    // 快照不在这里下发，手机号一概不下发。
    expect(data.missingBankAccount).toEqual([
      { workerId: "worker-2", workerName: "Worker 2" },
      { workerId: "worker-3", workerName: "Alice" },
    ]);
    expect(JSON.stringify(data.missingBankAccount)).not.toContain("+64210000014");
    // 四个数都只按能入批的行累加：缺银行账户的 5_500 + 7_000 不算在内。
    expect(data.total).toBe(10_000);
    expect(data.recoveredTotal).toBe(2_000);
    expect(data.payoutTotal).toBe(8_000);
    expect(data.workerCount).toBe(1);
  });

  it("查库次数固定：批次行、缺账户名单、执行人的用户一次批量取回，getUsersByIds 只调 1 次，不随批次行数与人数增长（#1396）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await bankedWorker("worker-1", "+64210000012");
    await state.repo!.createUser({ id: "worker-2", phone: "+64210000013", role: "worker" });
    await state.repo!.createUser({ id: "worker-3", phone: "+64210000014", role: "worker" });
    await acceptedJob(getServerMarketplace(), "worker-1", 10_000);
    await acceptedJob(getServerMarketplace(), "worker-2", 5_500);
    await acceptedJob(getServerMarketplace(), "worker-3", 7_000);

    // 造数的调用不计入：每次跑 loader 之前清零，跑完断言调用表。
    const counted = countingProxy(state.repo!);
    state.repo = counted.proxy;
    const countLoader = async () => {
      counted.reset();
      const data = await operatorPayouts.loader(
        payoutsLoaderArgs({ Cookie: cookie }),
      );
      return {
        calls: { ...counted.calls },
        batchLines: data.rows.reduce((sum, row) => sum + row.lines.length, 0),
        missing: data.missingBankAccount.length,
      };
    };

    // 没有批次：缺账户名单 2 人（worker-2、worker-3）。
    const before = await countLoader();
    expect(before.batchLines).toBe(0);
    expect(before.missing).toBe(2);
    expect(before.calls.getUsersByIds).toBe(1);
    // getUser 是门禁取当前用户 + getLang 取语言偏好各一次（固定开销）；
    // 逐个 getUser 的写法会让它随行数与人数涨到 N 次。
    expect(before.calls.getUser).toBe(2);

    // 批次 2 行（worker-1、worker-2）、缺账户名单 1 人（worker-3）：
    // 给 worker-2 补银行账户后建批，两行都进批次。指纹按补账户后的
    // 账本取（#3532：提交带的是当前预览的指纹）。
    await saveWorkerBankAccountFixture(state.repo!, "worker-2");
    await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        {
          body: payoutIntentBody(
            await previewFingerprintOf(getServerMarketplace),
          ),
        },
      ),
    );
    const after = await countLoader();
    expect(after.batchLines).toBe(2);
    expect(after.missing).toBe(1);
    expect(after.calls.getUsersByIds).toBe(1);
    expect(after.calls.getUser).toBe(2);
    // 两次的数据量不同（上面的 batchLines / missing 已断言），调用表却
    // 相同：除了 getUsersByIds，没有引入随数据量增长的其他查询。
    expect(before.calls).toEqual(after.calls);
  });

  it("Run payout 后：缺银行账户的 Worker 仍列在 missingBankAccount、应付留在 PAYABLE；能入批的进历史，行状态「待转账」", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await bankedWorker("worker-1", "+64210000012");
    await state.repo!.createUser({ id: "worker-2", phone: "+64210000013", role: "worker" });
    // worker-1 设了姓名（ADR 0013）：历史行的 Worker 名显示姓名，不显示
    // 种子预置名「Worker 1」（#1396）。
    await state.repo!.updateUserDisplayName("worker-1", "Bob");
    await acceptedJob(getServerMarketplace(), "worker-1", 10_000);
    await acceptedJob(getServerMarketplace(), "worker-2", 5_500);
    const payableBefore = balances(await state.repo!.listLedgerEntries());

    const before = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    expect(before.missingBankAccount).toEqual([
      { workerId: "worker-2", workerName: "Worker 2" },
    ]);
    expect(before.payoutTotal).toBe(10_000);
    expect(before.workerCount).toBe(1);

    const result = (await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(before.previewFingerprint) },
      ),
    )) as { data: unknown };
    expect(result.data).toBeNull();

    const after = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    // worker-1 已入批：预览归零。worker-2 没入批：还在列表里，应付原样
    // 留在 PAYABLE，下一次批次再纳入（ADR 0015）。
    expect(after.missingBankAccount).toEqual([
      { workerId: "worker-2", workerName: "Worker 2" },
    ]);
    expect(after.total).toBe(0);
    expect(after.payoutTotal).toBe(0);
    expect(after.workerCount).toBe(0);
    const payableAfter = balances(await state.repo!.listLedgerEntries());
    expect(payableAfter.get("PAYABLE:worker-2")).toBe(payableBefore.get("PAYABLE:worker-2"));
    expect(payableAfter.get("PAYABLE:worker-2")).toBe(5_500);
    // 历史多一批：1 个 Worker、10_000，行状态「待转账」，整笔在「待转账」
    // 合计里。
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]).toMatchObject({
      operatorName: "Operator 1",
      workerCount: 1,
      totals: { paid: 0, pending: 10_000, failed: 0 },
      lines: [
        // 历史行（抽屉的数据源）显示姓名，不显示预置名（#1396）。
        { workerId: "worker-1", workerName: "Bob", amount: 10_000, status: "pending" },
      ],
    });

    // 执行人设了姓名：执行人一栏显示姓名，不显示种子预置名「Operator 1」
    // （#1396 验收补：单测之前只覆盖预置名）。手机号不进 loaderData。
    await state.repo!.updateUserDisplayName("operator-1", "Mere");
    const renamed = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    expect(renamed.rows.map((row) => row.operatorName)).toEqual(["Mere"]);
    expect(JSON.stringify(renamed)).not.toContain("+6421");
  });

  it("历史行的行状态来自批次行：旧批次（只有 jsonb lines）的行没有 status 键", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await bankedWorker("w1", "+64210000012");
    // 两批：各自一单（第一笔应付已转出，第二单重新有应付）。每批前各取
    // 一次当前账本的指纹（#3532：第二批的账本已被第一批推进）。
    await acceptedJob(getServerMarketplace());
    await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(await previewFingerprintOf(getServerMarketplace)) },
      ),
    );
    await acceptedJob(getServerMarketplace());
    const second = new Date("2026-12-08T09:00:00.000Z");
    state.clock!.set(second);
    await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(await previewFingerprintOf(getServerMarketplace)) },
      ),
    );
    // 更晚的旧批次：直接落库，只有 jsonb lines、没有批次行。
    const legacyAt = new Date("2026-12-08T10:00:00.000Z");
    await state.repo!.savePayout({
      at: legacyAt,
      operatorId: "operator-2",
      lines: [{ workerId: "w1", amount: 1_000, reference: "payout-old" }],
    });
    // 登记转账结果的入口在 #1311：这里把两批的行改成已登记后的状态
    //（第一批已转账、第二批失败），写法同 dirtyOperatorPermission。
    const [firstBatch] = await state.repo!.listPayouts();
    const listPayoutLines = state.repo!.listPayoutLines.bind(state.repo!);
    vi.spyOn(state.repo!, "listPayoutLines").mockImplementation(async () => {
      const lines = await listPayoutLines();
      return lines.map((line) =>
        line.payoutId === firstBatch!.id
          ? { ...line, status: "paid" as const }
          : { ...line, status: "failed" as const },
      );
    });

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    // 按时间倒序：旧批次、第二批（失败）、第一批（已转账）。
    expect(data.rows.map((row) => row.at)).toEqual([
      formatDateTime(legacyAt, "en"),
      formatDateTime(second, "en"),
      formatDateTime(NOW, "en"),
    ]);
    expect(data.rows.map((row) => row.lines.map((line) => line.status))).toEqual([
      [undefined],
      ["failed"],
      ["paid"],
    ]);
    // toEqual 把缺键和值为 undefined 看成一样：旧批次的行单独断言没有键。
    expect(data.rows[0]!.lines[0]).not.toHaveProperty("status");
  });

  // #1443（人决定方案 B）：历史行的三项合计按批次行的转账状态各算各的。
  // 同一批里三种行都有，金额互不相同，哪一项算错都会红；「实付合计」
  //（已转账）不含待转账与转账失败的行。
  it("历史行的三项合计按行状态各算各的：同一批里已转账、待转账、转账失败的金额互不混入（#1443）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    // 三位有银行账户的 Worker 各有一单已验收（金额互不相同）：一次建批
    // 出三行。
    await bankedWorker("w1", "+64210000012");
    await bankedWorker("w2", "+64210000013");
    await bankedWorker("w3", "+64210000014");
    await acceptedJob(getServerMarketplace(), "w1", 10_766);
    await acceptedJob(getServerMarketplace(), "w2", 6_150);
    await acceptedJob(getServerMarketplace(), "w3", 12_000);
    await getServerMarketplace().runPayout("operator-1");
    // 建批后整批都在「待转账」。
    const before = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );
    expect(before.rows).toHaveLength(1);
    expect(before.rows[0]!.workerCount).toBe(3);
    expect(before.rows[0]!.totals).toEqual({
      paid: 0,
      pending: 28_916,
      failed: 0,
    });

    // 财务登记后（w1 已转账、w3 转账失败、w2 还没登记）：登记入口在
    // #1311，这里把行改成登记后的状态，写法同上一个用例。
    const listPayoutLines = state.repo!.listPayoutLines.bind(state.repo!);
    vi.spyOn(state.repo!, "listPayoutLines").mockImplementation(async () => {
      const lines = await listPayoutLines();
      const statusOf: Record<string, "paid" | "pending" | "failed"> = {
        "w1": "paid",
        "w2": "pending",
        "w3": "failed",
      };
      return lines.map((line) => ({ ...line, status: statusOf[line.workerId]! }));
    });

    const after = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]!.workerCount).toBe(3);
    expect(after.rows[0]!.totals).toEqual({
      paid: 10_766,
      pending: 6_150,
      failed: 12_000,
    });
    // 行上带的状态与合计的口径一致（抽屉逐行显示用）。
    expect(
      after.rows[0]!.lines.map((line) => [line.workerId, line.amount, line.status]),
    ).toEqual([
      ["w1", 10_766, "paid"],
      ["w2", 6_150, "pending"],
      ["w3", 12_000, "failed"],
    ]);
  });

  it("历史行带 lines（预置名、amount、recovered），序列化结果不含 reference（#376）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    await state.repo!.savePayout({
      at: new Date("2026-12-08T17:02:00.000Z"),
      operatorId: "operator-1",
      lines: [
        // 预置 worker 名字；带扣回（#333 起 PayoutLine 存 recovered）。
        { workerId: "worker-1", amount: 10_766, recovered: 1_234, reference: "ref-a" },
        // 老批次没有 recovered 字段：下发 null，组件显示「—」。
        { workerId: "worker-2", amount: 6_000, reference: "ref-b" },
      ],
    });

    const data = await operatorPayouts.loader(
      payoutsLoaderArgs({ Cookie: cookie }),
    );

    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.lines).toEqual([
      { workerId: "worker-1", workerName: "Worker 1", amount: 10_766, recovered: 1_234 },
      { workerId: "worker-2", workerName: "Worker 2", amount: 6_000, recovered: null },
    ]);
    // reference 是网关流水号，不下发到页面（票面 Watch out）。
    expect(JSON.stringify(data)).not.toContain("reference");
    expect(JSON.stringify(data)).not.toContain("ref-a");
  });
});

describe("/operator/payouts action：执行打款的门禁（#375）", () => {
  // 拒绝路径都先落一笔待打款余额（w1 / NZ$100.00）：任何「先写库后拒绝」
  // 的回归都会被 withoutWrite 抓住。
  it("未登录：302 到 /login?redirectTo=%2Foperator%2Fpayouts，不写库", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());

    await withoutWrite(async () => {
      const caught = await catchThrown(() => operatorPayouts.action(actionArgs()));
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(
        "/login?redirectTo=%2Foperator%2Fpayouts",
      );
    });
  });

  it("Worker 登录：403，不写库", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const { commitLogin } = await import("../auth/session.server");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(actionArgs({ Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  it("Requester 登录：403，不写库", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const { commitLogin } = await import("../auth/session.server");
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(actionArgs({ Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  it("general Operator：403，不写库（Payout 只归财务，ADR 0006）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(actionArgs({ Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  // 权限在 intent 分流之前（PERM-047）：带显式 intent=runPayout 也一样
  // 挡在门外；给 w1 落可入批的应付，回归成「先放行后拒绝」会真的建批。
  it.each([PAGE_URL, DATA_URL])(
    "general Operator 带 intent=runPayout 请求 %s：仍 403，不写库",
    async (url) => {
      const { operatorPayouts, getServerMarketplace } = await loadRoutes();
      await acceptedJob(getServerMarketplace());
      await bankedWorker("w1", "+64210000012");
      const cookie = await createOperator(
        "operator-2",
        "+64210000005",
        "general",
      );

      await withoutWrite(async () => {
        const caught = await catchThrown(() =>
          operatorPayouts.action(
            actionArgs(
              { Cookie: cookie },
              { url, body: payoutIntentBody() },
            ),
          ),
        );
        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
      });
    },
  );

  it("未设权限的 Operator：同样 403，不写库（按最小权限处理）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());
    const cookie = await createOperator("operator-none", "+64219941099");

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(actionArgs({ Cookie: cookie })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  // 权限列脏值与空值（造法见 dirtyOperatorPermission）：页面与 .data 各跑一遍。
  it.each(
    DIRTY_PERMISSIONS.flatMap(([label, permission]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, url, permission] as const),
    ),
  )("权限列为 %s 的 Operator 请求 %s：403，不写库", async (_label, url, permission) => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());
    const cookie = await createOperator("operator-dirty", "+64219941098");
    dirtyOperatorPermission(state.repo!, permission);

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(actionArgs({ Cookie: cookie }, { url })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  // 单页路由的 .data 请求与页面请求走同一个 action，门禁不能只挡页面：
  // 每种拒绝身份都用 .data URL 再跑一遍（脏值见上面的 it.each）。
  it("未登录用 .data 请求：302 到登录页，不写库", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(actionArgs({}, { url: DATA_URL })),
      );
      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
    });
  });

  it.each([
    ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
    [
      "Requester",
      () => createUserAndLogin("requester-1", "+64210000001", "requester"),
    ],
    [
      "general Operator",
      () => createOperator("operator-2", "+64210000005", "general"),
    ],
    ["未设权限的 Operator", () => createOperator("operator-none", "+64219941099")],
  ])("%s 用 .data 请求：403，不写库", async (_label, login) => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(actionArgs({ Cookie: cookie }, { url: DATA_URL })),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });

  it("跨站 POST（外站 Origin）：抛出 403，不写库", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    await withoutWrite(async () => {
      // 403 是 throw 给 ErrorBoundary 的（组件渲染 403 页），不是 return。
      const caught = await catchThrown(() =>
        operatorPayouts.action(
          actionArgs({ Cookie: cookie, Origin: "https://evil.example" }),
        ),
      );
      expect((caught as Response).status).toBe(403);
      // 跨站在权限与 intent 之前（PERM-047）：带显式 intent=runPayout 的
      // 表单同样 403。
      const withIntent = await catchThrown(() =>
        operatorPayouts.action(
          actionArgs(
            { Cookie: cookie, Origin: "https://evil.example" },
            { body: payoutIntentBody() },
          ),
        ),
      );
      expect((withIntent as Response).status).toBe(403);
    });
  });

  it("只带外站 Referer（无 Origin）的 POST：同样抛出 403，不写库（#226）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(
          actionArgs(
            { Cookie: cookie, Referer: "https://evil.example/x" },
            { noOrigin: true },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  it("Run payout 不调网关（建批不调网关，ADR 0015）：照样成功，批次行全部是「待转账」（#1309）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    await acceptedJob(getServerMarketplace());
    await bankedWorker("w1", "+64210000012");
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const result = (await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(await previewFingerprintOf(getServerMarketplace)) },
      ),
    )) as { data: unknown; init?: ResponseInit };
    expect(result.init?.status ?? 200).toBe(200);
    expect(result.data).toBeNull();

    const payouts = await state.repo!.listPayouts();
    expect(payouts).toHaveLength(1);
    // 每行都是「待转账」：等财务登记转账结果（#1311），不调网关。
    expect(
      (await state.repo!.listPayoutLines()).map((line) => [
        line.payoutId,
        line.workerId,
        line.amount,
        line.status,
      ]),
    ).toEqual([[payouts[0]!.id, "w1", 10_000, "pending"]]);
    expect(state.gateway!.payouts).toEqual([]);
  });

  it("没有待打款余额：409 nothingToPay，不写库（core 在打款锁内判空，不写批次）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: payoutIntentBody() }),
      )) as { data: { error: string }; init: ResponseInit };
      expect(result.init.status).toBe(409);
      expect(result.data.error).toBe("nothingToPay");
    });
    // 409 挡的是空批次：payouts 仍然一行都没有。
    expect(await state.repo!.listPayouts()).toEqual([]);
  });

  it("有应付但 Worker 都没有银行账户：409 nothingToPay，不写库、应付留在 PAYABLE（#1308）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await acceptedJob(getServerMarketplace());

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: payoutIntentBody() }),
      )) as { data: { error: string }; init: ResponseInit };
      expect(result.init.status).toBe(409);
      expect(result.data.error).toBe("nothingToPay");
    });
    // 批次行也一条都没有；应付原样留在 PAYABLE。
    expect(await state.repo!.listPayoutLines()).toEqual([]);
    expect(
      pendingPayables(await state.repo!.listLedgerEntries()).total,
    ).toBe(10_000);
  });

  it("账本写入失败整批回滚：502 payoutFailed，不吞错，批次、批次行、账本都不变", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await acceptedJob(getServerMarketplace());
    await bankedWorker("w1", "+64210000012");
    const ledgerBefore = await state.repo!.listLedgerEntries();
    // 指纹按当前账本取（#3532）：核对在锁内重算之后、账本写入之前，
    // 传真指纹才会走到注入失败的写入。
    const fingerprint = await previewFingerprintOf(getServerMarketplace);
    // 批次行和账本条目在同一个写入里落库（#1307 验收）：让下一条账本
    // 写入抛错，验证不留「钱已到 PAYOUT_PENDING、批次却没有」的半截。
    state.repo!.failNextLedgerAppend();
    const errors: Array<Array<unknown>> = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args);
    });

    try {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: payoutIntentBody(fingerprint) }),
      )) as { data: { error: string }; init: ResponseInit };
      expect(result.init.status).toBe(502);
      expect(result.data.error).toBe("payoutFailed");
      // 不吞错：失败细节进了日志（供排查），页面只拿到错误码。
      expect(errors).toHaveLength(1);
      expect(errors[0]).toHaveLength(1);
      // 固定文案 = 路由前缀 + 错误的 name 与 message（后面跟堆栈）。
      expect(String(errors[0]![0])).toMatch(
        /^\[operator\.payouts\] runPayout failed: Error: ledger append failed\n/,
      );
      // 整批回滚：没有批次、没有批次行、账本一条没多（PAYABLE 还在）。
      expect(await state.repo!.listPayouts()).toEqual([]);
      expect(await state.repo!.listPayoutLines()).toEqual([]);
      expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
      expect(
        pendingPayables(await state.repo!.listLedgerEntries()).total,
      ).toBe(10_000);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("并发两次 POST：一次 200、一次 409 nothingToPay，payouts 只多 1 行（#375 阻断项）", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await acceptedJob(getServerMarketplace());
    await bankedWorker("w1", "+64210000012");
    const ledgerBefore = (await state.repo!.listLedgerEntries()).length;
    // 两个请求带同一份真指纹（#3532）：赢家的锁内重算一致放行；后到者
    // 在锁内先判空（核对之前）拿到 nothingToPay，不走指纹核对。
    const fingerprint = await previewFingerprintOf(getServerMarketplace);

    const results = (await Promise.all([
      operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: payoutIntentBody(fingerprint) }),
      ),
      operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: payoutIntentBody(fingerprint) }),
      ),
    ])) as Array<{ data: { error?: string } | null; init?: ResponseInit }>;

    const statuses = results.map((r) => r.init?.status ?? 200).sort();
    expect(statuses).toEqual([200, 409]);
    expect(
      results.find((r) => r.init?.status === 409)!.data!.error,
    ).toBe("nothingToPay");
    const payouts = await state.repo!.listPayouts();
    expect(payouts).toHaveLength(1);
    // 新批次不调网关：jsonb lines 为空，明细在批次行（待转账）。
    expect(payouts[0]!.lines).toEqual([]);
    const lines = await state.repo!.listPayoutLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      payoutId: payouts[0]!.id,
      workerId: "w1",
      amount: 10_000,
      recovered: 0,
      status: "pending",
    });
    expect(state.gateway!.payouts).toEqual([]);
    // 只多一条 Payout 账（无 Recovery）
    expect(await state.repo!.listLedgerEntries()).toHaveLength(
      ledgerBefore + 1,
    );
  });

  it("finance Operator：执行打款成功，payouts 多一行、PAYABLE 清零", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await acceptedJob(getServerMarketplace());
    await bankedWorker("w1", "+64210000012");

    const result = (await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(await previewFingerprintOf(getServerMarketplace)) },
      ),
    )) as { data: unknown };
    // 成功不带错误码（组件只在 fetcher.data?.error 时提示）。
    expect(result.data).toBeNull();

    const payouts = await state.repo!.listPayouts();
    expect(payouts).toHaveLength(1);
    expect(payouts[0]!.operatorId).toBe("operator-1");
    // 新批次不调网关（#1308，ADR 0015）：jsonb lines 为空，明细在批次行
    //——每人一行「待转账」，带户名 / 账号快照和覆盖的 PAYABLE 条目。
    expect(payouts[0]!.lines).toEqual([]);
    expect(state.gateway!.payouts).toEqual([]);
    const [payableEntry] = (await state.repo!.listLedgerEntries()).filter(
      (entry) => entry.to === "PAYABLE:w1",
    );
    // 批次行只有掩码（#1722）：掩码等于建批账号打点，键里没有完整账号。
    expect(await state.repo!.listPayoutLines()).toEqual([
      {
        id: expect.any(String),
        payoutId: payouts[0]!.id,
        lineNo: 1,
        workerId: "w1",
        amount: 10_000,
        recovered: 0,
        status: "pending",
        accountName: "Worker w1",
        accountNumberMasked: "12-••••-•••••01-00",
        payableEntryIds: [payableEntry!.id],
      },
    ]);
    // 打款后 PAYABLE 清零：待打款总额回到 0。
    expect(
      pendingPayables(await state.repo!.listLedgerEntries()).total,
    ).toBe(0);
  });
});

/** finance Operator + 一笔可入批的应付（w1 有银行账户）：任何「缺
 *  intent 兜底走 runPayout」的回归会真的生成批次，status 与 withoutWrite
 *  都能抓住。指纹类用例（#3532）也用它取当前账本的真指纹。 */
async function setupPayable() {
  const { operatorPayouts, getServerMarketplace } = await loadRoutes();
  await acceptedJob(getServerMarketplace());
  await bankedWorker("w1", "+64210000012");
  const cookie = await createOperator("operator-1", "+64210000004", "finance");
  return { operatorPayouts, cookie, getServerMarketplace };
}

describe("/operator/payouts action：执行打款需显式 intent=runPayout（PERM-047）", () => {
  /** 带 fields 的打款表单体：undefined 表示去掉该键（无 intent 的用例）。 */
  function payoutBody(fields: Record<string, string | undefined> = {}): URLSearchParams {
    const body = payoutIntentBody();
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) {
        body.delete(key);
      } else {
        body.set(key, value);
      }
    }
    return body;
  }

  // setupPayable 在模块层（指纹类用例的 describe 共用）：先落一笔可入批
  // 的应付（w1 有银行账户）。
  it.each([
    ["无请求体（确认弹窗曾经的形状）", {}, {}],
    ["空表单（无 intent）", {}, { body: new URLSearchParams() }],
    ["有字段但无 intent 的表单", {}, { body: payoutBody({ intent: undefined }) }],
    [
      "application/json 请求体带 intent=runPayout",
      { "Content-Type": "application/json" },
      { body: JSON.stringify({ intent: "runPayout" }) },
    ],
    ["text/plain 请求体带 intent=runPayout", {}, { body: "intent=runPayout" }],
    ["未知 intent", {}, { body: payoutBody({ intent: "bogus" }) }],
    [
      "intent=runPayout 重复两次",
      {},
      {
        body: (() => {
          const body = payoutBody();
          body.append("intent", "runPayout");
          return body;
        })(),
      },
    ],
    [
      "intent 是 File（非字符串）",
      {},
      {
        body: (() => {
          const form = new FormData();
          form.set("intent", new File(["x"], "x.txt"));
          return form;
        })(),
      },
    ],
  ])("finance 会话 %s：400，不写库", async (_label, extraHeaders, options) => {
    const { operatorPayouts, cookie } = await setupPayable();

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie, ...extraHeaders }, options),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toBeNull();
    });
    // 400 挡住的是整个动作：PAYABLE 原样留下，可入批的应付还在。
    expect(
      pendingPayables(await state.repo!.listLedgerEntries()).total,
    ).toBe(10_000);
  });

  // intent 的值是不可信输入：严格相等之外的恶意串（控制字符、近形字符、
  // 反斜杠、空串、超长串，类别照共用用例集）不落任何分支，一律 400。
  it.each([
    controlChars[0],
    controlChars[3],
    slashBackslash[2],
    nonAsciiLookalikes[4],
    emptyAndLong[0],
    emptyAndLong[2],
  ])("intent 为恶意串 $label：400，不写库", async ({ value }) => {
    const { operatorPayouts, cookie } = await setupPayable();

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs(
          { Cookie: cookie },
          { body: payoutBody({ intent: value }) },
        ),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toBeNull();
    });
  });

  it("finance 会话带显式 intent=runPayout：照常生成待转账批次（确认弹窗的新形状）", async () => {
    const { operatorPayouts, cookie, getServerMarketplace } = await setupPayable();

    const result = (await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(await previewFingerprintOf(getServerMarketplace)) },
      ),
    )) as { data: unknown; init?: ResponseInit };
    expect(result.init?.status ?? 200).toBe(200);
    expect(result.data).toBeNull();
    expect(await state.repo!.listPayouts()).toHaveLength(1);
    expect((await state.repo!.listPayoutLines()).map((line) => line.status)).toEqual([
      "pending",
    ]);
  });
});

describe("/operator/payouts action：expectedFingerprint 严格校验（#3532）", () => {
  /** intent 合法、只换指纹字段的表单体：400 必须来自指纹校验本身，
   *  不是 intent 或请求形状的别的分支。 */
  function bodyWithFingerprint(fingerprint: string): URLSearchParams {
    return new URLSearchParams({ intent: "runPayout", expectedFingerprint: fingerprint });
  }

  /** 指纹字段的坏形状：缺失 / 重复键 / File 代替 nonStrings（非字符串
   *  塞不进表单），加共用用例集各类别一条和大写 hex、63 / 65 位。 */
  const badFingerprintBodies: Array<[string, BodyInit]> = [
    ["缺失", new URLSearchParams({ intent: "runPayout" })],
    [
      "重复出现两次",
      (() => {
        const body = bodyWithFingerprint("0".repeat(64));
        body.append("expectedFingerprint", "0".repeat(64));
        return body;
      })(),
    ],
    [
      "File（非字符串）",
      (() => {
        const form = new FormData();
        form.set("intent", "runPayout");
        form.set("expectedFingerprint", new File(["x"], "x.txt"));
        return form;
      })(),
    ],
    [`控制字符 ${controlChars[0].label}`, bodyWithFingerprint(controlChars[0].value)],
    [`控制字符 ${controlChars[3].label}`, bodyWithFingerprint(controlChars[3].value)],
    [
      `反斜杠 ${slashBackslash[0].label}`,
      bodyWithFingerprint(slashBackslash[0].value),
    ],
    [`双斜杠 ${slashBackslash[2].label}`, bodyWithFingerprint(slashBackslash[2].value)],
    [
      `近形字符 ${nonAsciiLookalikes[4].label}`,
      bodyWithFingerprint(nonAsciiLookalikes[4].value),
    ],
    [`空串 ${emptyAndLong[0].label}`, bodyWithFingerprint(emptyAndLong[0].value)],
    [
      `只有空白 ${emptyAndLong[1].label}`,
      bodyWithFingerprint(emptyAndLong[1].value),
    ],
    [`超长串 ${emptyAndLong[2].label}`, bodyWithFingerprint(emptyAndLong[2].value)],
    ["大写 hex（64 位 A）", bodyWithFingerprint("A".repeat(64))],
    ["63 位 hex", bodyWithFingerprint("0".repeat(63))],
    ["65 位 hex", bodyWithFingerprint("0".repeat(65))],
  ];

  it.each(badFingerprintBodies)(
    "指纹%s：400，不写库",
    async (_label, body) => {
      const { operatorPayouts, cookie } = await setupPayable();

      await withoutWrite(async () => {
        const result = (await operatorPayouts.action(
          actionArgs({ Cookie: cookie }, { body }),
        )) as { data: unknown; init: ResponseInit };
        expect(result.init.status).toBe(400);
        expect(result.data).toBeNull();
      });
      // 400 发生在任何写库之前：可入批的应付原样留下。
      expect(
        pendingPayables(await state.repo!.listLedgerEntries()).total,
      ).toBe(10_000);
    },
  );

  it("指纹合法但预览后账本变了：409 payoutChanged，批次、批次行、账本、审计都不写", async () => {
    const { operatorPayouts, cookie, getServerMarketplace } =
      await setupPayable();
    // 取指纹之后又入账一笔应付（收款 worker 有银行账户，会改变入批
    // 计划）：锁内重算的指纹与提交的不一致，core 抛
    // PayoutPreviewChangedError、不写任何东西（#3531）。
    const staleFingerprint = await previewFingerprintOf(getServerMarketplace);
    await state.repo!.appendLedgerEntry({
      at: NOW,
      from: "BONUS",
      to: "PAYABLE:w1",
      amount: 1_234,
      memo: "Late arrival (test fixture)",
    });
    const payoutsBefore = await state.repo!.listPayouts();
    const ledgerBefore = await state.repo!.listLedgerEntries();
    const linesBefore = await state.repo!.listPayoutLines();
    const auditBefore = await state.auditLog!.list({}, { page: 1, pageSize: 50 });

    const result = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body: payoutIntentBody(staleFingerprint) }),
    )) as { data: { error: string }; init: ResponseInit };
    expect(result.init.status).toBe(409);
    expect(result.data.error).toBe("payoutChanged");
    // 拒绝是零副作用：批次、批次行、账本、审计一个都不多。
    expect(await state.repo!.listPayouts()).toEqual(payoutsBefore);
    expect(await state.repo!.listLedgerEntries()).toEqual(ledgerBefore);
    expect(await state.repo!.listPayoutLines()).toEqual(linesBefore);
    expect(await state.auditLog!.list({}, { page: 1, pageSize: 50 })).toEqual(auditBefore);
    // 应付原样留在 PAYABLE（两笔都在）。
    expect(
      pendingPayables(await state.repo!.listLedgerEntries()).total,
    ).toBe(11_234);
  });

  it("指纹与锁内重算一致：照常生成批次，审计照旧写（行为与带指纹前相同）", async () => {
    const { operatorPayouts, cookie, getServerMarketplace } =
      await setupPayable();

    const result = (await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(await previewFingerprintOf(getServerMarketplace)) },
      ),
    )) as { data: unknown; init?: ResponseInit };
    expect(result.init?.status ?? 200).toBe(200);
    expect(result.data).toBeNull();
    expect(await state.repo!.listPayouts()).toHaveLength(1);
    expect(
      (await state.repo!.listPayoutLines()).map((line) => line.status),
    ).toEqual(["pending"]);
    expect(
      (await state.auditLog!.list({}, { page: 1, pageSize: 50 })).total,
    ).toBe(1);
  });
});

describe("/operator/payouts action：发放 Additional Bonus（#1223）", () => {
  /** 发放目标 worker-1（seed 的固定 id；这里逐用例自建，不依赖 seed）。 */
  async function createWorker(): Promise<void> {
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
  }

  async function loginFinance(): Promise<string> {
    return createOperator("operator-1", "+64210000004", "finance");
  }

  it("finance Operator 发放成功：账本多一条 BONUS → PAYABLE:worker-1（2500 分），payouts 不动", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();
    const ledgerBefore = (await state.repo!.listLedgerEntries()).length;

    const result = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body: bonusBody() }),
    )) as { data: unknown; init?: ResponseInit };

    expect(result.init?.status ?? 200).toBe(200);
    expect(result.data).toEqual({ intent: "grantBonus", granted: true });
    const ledger = await state.repo!.listLedgerEntries();
    expect(ledger).toHaveLength(ledgerBefore + 1);
    expect(ledger.at(-1)).toMatchObject({
      from: "BONUS",
      to: "PAYABLE:worker-1",
      amount: 2_500,
      memo: expect.stringMatching(/^additional-bonus:/),
    });
    // Bonus 只记账不落 Payout 批次：要等下一次 runPayout 才随 PAYABLE 打出。
    expect(await state.repo!.listPayouts()).toEqual([]);
  });

  it("同一个 idempotencyKey 第二次提交：409 + error duplicate，Bonus 记录与账本各只多一条（#1282）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();
    const ledgerBefore = (await state.repo!.listLedgerEntries()).length;
    const body = bonusBody();

    const first = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body }),
    )) as { data: unknown; init?: ResponseInit };
    expect(first.init?.status ?? 200).toBe(200);

    // 同一个键原样重放：路由测试的 vi.resetModules() 会让 fake 抛出的
    // Duplicate 错误与命令层引用的不是同一份类——409 必须从命令层的
    // init.status 这条分支走通（bonusErrorStatus 不加按 name 的兜底）。
    const second = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body }),
    )) as { data: unknown; init: ResponseInit };
    expect(second.init.status).toBe(409);
    expect(second.data).toEqual({ intent: "grantBonus", error: "duplicate" });

    // 不悄悄吞掉第二笔，也不多发：Bonus 与账本各只有第一笔那条
    expect(await state.repo!.listAdditionalBonuses()).toHaveLength(1);
    expect(await state.repo!.listLedgerEntries()).toHaveLength(
      ledgerBefore + 1,
    );
  });

  it("换一个 idempotencyKey 重新提交：再成功一笔（#1282）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();
    const ledgerBefore = (await state.repo!.listLedgerEntries()).length;

    await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body: bonusBody() }),
    );
    const second = (await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        {
          body: bonusBody({
            idempotencyKey: "99999999-9999-9999-9999-999999999999",
          }),
        },
      ),
    )) as { data: unknown; init?: ResponseInit };

    expect(second.init?.status ?? 200).toBe(200);
    expect(await state.repo!.listAdditionalBonuses()).toHaveLength(2);
    expect(await state.repo!.listLedgerEntries()).toHaveLength(
      ledgerBefore + 2,
    );
  });

  it("grantBonus 成功；不带 intent 的 POST 不被当成 grantBonus：400 不写库（PERM-047）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();

    const result = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body: bonusBody() }),
    )) as { data: unknown; init?: ResponseInit };
    expect(result.init?.status ?? 200).toBe(200);
    expect(result.data).toEqual({ intent: "grantBonus", granted: true });
    expect(
      (await state.repo!.listLedgerEntries()).filter(
        (entry) => entry.from === "BONUS",
      ),
    ).toHaveLength(1);

    // 同一环境下不带请求体的 POST（确认弹窗曾经的形状）不被当成
    // grantBonus，也不再兜底走打款分支：400、不写库（PERM-047）。
    await withoutWrite(async () => {
      const noIntent = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }),
      )) as { data: unknown; init: ResponseInit };
      expect(noIntent.init.status).toBe(400);
      expect(noIntent.data).toBeNull();
    });
  });

  it("application/json 请求体带 intent=grantBonus：不读 intent，400 不写库（PERM-047 推翻 decided 选项 A）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();

    // 当成表单读的话会落进发放分支（字段缺失 400 invalidIntent，data 非
    // null）或打款分支（409）：400 + data null 两条断言都能抓住。
    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs(
          { Cookie: cookie, "Content-Type": "application/json" },
          { body: JSON.stringify({ intent: "grantBonus" }) },
        ),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toBeNull();
    });
  });

  it("text/plain 请求体带 intent=grantBonus：不按表单读（formData() 会抛），400 不写库（PERM-047）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs(
          { Cookie: cookie },
          { body: "intent=grantBonus&workerId=worker-1&amount=25.00&reason=Overtime" },
        ),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toBeNull();
    });
  });

  it.each([
    ["金额 0", { amount: "0" }, "amount"],
    ["金额不是十进制数", { amount: "abc" }, "amount"],
    ["金额超单笔上限", { amount: "1000.01" }, "amount"],
    ["金额是科学计数法", { amount: "1e3" }, "amount"],
    ["金额超过两位小数", { amount: "25.005" }, "amount"],
    ["金额为负", { amount: "-5" }, "amount"],
    ["金额带正号", { amount: "+5" }, "amount"],
    ["金额含控制字符", { amount: "25.00\u0000" }, "amount"],
    ["金额缺失", { amount: undefined }, "amount"],
    ["原因空串", { reason: "" }, "reason"],
    ["原因只有空白", { reason: "   " }, "reason"],
    ["原因含 NUL", { reason: "ok\u0000" }, "reason"],
    ["原因缺失", { reason: undefined }, "reason"],
  ])("%s：400 + error %s，不写库", async (_label, fields, code) => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: bonusBody(fields) }),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({ intent: "grantBonus", error: code });
    });
  });

  it.each([
    ["键缺失", { idempotencyKey: undefined }],
    ["键空串", { idempotencyKey: "" }],
    ["键只有空白", { idempotencyKey: "   " }],
    ["键超过 100 字符", { idempotencyKey: "k".repeat(101) }],
    ["键含 TAB", { idempotencyKey: "key\ttab" }],
    ["键含 LF", { idempotencyKey: "key\nlf" }],
    ["键含 CR", { idempotencyKey: "key\rcr" }],
    ["键含 NUL", { idempotencyKey: "key\u0000nul" }],
    ["键含 DEL", { idempotencyKey: "key\u007fdel" }],
    ["键含斜杠", { idempotencyKey: "//evil" }],
    ["键含路径形斜杠", { idempotencyKey: "key/sub" }],
    ["键含反斜杠", { idempotencyKey: "key\\backslash" }],
    ["键含全角字符", { idempotencyKey: "ｋｅｙ-fullwidth" }],
    ["键含非 ASCII 近形字符", { idempotencyKey: "kéy-accent" }],
  ])("%s：400 + error invalidIntent，不写库（#1282）", async (_label, fields) => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: bonusBody(fields) }),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        intent: "grantBonus",
        error: "invalidIntent",
      });
    });
  });

  it("idempotencyKey 是 File（非字符串）：400 + error invalidIntent，不写库（#1282）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();
    const form = new FormData();
    form.set("intent", "grantBonus");
    form.set("idempotencyKey", new File(["x"], "x.txt"));
    form.set("workerId", "worker-1");
    form.set("amount", "25.00");
    form.set("reason", "Weekend overtime");

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: form }),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        intent: "grantBonus",
        error: "invalidIntent",
      });
    });
  });

  it("idempotencyKey 重复字段：400 + error invalidIntent，不写库（#1282）", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();
    const body = bonusBody();
    body.append("idempotencyKey", "01234567-89ab-cdef-0123-456789abcdef");

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body }),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        intent: "grantBonus",
        error: "invalidIntent",
      });
    });
  });

  it.each([
    ["不存在的 id", bonusBody({ workerId: "ghost" })],
    ["指向 Requester 账号", bonusBody({ workerId: "requester-1" })],
  ])("workerId %s：404 + error workerNotFound，不写库", async (_label, body) => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();
    await state.repo!.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body }),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(404);
      expect(result.data).toEqual({
        intent: "grantBonus",
        error: "workerNotFound",
      });
    });
  });

  it("workerId 是 File（非字符串）：400 + error workerNotFound，不写库", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();
    const form = new FormData();
    form.set("intent", "grantBonus");
    // 幂等键给合法值：本用例挡的是 workerId，键的 File 用例在 #1282 单测。
    form.set("idempotencyKey", "01234567-89ab-cdef-0123-456789abcdef");
    form.set("workerId", new File(["x"], "x.txt"));
    form.set("amount", "25.00");
    form.set("reason", "Weekend overtime");

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: form }),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        intent: "grantBonus",
        error: "workerNotFound",
      });
    });
  });

  it.each([
    ["未知 intent", bonusBody({ intent: "grant-bonus" })],
    ["intent 空串", bonusBody({ intent: "" })],
  ])("%s：400 不写库（无提示体）", async (_label, body) => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body }),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toBeNull();
    });
  });

  it("重复 intent：400 不写库", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();
    const body = bonusBody();
    body.append("intent", "grantBonus");

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body }),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toBeNull();
    });
  });

  it("跨站 POST 带 grantBonus 表单：同样 403，不写库", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await loginFinance();
    await createWorker();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(
          actionArgs(
            { Cookie: cookie, Origin: "https://evil.example" },
            { body: bonusBody() },
          ),
        ),
      );
      expect((caught as Response).status).toBe(403);
    });
  });

  const deniedLogins: Array<[string, () => Promise<string>]> = [
    ["Worker", () => createUserAndLogin("worker-1", "+64210000002", "worker")],
    [
      "Requester",
      () => createUserAndLogin("requester-1", "+64210000001", "requester"),
    ],
    [
      "general Operator",
      () => createOperator("operator-2", "+64210000005", "general"),
    ],
    [
      "未设权限的 Operator",
      () => createOperator("operator-none", "+64219941099"),
    ],
  ];

  it.each(
    deniedLogins.flatMap(([label, login]) =>
      [PAGE_URL, DATA_URL].map((url) => [label, login, url] as const),
    ),
  )("%s 用 %s 提交 grantBonus：403，不写库", async (_label, login, url) => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await login();

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(
          actionArgs({ Cookie: cookie }, { url, body: bonusBody() }),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
  });
});

/** 原因长度边界（POUT-022，同打款登记）：超长在路由层拒，回专用字段
 *  错误码 reasonTooLong（不再与「没填原因」共用 reason），不发 Bonus、
 *  不写账本、不写审计；恰好上限的字照常发放。口径与前端计数一致：
 *  trim 后的长度。 */
describe("/operator/payouts action：发放 Additional Bonus 的原因长度边界（POUT-022）", () => {
  /** 发放目标 worker-1 + finance Operator（写法同上面 #1223 的 describe）。 */
  async function seedWorkerAndLoginFinance(): Promise<string> {
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    return createOperator("operator-1", "+64210000004", "finance");
  }

  it(`恰好 ${MAX_ADDITIONAL_BONUS_REASON_LENGTH + 1} 字：400 reasonTooLong，不发 Bonus、不写账本、不写审计（去掉长度分支这条会变红）`, async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await seedWorkerAndLoginFinance();
    const auditBefore = await state.auditLog!.list({}, { page: 1, pageSize: 50 });

    await withoutWrite(async () => {
      const result = (await operatorPayouts.action(
        actionArgs(
          { Cookie: cookie },
          {
            body: bonusBody({
              reason: "a".repeat(MAX_ADDITIONAL_BONUS_REASON_LENGTH + 1),
            }),
          },
        ),
      )) as { data: unknown; init: ResponseInit };
      expect(result.init.status).toBe(400);
      expect(result.data).toEqual({
        intent: "grantBonus",
        error: "reasonTooLong",
      });
    });

    expect(await state.repo!.listAdditionalBonuses()).toEqual([]);
    expect(
      (await state.auditLog!.list({}, { page: 1, pageSize: 50 })).total,
    ).toBe(auditBefore.total);
  });

  it(`恰好 ${MAX_ADDITIONAL_BONUS_REASON_LENGTH} 字：照常发放成功，Bonus 带完整原因`, async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await seedWorkerAndLoginFinance();
    const ledgerBefore = (await state.repo!.listLedgerEntries()).length;
    const reason = "a".repeat(MAX_ADDITIONAL_BONUS_REASON_LENGTH);

    const result = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body: bonusBody({ reason }) }),
    )) as { data: unknown; init?: ResponseInit };

    expect(result.init?.status ?? 200).toBe(200);
    expect(result.data).toEqual({ intent: "grantBonus", granted: true });
    const [bonus] = await state.repo!.listAdditionalBonuses();
    expect(bonus?.reason).toBe(reason);
    expect(await state.repo!.listLedgerEntries()).toHaveLength(
      ledgerBefore + 1,
    );
  });

  it(`原串 ${MAX_ADDITIONAL_BONUS_REASON_LENGTH + 1} 字、trim 后 ${MAX_ADDITIONAL_BONUS_REASON_LENGTH} 字：照常发放成功，入库 trim 后的原因（与前端计数同口径）`, async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await seedWorkerAndLoginFinance();
    const reason = `${"a".repeat(MAX_ADDITIONAL_BONUS_REASON_LENGTH)} `;

    const result = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body: bonusBody({ reason }) }),
    )) as { data: unknown; init?: ResponseInit };

    expect(result.init?.status ?? 200).toBe(200);
    const [bonus] = await state.repo!.listAdditionalBonuses();
    expect(bonus?.reason).toBe("a".repeat(MAX_ADDITIONAL_BONUS_REASON_LENGTH));
  });
});

/** 审计记录的 id 形状（写法同 operator.workers.test.ts）。 */
const AUDIT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("/operator/payouts action：执行打款补写审计（#3268，ADR 0027）", () => {
  /** 共享 InMemoryAuditLog 里的全部记录（审计断言直读，不算查库）。 */
  function auditRows() {
    return state.auditLog!.list({}, { page: 1, pageSize: 50 });
  }

  /** finance Operator + 两个有银行账户的 Worker：w1 接两个 Job（两笔
   *  应付，验证按人去重）、w2 接一个。 */
  async function setupTwoWorkers() {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await bankedWorker("w1", "+64210000012");
    await bankedWorker("w2", "+64210000013");
    await acceptedJob(getServerMarketplace(), "w1", 10_000);
    await acceptedJob(getServerMarketplace(), "w1", 6_000);
    await acceptedJob(getServerMarketplace(), "w2", 5_500);
    return { operatorPayouts, cookie, getServerMarketplace };
  }

  it("批次里每个不同 Worker 各写一条 payout.run：w1 两笔应付仍只 1 条，操作人、主体、对象逐字段核对，只放 ID 不放金额", async () => {
    const { operatorPayouts, cookie, getServerMarketplace } =
      await setupTwoWorkers();

    const result = (await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: payoutIntentBody(await previewFingerprintOf(getServerMarketplace)) },
      ),
    )) as { data: unknown; init?: ResponseInit };

    expect(result.init?.status ?? 200).toBe(200);
    expect(result.data).toBeNull();
    const payouts = await state.repo!.listPayouts();
    expect(payouts).toHaveLength(1);

    const { rows, total } = await auditRows();
    expect(total).toBe(2);
    // 按人去重：w1 有两笔应付，批次行按 Worker 汇总，审计一人一条。
    expect(rows.map((row) => row.subject!.id).sort()).toEqual(["w1", "w2"]);
    for (const row of rows) {
      const { id, ...rest } = row;
      expect(id).toMatch(AUDIT_ID_RE);
      // 整条记录逐字段断言：多写 / 少写字段、金额或账号混进来都会变红。
      expect(rest).toEqual({
        actor: { kind: "user", userId: "operator-1" },
        action: "payout.run",
        subject: { type: "user", id: row.subject!.id },
        object: { type: "payout", id: payouts[0]!.id },
        scopeOrganizationId: null,
        reason: null,
        occurredAt: new Date(NOW.getTime()),
      });
      // 行里有随机 id（audit id、payout id），先去掉再查金额，否则
      // id 碰巧含同样数字会误报（#3853）。
      const dumped = withoutIds(JSON.stringify(row), id, row.object!.id);
      expect(dumped).not.toContain("10000");
      expect(dumped).not.toContain("account");
    }
  });

  it("同一批次里一个 Worker 有多行：只按本批次 id 查一次批次行（不取全部批次行），按人去重仍一人一条", async () => {
    const { operatorPayouts, cookie, getServerMarketplace } =
      await setupTwoWorkers();
    // 真实批次行按 Worker 汇总（一人一行），造不出「一人多行」：包一层
    // getPayoutBatchMasked，把 w1 的行复制一份。同时记下它被调时
    // listPayoutLines 已被调的次数：runPayout 生成批次前自己会调，补写
    // 审计阶段不能再调（#3315：不再取全部批次行再内存过滤）。
    const repo = state.repo!;
    const realBatch = repo.getPayoutBatchMasked.bind(repo);
    const listSpy = vi.spyOn(repo, "listPayoutLines");
    let listCallsBeforeAudit: number | undefined;
    const batchSpy = vi
      .spyOn(repo, "getPayoutBatchMasked")
      .mockImplementation(async (id) => {
        listCallsBeforeAudit ??= listSpy.mock.calls.length;
        const batch = await realBatch(id);
        if (!batch) return batch;
        const w1 = batch.lines.find((line) => line.workerId === "w1");
        if (!w1) return batch;
        return { ...batch, lines: [...batch.lines, { ...w1 }] };
      });

    let batchCalls: unknown[][];
    let listCallsAfter: number;
    try {
      const result = (await operatorPayouts.action(
        actionArgs(
          { Cookie: cookie },
          {
            body: payoutIntentBody(
              await previewFingerprintOf(getServerMarketplace),
            ),
          },
        ),
      )) as { data: unknown; init?: ResponseInit };
      expect(result.init?.status ?? 200).toBe(200);
      batchCalls = [...batchSpy.mock.calls];
      listCallsAfter = listSpy.mock.calls.length;
    } finally {
      batchSpy.mockRestore();
      listSpy.mockRestore();
    }

    const payouts = await repo.listPayouts();
    expect(payouts).toHaveLength(1);
    // 恰好查一次、参数是本批次 id。
    expect(batchCalls).toEqual([[payouts[0]!.id]]);
    // 补写审计阶段没有再取全部批次行。
    expect(listCallsBeforeAudit).toBeDefined();
    expect(listCallsAfter).toBe(listCallsBeforeAudit);
    const { rows, total } = await auditRows();
    expect(total).toBe(2);
    expect(rows.map((row) => row.subject!.id).sort()).toEqual(["w1", "w2"]);
    for (const row of rows) {
      expect(row.object).toEqual({ type: "payout", id: payouts[0]!.id });
    }
  });

  it("没有生成批次（没有应付，409 nothingToPay）：不写审计", async () => {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const result = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body: payoutIntentBody() }),
    )) as { data: { error: string }; init: ResponseInit };

    expect(result.init.status).toBe(409);
    expect(result.data.error).toBe("nothingToPay");
    expect((await auditRows()).total).toBe(0);
  });

  it("打款中途失败（502 payoutFailed，批次不落）：不写审计", async () => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    await acceptedJob(getServerMarketplace());
    await bankedWorker("w1", "+64210000012");
    // 指纹按当前账本取（#3532）：核对在锁内重算之后、账本写入之前，
    // 传真指纹才会走到注入失败的写入。
    const fingerprint = await previewFingerprintOf(getServerMarketplace);
    // 让下一条账本写入抛错：整批回滚、不落批次（写法同上面的 502 用例）。
    state.repo!.failNextLedgerAppend();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: payoutIntentBody(fingerprint) }),
      )) as { data: { error: string }; init: ResponseInit };
      expect(result.init.status).toBe(502);
    } finally {
      errorSpy.mockRestore();
    }
    expect(await state.repo!.listPayouts()).toEqual([]);
    expect((await auditRows()).total).toBe(0);
  });

  it("审计 record 抛错：只打一条固定文案的错误日志，页面仍按打款成功返回，批次已落", async () => {
    const { operatorPayouts, cookie, getServerMarketplace } =
      await setupTwoWorkers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const recordSpy = vi
      .spyOn(state.auditLog!, "record")
      .mockRejectedValue(new Error("audit store down"));

    try {
      const result = (await operatorPayouts.action(
        actionArgs(
          { Cookie: cookie },
          {
            body: payoutIntentBody(
              await previewFingerprintOf(getServerMarketplace),
            ),
          },
        ),
      )) as { data: unknown; init?: ResponseInit };
      // 打款结果不受审计失败影响：200、无错误码。
      expect(result.init?.status ?? 200).toBe(200);
      expect(result.data).toBeNull();
      expect(await state.repo!.listPayouts()).toHaveLength(1);
      // 固定文案、恰好一条：不带金额、账号与错误细节（隐私红线）。
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        "[operator.payouts] payout.run audit write failed",
      );
      expect((await auditRows()).total).toBe(0);
    } finally {
      errorSpy.mockRestore();
      recordSpy.mockRestore();
    }
  });
});

describe("/operator/payouts action：发放 Additional Bonus 补写审计（#3268，ADR 0027）", () => {
  function auditRows() {
    return state.auditLog!.list({}, { page: 1, pageSize: 50 });
  }

  /** finance Operator + 发放目标 worker-1（写法同上面 #1223 的 describe）。 */
  async function setupBonus() {
    const { operatorPayouts } = await loadRoutes();
    const cookie = await createOperator("operator-1", "+64210000004", "finance");
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    return { operatorPayouts, cookie };
  }

  it("发放成功：恰好 1 条审计，操作人、主体（workerId）、对象（additionalBonus / 新建 bonus id）、理由 = 表单理由，逐字段核对", async () => {
    const { operatorPayouts, cookie } = await setupBonus();

    // 审计 id 与 bonus id 都来自全局 crypto.randomUUID：固定成以 2500
    // 结尾，复现 #3853 的偶发误报——id 本身带和金额相同的数字串。
    const uuidSpy = vi
      .spyOn(crypto, "randomUUID")
      .mockReturnValue("00000000-0000-4000-8000-000000002500");
    try {
      const result = (await operatorPayouts.action(
        actionArgs({ Cookie: cookie }, { body: bonusBody() }),
      )) as { data: { intent: string; granted: boolean }; init?: ResponseInit };

      expect(result.init?.status ?? 200).toBe(200);
      expect(result.data).toEqual({ intent: "grantBonus", granted: true });

      const [bonus] = await state.repo!.listAdditionalBonuses();
      expect(bonus).toBeDefined();
      const { rows, total } = await auditRows();
      expect(total).toBe(1);
      const { id, ...rest } = rows[0]!;
      expect(id).toMatch(AUDIT_ID_RE);
      expect(rest).toEqual({
        actor: { kind: "user", userId: "operator-1" },
        action: "additionalBonus.grant",
        subject: { type: "user", id: "worker-1" },
        object: { type: "additionalBonus", id: bonus!.id },
        scopeOrganizationId: null,
        reason: "Weekend overtime",
        occurredAt: new Date(NOW.getTime()),
      });
      // 审计只放 ID 与理由：金额不进审计（#3268 Watch out）。行里有
      // 随机 id，先去掉再查，否则 id 碰巧含同样数字会误报（#3853）。
      const dumped = withoutIds(
        JSON.stringify(rows[0]),
        id,
        rows[0]!.object!.id,
      );
      expect(dumped).not.toContain("2500");
      expect(dumped).not.toContain("25.00");
    } finally {
      uuidSpy.mockRestore();
    }
  });

  it("表单校验失败（缺 workerId，400）：不写审计", async () => {
    const { operatorPayouts, cookie } = await setupBonus();

    const result = (await operatorPayouts.action(
      actionArgs(
        { Cookie: cookie },
        { body: bonusBody({ workerId: undefined }) },
      ),
    )) as { data: { error: string }; init: ResponseInit };

    expect(result.init.status).toBe(400);
    expect(result.data.error).toBe("workerNotFound");
    expect((await auditRows()).total).toBe(0);
    expect(await state.repo!.listAdditionalBonuses()).toEqual([]);
  });

  it("命令拒绝（同一幂等键重复发放，409 duplicate）：不写审计", async () => {
    const { operatorPayouts, cookie } = await setupBonus();
    const body = bonusBody();

    const first = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body }),
    )) as { init?: ResponseInit };
    expect(first.init?.status ?? 200).toBe(200);

    const second = (await operatorPayouts.action(
      actionArgs({ Cookie: cookie }, { body }),
    )) as { data: { error: string }; init: ResponseInit };
    expect(second.init.status).toBe(409);
    expect(second.data.error).toBe("duplicate");

    // 第二笔整笔拒绝：Bonus 与审计都只有第一笔那一条。
    expect(await state.repo!.listAdditionalBonuses()).toHaveLength(1);
    expect((await auditRows()).total).toBe(1);
  });
});

describe("/operator/payouts action：general 运营的资金命令 403 且审计为空（#3268）", () => {
  it.each([
    ["runPayout", () => payoutIntentBody()],
    ["grantBonus", () => bonusBody()],
  ])("general Operator 直接 POST intent=%s：403，审计为空", async (_label, body) => {
    const { operatorPayouts, getServerMarketplace } = await loadRoutes();
    // 有可入批的应付、有可发放的目标：回归成「先写审计后拒权限」能抓住。
    await acceptedJob(getServerMarketplace());
    await bankedWorker("w1", "+64210000012");
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    await withoutWrite(async () => {
      const caught = await catchThrown(() =>
        operatorPayouts.action(
          actionArgs({ Cookie: cookie }, { body: body() }),
        ),
      );
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    });
    expect(
      (await state.auditLog!.list({}, { page: 1, pageSize: 50 })).total,
    ).toBe(0);
  });
});
