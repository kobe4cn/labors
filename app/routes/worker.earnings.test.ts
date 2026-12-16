// /worker/earnings（Worker 收入页，#686 拆 1/3）的 loader 契约：未登录
// 302 到 /login、Requester / Operator 403（布局 loader 与页面 loader 并行
// 跑，本页必须自己挡，app/routes.ts 注释；页面与 .data 请求都测）；
// 只看本人——另一个 Worker 的金额与 Payout 行不下发；loader 只返回
// workerEarnings 的返回对象加 lang，不下发账本条目、余额表或批次的
// reference / operatorId（金额是敏感数据）。汇总口径的纯函数测试在
// app/worker/earnings.test.ts，这里测路由怎么取数、怎么挡人。
// #1308 起 runPayout 只建「待转账」批次（记 PAYOUT_PENDING、不记
// PAIDOUT，批次没有 jsonb lines）：已打款累计只看 PAIDOUT 余额，新批次
// 不产生 Payout 行；带 jsonb lines 的只有 #1307 之前调网关建的历史批次。
// loader 不下发 inTransfer（页面还没有「转账中」一栏）：#1314 做。
// mock 夹具见 app/test/worker-routes.ts，状态推进走 marketplace 命令
//（grab → checkIn → evidence → accept、runPayout）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.earnings";
import {
  atCheckInOpen,
  catchThrown,
  resetWorkerRouteState,
  saveWorkerBankAccountFixture,
  seedOpenJob,
  seedWorkerRouteUsers,
  workerRouteRepositoryModule,
  workerRouteMarketplaceModule,
  workerRouteState,
} from "../test/worker-routes";

vi.mock("../db/repository.server", () => workerRouteRepositoryModule());
vi.mock("../core/marketplace.server", () => workerRouteMarketplaceModule());

beforeEach(() => {
  resetWorkerRouteState();
});

/** 收入页 loader + 登录（worker.earnings 与 session.server 同一轮）。 */
async function loadEarnings() {
  vi.resetModules();
  const { loader } = await import("./worker.earnings");
  const { commitLogin } = await import("../auth/session.server");
  const { getServerMarketplace } = await import("../core/marketplace.server");
  return { loader, commitLogin, marketplace: getServerMarketplace() };
}

function loaderArgs(
  headers: Record<string, string> = {},
  path = "/worker/earnings",
): Route.LoaderArgs {
  return {
    request: new Request(`http://x${path}`, { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** 一张 1×1 占位照片（Before Photo / 完工照片走真实校验路径）。 */
const PHOTO = new Uint8Array([1, 2, 3]);

/**
 * 测试照片统一带拍摄时间（#666）：取 workerRouteState 时钟的当前时刻，
 * 一定在 [grabbedAt − 容差, 提交时刻 + 容差] 的核对窗口内；故意越界的
 * 用例自带对象形式，不走这里。
 */
const withCapture = (data: Uint8Array | string) => ({
  data: typeof data === "string" ? new TextEncoder().encode(data) : data,
  capturedAt: workerRouteState.clock!.now(),
});

/**
 * 一张已托管付款的可抢 Job：seedOpenJob 只落库、不走支付流程（没有
 * REQUESTER → SECURED 的账），收入页的「锁定中」要靠这条托管账才有数，
 * 这里补上（写法同 oweRecovery 的直接记账）。
 */
async function seedFundedJob(slot = 0): Promise<string> {
  const job = await seedOpenJob(workerRouteState.repo!, undefined, { slot });
  await workerRouteState.repo!.appendLedgerEntry({
    at: new Date("2027-01-10T08:00:00Z"),
    from: "REQUESTER:requester-1",
    to: `SECURED:${job.id}`,
    amount: 12_000,
    memo: "Secured Amount (test fixture)",
  });
  return job.id;
}

/**
 * 一张走到 Accepted 的单（worker 抢 + 全程推进，requester 验收）：
 * 返回 Assignment id。同一用例里还有别的被抢单时传 slot 错开时间段
 *（#479：同一 Worker 抢重叠单会被拦截）。
 */
async function seedAcceptedAssignment(
  marketplace: Awaited<ReturnType<typeof loadEarnings>>["marketplace"],
  slot = 0,
): Promise<string> {
  const jobId = await seedFundedJob(slot);
  const job = (await workerRouteState.repo!.getJob(jobId))!;
  const grabbed = await marketplace.grab("worker-1", jobId);
  const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn("worker-1", grabbed.id, {
      beforePhotos: [withCapture(PHOTO)],
    }),
  );
  const submitted = await marketplace.submitCompletionEvidence(
    "worker-1",
    checkedIn.id,
    { photos: [withCapture(PHOTO), withCapture(PHOTO)], note: { text: "All done", lang: "en" } },
  );
  const accepted = await marketplace.accept("requester-1", submitted.id);
  return accepted.id;
}

/**
 * 直接记一条 workerId 的 Recovery 产生账（写法照 worker.assignments.test.ts
 * 的 oweRecovery）：loader 的余额按账本科目算，不需要走完整 Claim 流程。
 */
async function oweRecovery(workerId: string, amount: number) {
  await workerRouteState.repo!.appendLedgerEntry({
    at: new Date("2027-01-10T08:00:00Z"),
    from: `RECOVERY:${workerId}`,
    to: "GUARANTEE",
    amount,
    memo: "Recovery for warranty claim (test fixture)",
  });
}

describe("/worker/earnings loader：角色门禁", () => {
  it("未登录：302 到 /login，Location 带回跳地址", async () => {
    const { loader } = await loadEarnings();

    const caught = await catchThrown(() => loader(loaderArgs()));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login/);
    expect(response.headers.get("Location")).toContain(
      encodeURIComponent("/worker/earnings"),
    );
  });

  it("Requester 登录：403", async () => {
    const { loader, commitLogin } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "requester-1");

    const caught = await catchThrown(() =>
      loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Operator 登录：同样 403", async () => {
    const { loader, commitLogin } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const cookie = await commitLogin(new Request("http://x/"), "operator-1");

    const caught = await catchThrown(() =>
      loader(loaderArgs({ Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Requester / Operator 用 .data 请求：同样 403", async () => {
    const { loader, commitLogin } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);

    for (const userId of ["requester-1", "operator-1"]) {
      const cookie = await commitLogin(new Request("http://x/"), userId);

      const caught = await catchThrown(() =>
        loader(loaderArgs({ Cookie: cookie }, "/worker/earnings.data")),
      );

      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }
  });
});

describe("/worker/earnings loader：本人的汇总与 Payout 记录", () => {
  it("锁定中与待打款都在服务端算出：进行中的单 12_000、已验收的单 12_000", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedFundedJob();
    await marketplace.grab("worker-1", open);
    await seedAcceptedAssignment(marketplace, 1);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      locked: number;
      payable: number;
      paidTotal: number;
      payouts: unknown[];
    };

    expect(result.locked).toBe(12_000);
    expect(result.payable).toBe(12_000);
    expect(result.paidTotal).toBe(0);
    expect(result.payouts).toEqual([]);
  });

  it("runPayout 建批之后：待打款清零，钱记在转账中——不算已打款、没有 Payout 行（#1308）", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 8_000);
    await seedAcceptedAssignment(marketplace);
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-1");
    // 扣减额 = min(8_000, floor(12_000 / 2)) = 6_000（#333）；实付 6_000
    const payout = await marketplace.runPayout("operator-1");
    // 明细在批次行里（待转账），批次的 jsonb lines 是空的
    expect(payout.lines).toEqual([]);
    expect((await marketplace.getPayoutBatch(payout.id))!.lines).toEqual([
      expect.objectContaining({
        workerId: "worker-1",
        amount: 6_000,
        recovered: 6_000,
        status: "pending",
      }),
    ]);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      payable: number;
      paidTotal: number;
      recoveryOutstanding: number;
      recoveryNextDeduction: number;
      payouts: Array<{ id: string; amount: number; recovered?: number }>;
    };

    expect(result.payable).toBe(0);
    // 财务还没登记转账：不算已打款
    expect(result.paidTotal).toBe(0);
    expect(result.recoveryOutstanding).toBe(2_000);
    // 打款后没有待打款：planPayout 里没有本人那行，下次扣回 0
    expect(result.recoveryNextDeduction).toBe(0);
    expect(result.payouts).toEqual([]);
  });

  it("财务登记转账（PAYOUT_PENDING → PAIDOUT）之后：已打款累计按 PAIDOUT 余额算（#1308）", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedAcceptedAssignment(marketplace);
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-1");
    await marketplace.runPayout("operator-1");
    // #1311 的登记记账，这里直接记一条（登记命令不在本票）
    await workerRouteState.repo!.appendLedgerEntry({
      at: new Date("2027-01-11T08:00:00Z"),
      from: "PAYOUT_PENDING:worker-1",
      to: "PAIDOUT:worker-1",
      amount: 12_000,
      memo: "Payout paid (test fixture)",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      payable: number;
      paidTotal: number;
      payouts: unknown[];
    };

    expect(result.payable).toBe(0);
    expect(result.paidTotal).toBe(12_000);
    // 新批次没有 jsonb lines：登记之后也不出现在 Payout 记录里（按行显示
    // 由 #1314 做）
    expect(result.payouts).toEqual([]);
  });

  it("历史批次（调网关时建的，带 jsonb lines）：已打款累计与 Payout 行带实付与扣回（验收 1）", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 8_000);
    await seedAcceptedAssignment(marketplace);
    // #1307 之前 runPayout 的落库形状：账本直接记到 PAIDOUT，批次带明细。
    const repo = workerRouteState.repo!;
    await repo.appendLedgerEntry({
      at: new Date("2027-01-10T09:00:00Z"),
      from: "PAYABLE:worker-1",
      to: "RECOVERY:worker-1",
      amount: 6_000,
      memo: "Recovery",
    });
    await repo.appendLedgerEntry({
      at: new Date("2027-01-10T09:00:00Z"),
      from: "PAYABLE:worker-1",
      to: "PAIDOUT:worker-1",
      amount: 6_000,
      memo: "Payout",
    });
    const legacy = await repo.savePayout({
      at: new Date("2027-01-10T09:00:00Z"),
      operatorId: "operator-1",
      lines: [{ workerId: "worker-1", amount: 6_000, recovered: 6_000, reference: "ref-legacy" }],
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      payable: number;
      paidTotal: number;
      recoveryOutstanding: number;
      payouts: Array<{ id: string; amount: number; recovered?: number }>;
    };

    expect(result.payable).toBe(0);
    expect(result.paidTotal).toBe(6_000);
    expect(result.recoveryOutstanding).toBe(2_000);
    expect(result.payouts).toHaveLength(1);
    expect(result.payouts[0].id).toBe(legacy.id);
    expect(result.payouts[0].amount).toBe(6_000);
    expect(result.payouts[0].recovered).toBe(6_000);
  });

  it("只看本人：worker-2 的金额与 Payout 行不下发（页面与数据都只算本人）", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // worker-1：进行中的单 + 欠款；worker-2：自己抢一张进行中的单
    const open = await seedFundedJob();
    await marketplace.grab("worker-1", open);
    await oweRecovery("worker-1", 8_000);
    const other = await seedFundedJob(1);
    await marketplace.grab("worker-2", other);
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-1");
    await seedAcceptedAssignment(marketplace, 2);
    const payout = await marketplace.runPayout("operator-1");
    // 批次里只有 worker-1（worker-2 没有待打款），待转账
    expect(payout.lines).toEqual([]);
    expect(
      (await marketplace.getPayoutBatch(payout.id))!.lines.map((l) => [l.workerId, l.status]),
    ).toEqual([["worker-1", "pending"]]);
    const cookie = await commitLogin(new Request("http://x/"), "worker-2");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as Record<
      string,
      unknown
    >;

    expect(result.locked).toBe(12_000);
    expect(result.payable).toBe(0);
    expect(result.paidTotal).toBe(0);
    expect(result.recoveryOutstanding).toBe(0);
    expect(result.payouts).toEqual([]);
    // 下发的整体序列化里没有 worker-1 那张批次的 id（#909 验收补：原先
    // 断言不含 "worker-1"，但 loader 返回里本来就没有 Worker id，恒真）。
    expect(JSON.stringify(result)).not.toContain(payout.id);
  });

  it("loader 只返回 workerEarnings 的返回对象加 lang，不下发账本条目或余额表", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    await oweRecovery("worker-1", 8_000);
    await seedAcceptedAssignment(marketplace, 1);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as Record<
      string,
      unknown
    >;

    expect(Object.keys(result).sort()).toEqual([
      "lang",
      "locked",
      "paidTotal",
      "payable",
      "payouts",
      "recoveryNextDeduction",
      "recoveryOutstanding",
    ]);
    expect(result.lang).toBe("en");
    const serialized = JSON.stringify(result);
    // 金额是敏感数据：不下发账本条目 / 余额表 / 批次的操作人与流水号
    expect(serialized).not.toContain("memo");
    expect(serialized).not.toContain("operatorId");
    expect(serialized).not.toContain("reference");
  });
});
