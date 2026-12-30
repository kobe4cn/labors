// /worker/earnings（Worker 收入页，#686 拆 1/3）的 loader 契约：未登录
// 302 到 /login、Requester / Operator 403（布局 loader 与页面 loader 并行
// 跑，本页必须自己挡，app/routes.ts 注释；页面与 .data 请求都测）；
// 只看本人——另一个 Worker 的金额与 Payout 行不下发；loader 只返回
// workerEarnings 的返回对象加 lang，不下发账本条目、余额表或批次的
// reference / operatorId（金额是敏感数据）。汇总口径的纯函数测试在
// app/worker/earnings.test.ts，这里测路由怎么取数、怎么挡人。
// #1308 起 runPayout 只建「待转账」批次（记 PAYOUT_PENDING、不记
// PAIDOUT，批次没有 jsonb lines）：已打款累计只看 PAIDOUT 余额；#1705 起
// 新批次的批次行（待转账 / 已转账）经 listPayoutLinesForWorker 进打款
// 记录并下发 inTransfer，转账失败的行不下发；带 jsonb lines 的只有
// #1307 之前调网关建的历史批次。
// mock 夹具见 app/test/worker-routes.ts，状态推进走 marketplace 命令
//（grab → checkIn → evidence → accept、runPayout、recordPayoutLineResult）。
// #1706 起还下发按单列表 assignmentFunds（workerAssignmentFunds 算出的
// jobId + Job 标题 + 金额与分项 + 资金状态，#2811 起金额是这一单进账、
// 带 breakdown 分项），同样只看本人。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/worker.earnings";
import { countingProxy } from "../test/counting-proxy";
import {
  atCheckInOpen,
  catchThrown,
  resetWorkerRouteState,
  saveWorkerBankAccountFixture,
  seedClaimedAssignment,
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
  workerId = "worker-1",
): Promise<string> {
  const jobId = await seedFundedJob(slot);
  const job = (await workerRouteState.repo!.getJob(jobId))!;
  const grabbed = await marketplace.grab(workerId, jobId);
  const checkedIn = await atCheckInOpen(workerRouteState.clock!, job, () =>
    marketplace.checkIn(workerId, grabbed.id, {
      beforePhotos: [withCapture(PHOTO)],
    }),
  );
  const submitted = await marketplace.submitCompletionEvidence(
    workerId,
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

  it("被 Ban（未到期）的 Worker 仍能看收入（#2008，#1493 Q4/Q6）：loader 照常返回锁定中与待打款", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedFundedJob();
    await marketplace.grab("worker-1", open);
    await seedAcceptedAssignment(marketplace, 1);
    await marketplace.banWorker({
      workerId: "worker-1",
      operatorId: "operator-1",
      reason: "Repeated no-shows",
      // 到期按共享的 FakeClock 算（resetWorkerRouteState 停在 2027-01-10）。
      expiresAt: new Date(workerRouteState.clock!.now().getTime() + 7 * 24 * 60 * 60_000),
    });
    // 前置条件：Ban 确实生效中，否则这条回归测试会空过。
    expect(await marketplace.activeBanOf("worker-1")).toMatchObject({
      reason: "Repeated no-shows",
    });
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

  it("runPayout 建批之后：待打款清零，钱记在转账中——不算已打款，打款记录出现待转账的批次行（#1308、#1705）", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await oweRecovery("worker-1", 3_000);
    await seedAcceptedAssignment(marketplace);
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-1");
    // 扣减额 = min(3_000, floor(12_000 / 2)) = 3_000（#333）；实付 9_000。
    // 实付与扣回取不同的值：loader 把两个字段写反时这条会变红。
    const payout = await marketplace.runPayout("operator-1");
    // 明细在批次行里（待转账），批次的 jsonb lines 是空的
    expect(payout.lines).toEqual([]);
    const batch = (await marketplace.getPayoutBatch(payout.id))!;
    expect(batch.lines).toEqual([
      expect.objectContaining({
        workerId: "worker-1",
        amount: 9_000,
        recovered: 3_000,
        status: "pending",
      }),
    ]);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      payable: number;
      inTransfer: number;
      paidTotal: number;
      recoveryOutstanding: number;
      recoveryNextDeduction: number;
      payouts: Array<{
        id: string;
        at: string;
        amount: number;
        recovered?: number;
        status: string;
      }>;
      assignmentFunds: Array<{
        jobId: string;
        title: string;
        amount: number;
        breakdown: {
          jobPrice: number;
          variation: number;
          callOutFee: number;
          other: number;
        };
        status: string;
      }>;
    };

    expect(result.payable).toBe(0);
    // 财务还没登记转账：钱在转账中，不算已打款
    expect(result.inTransfer).toBe(9_000);
    expect(result.paidTotal).toBe(0);
    expect(result.recoveryOutstanding).toBe(0);
    // 打款后没有待打款：planPayout 里没有本人那行，下次扣回 0
    expect(result.recoveryNextDeduction).toBe(0);
    // 打款记录出现这一行（新批次的批次行），状态待转账
    expect(result.payouts).toHaveLength(1);
    // 按单列表（#1706）：条目在 pending 批次行里，按单显示转账中；金额
    // 是这一单进账（12_000，#2811），不是扣回后的实付；分项只有 Job 价格。
    const assignment = (await workerRouteState.repo!.listAssignments())[0]!;
    expect(result.assignmentFunds).toEqual([
      {
        jobId: assignment.jobId,
        title: "Garden tidy-up",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 },
        status: "inTransfer",
      },
    ]);
    expect(result.payouts[0]).toEqual({
      id: batch.lines[0]!.id,
      at: expect.any(String),
      amount: 9_000,
      recovered: 3_000,
      status: "pending",
    });
  });

  it("财务登记「已转账」之后：该行按已转账进打款记录，已打款累计等于该行实付，转账中清零（#1308、#1705）", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedAcceptedAssignment(marketplace);
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-1");
    const payout = await marketplace.runPayout("operator-1");
    const line = (await marketplace.getPayoutBatch(payout.id))!.lines[0]!;
    // #1311 的登记命令：财务把这一行登记为已转账（同一事务记
    // PAYOUT_PENDING → PAIDOUT）
    await marketplace.recordPayoutLineResult("operator-1", payout.id, {
      lineId: line.id,
      outcome: "paid",
      bankReference: "BNZ-123",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      payable: number;
      inTransfer: number;
      paidTotal: number;
      payouts: Array<{ id: string; amount: number; status: string }>;
    };

    expect(result.payable).toBe(0);
    expect(result.inTransfer).toBe(0);
    expect(result.paidTotal).toBe(12_000);
    // 打款记录里该行按已转账显示，实付与已打款累计相等
    expect(result.payouts).toEqual([
      { id: line.id, at: expect.any(String), amount: 12_000, status: "paid" },
    ]);
    expect(result.paidTotal).toBe(
      result.payouts
        .filter((row) => row.status === "paid")
        .reduce((sum, row) => sum + row.amount, 0),
    );
  });

  it("财务登记「转账失败」的批次行不下发：钱退回待打款、没有打款记录行（#1705）", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    await seedAcceptedAssignment(marketplace);
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-1");
    const payout = await marketplace.runPayout("operator-1");
    const line = (await marketplace.getPayoutBatch(payout.id))!.lines[0]!;
    await marketplace.recordPayoutLineResult("operator-1", payout.id, {
      lineId: line.id,
      outcome: "failed",
      reason: "Bank account closed",
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      payable: number;
      inTransfer: number;
      paidTotal: number;
      payouts: unknown[];
    };

    // 失败的行不出现在打款记录里
    expect(result.payouts).toEqual([]);
    expect(result.inTransfer).toBe(0);
    // 钱退回 PAYABLE，回到待打款；没有进已打款
    expect(result.payable).toBe(12_000);
    expect(result.paidTotal).toBe(0);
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

  it("只看本人：worker-2 的金额与 Payout 行、批次行都不下发（页面与数据都只算本人，#1705）", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // worker-1：进行中的单 + 欠款 + 一张已验收的单；worker-2：一张进行中
    // 的单 + 一张已验收的单
    const open = await seedFundedJob();
    await marketplace.grab("worker-1", open);
    await oweRecovery("worker-1", 8_000);
    const other = await seedFundedJob(1);
    await marketplace.grab("worker-2", other);
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-1");
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-2");
    const accepted1 = await seedAcceptedAssignment(marketplace, 2);
    const accepted2 = await seedAcceptedAssignment(marketplace, 3, "worker-2");
    const payout = await marketplace.runPayout("operator-1");
    // 一批两行（worker-1 的实付 6_000：扣减额 min(8_000, floor(12_000/2))；
    // worker-2 没有欠款，实付 12_000），都待转账
    expect(payout.lines).toEqual([]);
    const batch = (await marketplace.getPayoutBatch(payout.id))!;
    expect(batch.lines.map((l) => [l.workerId, l.status, l.amount])).toEqual([
      ["worker-1", "pending", 6_000],
      ["worker-2", "pending", 12_000],
    ]);
    const line1 = batch.lines.find((l) => l.workerId === "worker-1")!;
    const line2 = batch.lines.find((l) => l.workerId === "worker-2")!;

    // worker-1：只有自己的批次行（扣回后的 6_000），没有 worker-2 的行
    const cookie1 = await commitLogin(new Request("http://x/"), "worker-1");
    const result1 = (await loader(loaderArgs({ Cookie: cookie1 }))) as Record<
      string,
      unknown
    > & { payouts: Array<{ id: string; amount: number; status: string }> };

    expect(result1.payouts).toEqual([
      { id: line1.id, at: expect.any(String), amount: 6_000, recovered: 6_000, status: "pending" },
    ]);
    // 按单列表（#1706）：先断言本人两行都在（张数也对上），再断言
    // worker-2 的两张单都不在里面。grabbed 的锁定中，已验收的在待转账
    // 批次行里。
    const assignmentById = new Map(
      (await workerRouteState.repo!.listAssignments()).map((a) => [a.id, a]),
    );
    const accepted1JobId = assignmentById.get(accepted1)!.jobId;
    const accepted2JobId = assignmentById.get(accepted2)!.jobId;
    expect(result1.assignmentFunds).toHaveLength(2);
    expect(result1.assignmentFunds).toEqual(
      expect.arrayContaining([
        { jobId: open, title: "Garden tidy-up", amount: 12_000, breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 }, status: "locked" },
        { jobId: accepted1JobId, title: "Garden tidy-up", amount: 12_000, breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 }, status: "inTransfer" },
      ]),
    );
    const serialized1 = JSON.stringify(result1);
    expect(serialized1).not.toContain(line2.id);
    expect(serialized1).not.toContain(payout.id);
    expect(serialized1).not.toContain(other);
    expect(serialized1).not.toContain(accepted2JobId);

    // worker-2：只有自己的批次行（12_000、无扣回），没有 worker-1 的行
    const cookie2 = await commitLogin(new Request("http://x/"), "worker-2");
    const result2 = (await loader(loaderArgs({ Cookie: cookie2 }))) as Record<
      string,
      unknown
    > & { payouts: Array<{ id: string; amount: number; status: string }> };

    expect(result2.locked).toBe(12_000);
    expect(result2.payable).toBe(0);
    expect(result2.paidTotal).toBe(0);
    expect(result2.recoveryOutstanding).toBe(0);
    expect(result2.payouts).toEqual([
      { id: line2.id, at: expect.any(String), amount: 12_000, status: "pending" },
    ]);
    // 按单列表（#1706）：worker-2 只有自己的两张单（grabbed 锁定中、
    // 已验收的转账中），worker-1 的单不在。
    expect(result2.assignmentFunds).toHaveLength(2);
    expect(result2.assignmentFunds).toEqual(
      expect.arrayContaining([
        { jobId: other, title: "Garden tidy-up", amount: 12_000, breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 }, status: "locked" },
        { jobId: accepted2JobId, title: "Garden tidy-up", amount: 12_000, breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 }, status: "inTransfer" },
      ]),
    );
    const serialized2 = JSON.stringify(result2);
    expect(serialized2).not.toContain(line1.id);
    expect(serialized2).not.toContain(payout.id);
    expect(serialized2).not.toContain(open);
    expect(serialized2).not.toContain(accepted1JobId);
    // #909 验收补：原先断言不含 "worker-1"，但 loader 返回里本来就没有
    // Worker id，恒真——比照批次行 id 与批次 id。
    // 按 JSON 数值匹配（前后是 : [ , 与 , ] }），不用裸子串：随机 UUID
    // 里可能恰好含 "6000" 这样的片段，裸子串会偶发误报。
    expect(serialized2).not.toMatch(
      new RegExp(`[:\\[,]${line1.amount}[,\\]}]`),
    );
  });

  it("loader 只返回 workerEarnings 的返回对象加 lang，不下发账本条目、余额表或完整账号", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    const open = await seedOpenJob(workerRouteState.repo!);
    await marketplace.grab("worker-1", open.id);
    await oweRecovery("worker-1", 8_000);
    await seedAcceptedAssignment(marketplace, 1);
    await saveWorkerBankAccountFixture(workerRouteState.repo!, "worker-1");
    // 建一批待转账，让批次行（含账号掩码、payableEntryIds）也在读数路径上
    await marketplace.runPayout("operator-1");
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as Record<
      string,
      unknown
    >;

    expect(Object.keys(result).sort()).toEqual([
      "assignmentFunds",
      "inTransfer",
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
    // ADR 0015：Worker 页面不出现完整银行账号，批次行只带掩码
    expect(serialized).not.toContain("12-3456-0000001-000");
    expect(serialized).not.toContain("12-••••-•••••01-00");
    expect(serialized).not.toContain("payableEntryIds");
    expect(serialized).not.toContain("accountNumberMasked");
    // 打款记录里有一行待转账（批次行进了 loaderData），状态是行级白名单
    // 字段之一
    expect(result.inTransfer).toBe(6_000);
  });

  it("返修费行（另派工人原单无 Assignment）：loader 补出该行、查库次数不变，memo（claimId、原 Worker id）不下发（#3446）", async () => {
    const { loader, commitLogin } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // worker-1 在这张单上没有 Assignment（#3446 的另派收款场景）：直接
    // 落一条 Guarantee 出资的返修费账（memo 写法照 app/core/
    // warranty-claim.ts confirmAssignedRepair，含 claimId 与原 Worker id）。
    const job = await seedOpenJob(workerRouteState.repo!);
    const claimId = "wc-secret-claim";
    await workerRouteState.repo!.appendLedgerEntry({
      at: new Date("2027-01-10T09:00:00Z"),
      from: "GUARANTEE",
      to: "PAYABLE:worker-1",
      amount: 4_000,
      jobId: job.id,
      memo: `Repair fee payout for warranty claim ${claimId} to worker worker-2`,
    });
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 查库次数不变（AC 3，#1101 口径）：补行复用 loader 已查出的五份数据，
    // 五个取数方法各仍只调 1 次（#3364 起 Assignment 走按工人的
    // listAssignmentsForWorker；#3560 拆 4 起账本走按账户的
    // listLedgerEntriesForAccounts，都不再整表）。
    const repo = workerRouteState.repo!;
    const spies = (
      [
        "listAssignmentsForWorker",
        "listLedgerEntriesForAccounts",
        "listPayouts",
        "listPayoutLinesForWorker",
        "listJobs",
      ] as const
    ).map((method) => vi.spyOn(repo, method));

    const result = (await loader(loaderArgs({ Cookie: cookie }))) as {
      payable: number;
      assignmentFunds: Array<{
        jobId: string;
        title: string;
        amount: number;
        breakdown: {
          jobPrice: number;
          variation: number;
          callOutFee: number;
          repairFee: number;
          dispute: number;
          other: number;
        };
        status: string;
      }>;
    };
    for (const spy of spies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }

    // 先断言行存在且唯一（#1101）：金额与分项只有返修费，标题取 jobs。
    expect(result.payable).toBe(4_000);
    expect(result.assignmentFunds).toEqual([
      {
        jobId: job.id,
        title: "Garden tidy-up",
        amount: 4_000,
        breakdown: { jobPrice: 0, variation: 0, callOutFee: 0, repairFee: 4_000, dispute: 0, other: 0 },
        status: "payable",
      },
    ]);
    // 再做否定断言：memo 只在服务端分类用，claimId、原 Worker id 都不下发。
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("Repair fee payout");
    expect(serialized).not.toContain(claimId);
    expect(serialized).not.toContain("worker-2");
  });

  it("查库次数不随全表 Assignment 数增长：加 100 条别的工人的 Assignment 后整份 repo 调用相同；整表 listAssignments 一次都不出现，listAssignmentsForWorker 恰好 1 次（#3364）", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 本人一张进行中的单（有托管账，「锁定中」有数）：两次 loader 之间
    // 本人的数据不变，只加别人的行。
    const open = await seedFundedJob(0);
    await marketplace.grab("worker-1", open);
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 写法照 worker.jobs.test.ts 的查库次数用例（#1101）：换上
    // countingProxy 后每次跑 loader 之前清零，比较 100 条前后的整份
    // repo 调用表。
    const repoCounted = countingProxy(workerRouteState.repo!);
    workerRouteState.repo = repoCounted.proxy;
    const runLoader = async () => {
      repoCounted.reset();
      return (await loader(loaderArgs({ Cookie: cookie }))) as unknown as {
        locked: number;
      };
    };

    const withFew = await runLoader();
    expect(withFew.locked).toBe(12_000);
    const few = { ...repoCounted.calls };

    // 100 条别的工人的 Assignment（worker-2 直接走仓库层 Grab，slot
    // 错开时间窗）：页面数据与查库次数都不变。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      await seedClaimedAssignment(workerRouteState.repo!, slot);
    }

    const withMany = await runLoader();
    expect(withMany.locked).toBe(12_000);
    const many = { ...repoCounted.calls };

    expect(many).toEqual(few);
    // #3364：本页按工人读取——整表 listAssignments 0 次，
    // listAssignmentsForWorker 恰好 1 次。
    expect(few.listAssignments).toBeUndefined();
    expect(few.listAssignmentsForWorker).toBe(1);
  });
});

// #3560 拆 4：账本改按账户读。整表读 listLedgerEntries 在 loader 里 stub
// 成抛错——再调用就直接失败，比断言计数更早暴露；ForAccounts 恰好 1 次、
// 参数恰好是本人的账户；加 100 条别的工人的分录前后整份下发一致（查库
// 次数不随全表分录数增长，写法照本文件 #3364 的 Assignment 用例）。
describe("/worker/earnings loader：按账户读账本（#3560 拆 4）", () => {
  it("查库次数不随全表分录数增长：加 100 条别的工人的分录后五个数、打款记录与各单行逐项不变；listLedgerEntries 0 次，listLedgerEntriesForAccounts 恰好 1 次且只传本人账户", async () => {
    const { loader, commitLogin, marketplace } = await loadEarnings();
    await seedWorkerRouteUsers(workerRouteState.repo!);
    // 本人两份数据：进行中的单（SECURED 12_000 → 锁定中）与已验收的单
    //（SECURED → PAYABLE 进账 → 待打款、按单行待结算）；另直接记
    // Recovery 欠款与三笔没有 jobId 的打款分录——PAYOUT_PENDING 一笔
    // 4_000 在途、一笔 5_000 已登记进 PAIDOUT。漏传 PAYOUT_PENDING /
    // PAIDOUT 账户时不会报错、只会算少（拆 3 的坑）：这两笔凑成一对，
    // 转账中偏大、已打款少算都会被下面的逐项断言抓住。
    const repo = workerRouteState.repo!;
    const open = await seedFundedJob(0);
    await marketplace.grab("worker-1", open);
    const accepted1 = await seedAcceptedAssignment(marketplace, 1);
    await oweRecovery("worker-1", 3_000);
    const payoutAt = new Date("2027-01-10T09:00:00Z");
    await repo.appendLedgerEntry({
      at: payoutAt,
      from: "PAYABLE:worker-1",
      to: "PAYOUT_PENDING:worker-1",
      amount: 4_000,
      memo: "Payout batch (test fixture)",
    });
    await repo.appendLedgerEntry({
      at: payoutAt,
      from: "PAYABLE:worker-1",
      to: "PAYOUT_PENDING:worker-1",
      amount: 5_000,
      memo: "Payout batch (test fixture)",
    });
    await repo.appendLedgerEntry({
      at: payoutAt,
      from: "PAYOUT_PENDING:worker-1",
      to: "PAIDOUT:worker-1",
      amount: 5_000,
      memo: "Payout transferred (test fixture)",
    });
    const accepted1JobId = (await repo.getAssignment(accepted1))!.jobId;
    const cookie = await commitLogin(new Request("http://x/"), "worker-1");

    // 写法照 operator.jobs.$jobId.ledger.test.ts 的 #3572 用例：整表读
    // stub 成抛错；ForAccounts 记参数；再换 countingProxy 比较加 100 条
    // 前后的整份 repo 调用表。
    vi.spyOn(repo, "listLedgerEntries").mockImplementation(async () => {
      throw new Error("loader 不该整表读账本（#3560 拆 4）");
    });
    const forAccountsSpy = vi.spyOn(repo, "listLedgerEntriesForAccounts");
    const repoCounted = countingProxy(repo);
    workerRouteState.repo = repoCounted.proxy;
    type EarningsResult = {
      locked: number;
      payable: number;
      inTransfer: number;
      recoveryOutstanding: number;
      recoveryNextDeduction: number;
      paidTotal: number;
      payouts: unknown[];
      assignmentFunds: Array<{
        jobId: string;
        title: string;
        amount: number;
        breakdown: Record<string, number>;
        status: string;
      }>;
    };
    const runLoader = async (): Promise<EarningsResult> => {
      repoCounted.reset();
      return (await loader(
        loaderArgs({ Cookie: cookie }),
      )) as unknown as EarningsResult;
    };

    const withFew = await runLoader();
    // 逐项断言（验收标准）：可结算金额、Recovery 余额、转账中、已打款
    // 累计、各单托管余额。payable = 12_000 − 4_000 − 5_000 = 3_000；
    // 下次扣回 = min(3_000, floor(3_000 / 2)) = 1_500（RECOVERY 欠 3_000）。
    expect(withFew.locked).toBe(12_000);
    expect(withFew.payable).toBe(3_000);
    expect(withFew.inTransfer).toBe(4_000);
    expect(withFew.recoveryOutstanding).toBe(3_000);
    expect(withFew.recoveryNextDeduction).toBe(1_500);
    expect(withFew.paidTotal).toBe(5_000);
    expect(withFew.payouts).toEqual([]);
    // 各单托管余额：锁定中的 12_000 一行、已验收待结算的 12_000 一行。
    expect(withFew.assignmentFunds).toHaveLength(2);
    expect(withFew.assignmentFunds).toEqual(
      expect.arrayContaining([
        { jobId: open, title: "Garden tidy-up", amount: 12_000, breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 }, status: "locked" },
        { jobId: accepted1JobId, title: "Garden tidy-up", amount: 12_000, breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 }, status: "payable" },
      ]),
    );
    const few = { ...repoCounted.calls };

    // 100 条别的工人的分录：worker-2 的五类账户（SECURED 用不存在的
    // job id，fake 不校验）各 20 条，凑满 100。页面数据一个数都不变。
    for (let i = 0; i < 20; i++) {
      await repo.appendLedgerEntry({
        at: payoutAt,
        from: "REQUESTER:requester-1",
        to: `SECURED:other-job-${i}`,
        amount: 1_000,
        memo: "Secured Amount (test fixture)",
      });
      await repo.appendLedgerEntry({
        at: payoutAt,
        from: `RECOVERY:worker-2`,
        to: "GUARANTEE",
        amount: 1_000,
        memo: "Recovery for warranty claim (test fixture)",
      });
      await repo.appendLedgerEntry({
        at: payoutAt,
        from: "GUARANTEE",
        to: "PAYABLE:worker-2",
        amount: 1_000,
        memo: "Repair fee payout (test fixture)",
      });
      await repo.appendLedgerEntry({
        at: payoutAt,
        from: "PAYABLE:worker-2",
        to: "PAYOUT_PENDING:worker-2",
        amount: 1_000,
        memo: "Payout batch (test fixture)",
      });
      await repo.appendLedgerEntry({
        at: payoutAt,
        from: "PAYOUT_PENDING:worker-2",
        to: "PAIDOUT:worker-2",
        amount: 1_000,
        memo: "Payout transferred (test fixture)",
      });
    }

    const withMany = await runLoader();
    expect(withMany).toEqual(withFew);
    const many = { ...repoCounted.calls };
    expect(many).toEqual(few);

    // 整表读 0 次（stub 在，调了直接失败；这里再断言计数表兜一层），
    // 两轮各一次，参数恰好是本人的账户：四个资金科目加本人各单的
    // SECURED（去重后两单各一）。
    expect(few.listLedgerEntries).toBeUndefined();
    const wantAccounts = [
      "PAYABLE:worker-1",
      "RECOVERY:worker-1",
      "PAYOUT_PENDING:worker-1",
      "PAIDOUT:worker-1",
      `SECURED:${open}`,
      `SECURED:${accepted1JobId}`,
    ];
    expect(forAccountsSpy).toHaveBeenCalledTimes(2);
    expect(forAccountsSpy.mock.calls[0]![0]).toEqual(wantAccounts);
    expect(forAccountsSpy.mock.calls[1]![0]).toEqual(wantAccounts);
  });
});
