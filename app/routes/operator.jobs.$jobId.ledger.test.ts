// /operator/jobs/:jobId/ledger 的 loader 契约（#2822，UAT R4 E-8b）：
// 财务 Operator 的只读工单资金流水。门禁矩阵：未登录 302、Worker /
// Requester / general Operator / 未设权限的 Operator（脏权限值按最小
// 权限）403，页面与 .data 请求都挡（ADR 0006，这里 loader 自己
// requireOperator）；finance 放行并下发全部行的数据；不存在的 Job 404。
// 泄露检查：下发的行里没有账户原文（REQUESTER:/SECURED:/PAYABLE: 前缀），
// 只有账户种类。mock 写法照 operator.jobs.$jobId.test.ts。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/operator.jobs.$jobId.ledger";
import type { InMemoryDisputeStore } from "../core/dispute";
import { InMemoryRepository } from "../core/fakes";
import { formatDateTime } from "../i18n/datetime";
import { countingProxy } from "../test/counting-proxy";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
  // getServerDisputes 与测试共用的 store（#2735）：懒建挂到 state，
  // beforeEach 清掉即与 repo 同轮换新。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

vi.mock("../core/marketplace.server", async () => {
  const { createDisputes, InMemoryDisputeStore } =
    await import("../core/dispute");
  const { FakeClock, InMemoryPhotoStore } = await import("../core/fakes");
  return {
    getServerDisputes: () => {
      const repo = state.repo!;
      return createDisputes({
        clock: new FakeClock(new Date()),
        repo,
        store: (state.disputeStore ??= new InMemoryDisputeStore(repo)),
        photos: new InMemoryPhotoStore(),
      });
    },
  };
});

async function loadRoute() {
  vi.resetModules();
  const route = await import("./operator.jobs.$jobId.ledger");
  const { commitLogin } = await import("../auth/session.server");
  return { route, commitLogin };
}

function loaderArgs(
  jobId: string,
  headers: Record<string, string> = {},
  url?: string,
): Route.LoaderArgs {
  return {
    request: new Request(url ?? `http://x/operator/jobs/${jobId}/ledger`, {
      headers,
    }),
    params: { jobId },
    context: {},
  } as Route.LoaderArgs;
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

/** 建一个 Operator 账号（权限按入参；不传即未设权限的脏值场景）。 */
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

/** 建一张 Job 并写入一整套分录（收款 + 服务费 + 验收付工人 + 退款）。 */
async function seedJobWithEntries() {
  const repo = state.repo!;
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  const job = await repo.saveJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Trim the hedge", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
  await repo.appendLedgerEntry({
    at: new Date("2027-01-01T01:00:00Z"),
    from: "REQUESTER:requester-1",
    to: `SECURED:${job.id}`,
    amount: 14400,
    jobId: job.id,
    memo: "Secured Amount",
  });
  await repo.appendLedgerEntry({
    at: new Date("2027-01-01T01:00:01Z"),
    from: "REQUESTER:requester-1",
    to: "FEE",
    amount: 2400,
    jobId: job.id,
    memo: "Service Fee",
  });
  await repo.appendLedgerEntry({
    at: new Date("2027-01-03T01:00:00Z"),
    from: `SECURED:${job.id}`,
    to: "PAYABLE:worker-1",
    amount: 9000,
    jobId: job.id,
    memo: "Acceptance",
  });
  await repo.appendLedgerEntry({
    at: new Date("2027-01-04T01:00:00Z"),
    from: `SECURED:${job.id}`,
    to: "REQUESTER:requester-1",
    amount: 5400,
    jobId: job.id,
    memo: "Refund",
  });
  return job;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
  // Dispute store 绑着旧 repo：随 repo 一起重建。
  state.disputeStore = undefined;
});

describe("/operator/jobs/:jobId/ledger loader：权限门禁", () => {
  it("未登录：302 到 /login?redirectTo=<本页>", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();

    const caught = await catchThrown(() => route.loader(loaderArgs(job.id)));

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/login?redirectTo=${encodeURIComponent(`/operator/jobs/${job.id}/ledger`)}`,
    );
  });

  // 单页路由的 .data 请求与页面请求走同一个 loader，未登录也要跳登录页。
  it("未登录用 .data 请求：302 到登录页", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();

    const caught = await catchThrown(() =>
      route.loader(
        loaderArgs(job.id, {}, `http://x/operator/jobs/${job.id}/ledger.data`),
      ),
    );

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?redirectTo=/);
  });

  it("general Operator：403（财务门禁，ADR 0006）", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(job.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("未设权限的 Operator：403（脏权限值按最小权限处理）", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const cookie = await createOperator("operator-none", "+64219941099");

    const caught = await catchThrown(() =>
      route.loader(loaderArgs(job.id, { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("general Operator 用 .data 请求：同样 403", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const cookie = await createOperator(
      "operator-2",
      "+64210000005",
      "general",
    );

    const caught = await catchThrown(() =>
      route.loader(
        loaderArgs(
          job.id,
          { Cookie: cookie },
          `http://x/operator/jobs/${job.id}/ledger.data`,
        ),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
  });

  it("Worker / Requester：页面与 .data 都 403，响应里没有姓名（#1031）", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    await state.repo!.updateUserDisplayName("requester-1", "保密姓名甲");
    const workerCookie = await createUserAndLogin(
      "worker-1",
      "+64210000002",
      "worker",
    );
    const requesterCookie = await createUserAndLogin(
      "requester-2",
      "+64210000009",
      "requester",
    );

    for (const cookie of [workerCookie, requesterCookie]) {
      for (const url of [
        undefined,
        `http://x/operator/jobs/${job.id}/ledger.data`,
      ]) {
        const caught = await catchThrown(() =>
          route.loader(loaderArgs(job.id, { Cookie: cookie }, url)),
        );

        expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
        expect(JSON.stringify(caught)).not.toContain("保密姓名甲");
      }
    }
  });

  it("finance Operator：放行，行与合计都下发", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.jobTitle).toBe("Garden tidy-up");
    expect(data.rows.map((row) => row.typeKey)).toEqual([
      "securedAmount",
      "serviceFee",
      "acceptance",
      "refund",
    ]);
    // 合计与分录加总一致（验收标准 1）；收款合计 = Secured Amount 14400
    // + Service Fee 2400（发单方实付三项之和）。夹具没有支付手续费分录，
    // 为 0。#3427：退款 5400 还没派发（无网关记录），已退 0、进待派发。
    expect(data.totals).toEqual({
      collectedCents: 16800,
      refundedCents: 0,
      refundFailedCents: 0,
      refundShortfallCents: 0,
      refundedOutsidePlatformCents: 0,
      refundProcessingCents: 5400,
      refundDispatchedCents: 0,
      paidToWorkerCents: 9000,
      serviceFeeCents: 2400,
      paymentFeeCents: 0,
    });
    // 退款行有待派发的网关状态（没有网关记录 → 待派发）。
    expect(data.rows[3]!.refund).toMatchObject({
      state: "awaitingDispatch",
      processingCents: 5400,
    });
    // 验收行还没进批次 → 待打款。
    expect(data.rows[2]!.payout).toEqual({ state: "awaitingBatch" });
  });

  it("不存在的 Job id：404", async () => {
    const { route } = await loadRoute();
    await seedJobWithEntries();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const caught = await catchThrown(() =>
      route.loader(loaderArgs("no-such-job", { Cookie: cookie })),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  // 验收标准 2：账户只显示种类不显示 id——页面与 .data 的下发内容里
  // 都不得出现账户原文（前缀 + 用户 id）。
  it("finance 用 .data 请求：下发内容里没有账户原文（REQUESTER:/SECURED:/PAYABLE:）", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(
      loaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/operator/jobs/${job.id}/ledger.data`,
      ),
    );
    const serialized = JSON.stringify(data);

    expect(serialized).not.toContain("REQUESTER:");
    expect(serialized).not.toContain("SECURED:");
    expect(serialized).not.toContain("PAYABLE:");
    // 用户 id 本身也不出现（REQUESTER:requester-1 / PAYABLE:worker-1 的 id）。
    expect(serialized).not.toContain("requester-1");
    expect(serialized).not.toContain("worker-1");
    // 种类键照常下发，页面有东西可渲染。
    expect(data.rows.map((row) => row.fromKind)).toEqual([
      "requester",
      "requester",
      "secured",
      "secured",
    ]);
  });

  // 质保分录的 memo 拼了 workerId / operatorId / claim id（app/core/
  // warranty-claim.ts）：映射成类型键，原文与 id 都不下发（验收标准 2）。
  it("finance 用 .data 请求：质保分录的 memo 原文（workerId / operatorId）不下发", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    await state.repo!.appendLedgerEntry({
      at: new Date("2027-01-05T01:00:00Z"),
      from: "GUARANTEE",
      to: "PAYABLE:worker-77",
      amount: 6000,
      jobId: job.id,
      memo: "Repair fee payout for warranty claim claim-5 to worker worker-77",
    });
    await state.repo!.appendLedgerEntry({
      at: new Date("2027-01-05T02:00:00Z"),
      from: "GUARANTEE",
      to: "REQUESTER:requester-1",
      amount: 3000,
      jobId: job.id,
      // 存量格式（R5-19 之前）：memo 带「 by operator 」，仍要按前缀归
      // 类并把 id 抹掉
      memo: "Guarantee payout for warranty claim claim-5 by operator operator-88",
    });
    await state.repo!.appendLedgerEntry({
      at: new Date("2027-01-05T03:00:00Z"),
      from: "GUARANTEE",
      to: "REQUESTER:requester-1",
      amount: 2000,
      jobId: job.id,
      // 新格式（R5-19 起）：不带「 by operator 」，同样归 Guarantee 类
      memo: "Guarantee payout for warranty claim claim-5",
    });
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(
      loaderArgs(
        job.id,
        { Cookie: cookie },
        `http://x/operator/jobs/${job.id}/ledger.data`,
      ),
    );
    const serialized = JSON.stringify(data);

    expect(serialized).not.toContain("worker-77");
    expect(serialized).not.toContain("operator-88");
    expect(serialized).not.toContain("claim-5");
    expect(data.rows.slice(-3).map((row) => row.typeKey)).toEqual([
      "warrantyRepairFee",
      "warrantyGuarantee",
      "warrantyGuarantee",
    ]);
  });
});

// failed / canceled 的网关退款（未作废）在运营资金流水页单独下发
// 「退款失败」状态（#2999），金额不计入已退 / 待派发；原路径与拆分路径
// 一致。记录经 recordGatewayRefund / recordGatewayRefundPart 写入，状态
// 由 recordGatewayRefundEvent 的事件行给出（读侧按退款号填 gatewayStatus）。
describe("/operator/jobs/:jobId/ledger loader：退款失败（#2999）", () => {
  /** 夹具退款分录（seedJobWithEntries 的最后一条，Refund 5400）的 id。 */
  async function refundEntryId(jobId: string): Promise<string> {
    const entries = await state.repo!.listLedgerEntries();
    const entry = entries.find(
      (candidate) => candidate.jobId === jobId && candidate.memo === "Refund",
    );
    expect(entry).toBeDefined();
    return entry!.id;
  }

  it("原路径 failed：下发 failed，金额全进 failedCents", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const repo = state.repo!;
    const entryId = await refundEntryId(job.id);
    await repo.recordGatewayRefund({
      ledgerEntryId: entryId,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: 5400,
      reference: "re_fail_1",
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_fail_1",
      paymentIntentId: "pi_1",
      amount: 5400,
      origin: "platform",
      status: "failed",
      at: new Date("2027-01-04T02:00:00Z"),
    });
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.rows[3]!.refund).toEqual({
      state: "failed",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 5400,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
    // 退款失败不计入已退 / 待派发两格，合计同口径（LEDG-005）：已退
    // 不含失败金额，单列失败合计。
    expect(data.totals.refundedCents).toBe(0);
    expect(data.totals.refundFailedCents).toBe(5400);
  });

  it("原路径 failed 作废后重新派发成功：作废记录不显示，下发已退", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const repo = state.repo!;
    const entryId = await refundEntryId(job.id);
    const base = {
      ledgerEntryId: entryId,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: 5400,
    };
    const event = {
      paymentIntentId: "pi_1",
      amount: 5400,
      origin: "platform" as const,
    };
    await repo.recordGatewayRefund({ ...base, reference: "re_fail_v" });
    await repo.recordGatewayRefundEvent({
      ...event,
      refundId: "re_fail_v",
      status: "failed",
      at: new Date("2027-01-04T02:00:00Z"),
    });
    const voidAt = new Date("2027-01-04T03:00:00Z");
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entryId,
        refundId: "re_fail_v",
        operatorId: "operator-1",
        reason: "重新派发",
        at: voidAt,
      }),
    ).toBe(true);
    await repo.recordGatewayRefund({ ...base, reference: "re_ok_v" });
    await repo.recordGatewayRefundEvent({
      ...event,
      refundId: "re_ok_v",
      status: "succeeded",
      at: new Date("2027-01-04T04:00:00Z"),
    });
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.rows[3]!.refund).toEqual({
      state: "refunded",
      refundedCents: 5400,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });

  it("拆分路径一成一败：下发 failed，已退与 failedCents 分开", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const repo = state.repo!;
    const entryId = await refundEntryId(job.id);
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entryId,
      jobId: job.id,
      paymentIntentId: "pi_1",
      amount: 2700,
      reference: "re_part_ok",
      createdAt: new Date("2027-01-04T02:00:00Z"),
    });
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entryId,
      jobId: job.id,
      paymentIntentId: "pi_2",
      amount: 2700,
      reference: "re_part_bad",
      createdAt: new Date("2027-01-04T02:01:00Z"),
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_part_ok",
      paymentIntentId: "pi_1",
      amount: 2700,
      origin: "platform",
      status: "succeeded",
      at: new Date("2027-01-04T03:00:00Z"),
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_part_bad",
      paymentIntentId: "pi_2",
      amount: 2700,
      origin: "platform",
      status: "failed",
      at: new Date("2027-01-04T03:01:00Z"),
    });
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.rows[3]!.refund).toEqual({
      state: "failed",
      refundedCents: 2700,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 2700,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
  });
});

// 已登记线下转账的 Guarantee 赔付分录（#3058）：下发 offlineTransfer 状态
// 与登记金额（= 登记时 failed / canceled 合计），Totals 计入已退、失败
// 合计不含它；登记经 repo.recordGuaranteeOfflineTransfer 直写（登记 CLI /
// 页面在 #3057，还没有）。loader 按 Job 一次查出本 Job 的登记（查库次数
// 不随全平台登记条数增长，#1101），别的 Job 的登记不混进来；登记的
// bankReference / note / operatorId 不下发。
describe("/operator/jobs/:jobId/ledger loader：线下转账登记（#3058）", () => {
  /** 给 job 追加一条 Guarantee 赔付分录，返回分录 id。 */
  async function seedGuaranteeEntry(
    job: { id: string },
    amount: number,
    claimId: string,
  ): Promise<string> {
    const entry = await state.repo!.appendLedgerEntry({
      at: new Date("2027-01-05T01:00:00Z"),
      from: "GUARANTEE",
      to: "REQUESTER:requester-1",
      amount,
      jobId: job.id,
      memo: `Guarantee payout for warranty claim ${claimId}`,
    });
    return entry.id;
  }

  /** 分录的网关原路径退款 failed。 */
  async function seedFailedGatewayRefund(entryId: string, jobId: string) {
    const repo = state.repo!;
    await repo.recordGatewayRefund({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: "pi_g",
      amount: 2000,
      reference: "re_g_failed",
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_g_failed",
      paymentIntentId: "pi_g",
      amount: 2000,
      origin: "platform",
      status: "failed",
      at: new Date("2027-01-05T02:00:00Z"),
    });
  }

  it("登记后下发 offlineTransfer 与登记金额，Totals 计入已退；一次查询、别的 Job 的登记不混入", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const repo = state.repo!;
    const entryId = await seedGuaranteeEntry(job, 2000, "claim-6");
    await seedFailedGatewayRefund(entryId, job.id);
    expect(
      await repo.recordGuaranteeOfflineTransfer({
        ledgerEntryId: entryId,
        jobId: job.id,
        amount: 2000,
        transferDate: "2027-01-06",
        bankReference: "BK-99",
        note: "note-x",
        operatorId: "operator-77",
        at: new Date("2027-01-06T01:00:00Z"),
      }),
    ).toBe("recorded");
    // 别的 Job 也登记一笔：本 Job 的读数不能带上它。
    const otherJob = await repo.saveJob({
      requesterId: "requester-1",
      title: "Fence repair",
      description: { text: "Fix the fence", lang: "en" },
      price: 8000,
      timeWindow: {
        start: new Date("2027-01-09T20:00:00Z"),
        end: new Date("2027-01-09T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    const otherEntryId = await seedGuaranteeEntry(otherJob, 1000, "claim-9");
    await seedFailedGatewayRefund(otherEntryId, otherJob.id);
    await repo.recordGuaranteeOfflineTransfer({
      ledgerEntryId: otherEntryId,
      jobId: otherJob.id,
      amount: 1000,
      transferDate: "2027-01-06",
      bankReference: "BK-88",
      note: "note-other",
      operatorId: "operator-77",
      at: new Date("2027-01-06T02:00:00Z"),
    });
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    const spy = vi.spyOn(repo, "listGuaranteeOfflineTransfers");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // 查库一次、按本 Job 查（查询次数不随全平台登记条数增长）。
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith([job.id]);
    // Guarantee 分录行：offlineTransfer 状态，登记金额在 offlineTransferCents。
    const guaranteeRow = data.rows.find((row) => row.id === entryId)!;
    expect(guaranteeRow.refund).toEqual({
      state: "offlineTransfer",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 0,
      offlineTransferCents: 2000,
      dispatchedCents: 0,
    });
    // 合计（LEDG-005、#3427）：Guarantee 2000（已登记）进退款合计；
    // Refund 5400 无网关记录，进待派发、不计入已退；登记那笔不再进失败
    // 合计，别的 Job 的 1000 也不混入。
    expect(data.totals.refundedCents).toBe(2000);
    expect(data.totals.refundProcessingCents).toBe(5400);
    expect(data.totals.refundFailedCents).toBe(0);
    // 登记的参考号、备注、登记人 id 不下发。
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("BK-99");
    expect(serialized).not.toContain("note-x");
    expect(serialized).not.toContain("operator-77");
    expect(serialized).not.toContain("BK-88");
    expect(serialized).not.toContain("note-other");
  });

  it("未登记的失败 Guarantee 退款仍是 failed、不计入已退（#2975 方案 A 不变）", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const repo = state.repo!;
    const entryId = await seedGuaranteeEntry(job, 2000, "claim-7");
    await seedFailedGatewayRefund(entryId, job.id);
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    const guaranteeRow = data.rows.find((row) => row.id === entryId)!;
    expect(guaranteeRow.refund).toEqual({
      state: "failed",
      refundedCents: 0,
      processingCents: 0,
      notAutoRefundedCents: 0,
      failedCents: 2000,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
    // #3427：Refund 5400 无网关记录进待派发，已退 0。
    expect(data.totals.refundedCents).toBe(0);
    expect(data.totals.refundProcessingCents).toBe(5400);
    expect(data.totals.refundFailedCents).toBe(2000);
  });
});

/** 建一张先付款再价格补付到账的单：首付三笔 + 补付三笔，补付分录的
 *  at 与 Top-up 生效时写下的 appliedAt（当时也写进 updatedAt）是同一枚
 *  时间（照生产 confirmTopUp 的写法，app/core/marketplace/jobs.ts）。
 *  连 Top-up 和生效时刻一起返回，供「生效后再退满」的用例接着改状态。 */
async function seedJobWithPriceTopUp() {
  const repo = state.repo!;
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  const job = await repo.saveJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Trim the hedge", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
  await repo.appendLedgerEntry({
    at: new Date("2027-01-01T01:00:00Z"),
    from: "REQUESTER:requester-1",
    to: `SECURED:${job.id}`,
    amount: 12000,
    jobId: job.id,
    memo: "Secured Amount",
  });
  await repo.appendLedgerEntry({
    at: new Date("2027-01-01T01:00:01Z"),
    from: "REQUESTER:requester-1",
    to: "FEE",
    amount: 600,
    jobId: job.id,
    memo: "Service Fee",
  });
  await repo.appendLedgerEntry({
    at: new Date("2027-01-01T01:00:02Z"),
    from: "REQUESTER:requester-1",
    to: "PAYMENT_FEE",
    amount: 370,
    jobId: job.id,
    memo: "Payment Fee",
  });
  const appliedAt = new Date("2027-01-02T01:00:00Z");
  const topUp = await repo.savePendingTopUp({
    jobId: job.id,
    kind: "price_change",
    newPrice: 15000,
    amount: 3000,
    fee: 600,
    paymentFee: 37,
  });
  const changed = await repo.applyTopUpPriceChange(
    topUp.id,
    { status: "open", price: 12000 },
    [
      {
        at: appliedAt,
        from: "REQUESTER:requester-1",
        to: `SECURED:${job.id}`,
        amount: 3000,
        jobId: job.id,
        memo: "Secured Amount",
      },
      {
        at: appliedAt,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: 600,
        jobId: job.id,
        memo: "Service Fee",
      },
      {
        at: appliedAt,
        from: "REQUESTER:requester-1",
        to: "PAYMENT_FEE",
        amount: 37,
        jobId: job.id,
        memo: "Payment Fee",
      },
    ],
    appliedAt,
  );
  if (changed === undefined) {
    throw new Error("夹具前提不成立：Top-up 没有生效");
  }
  return { job, topUp, appliedAt };
}

describe("/operator/jobs/:jobId/ledger loader：价格补付行（#3499）", () => {
  it("finance Operator：补付三行下发 topUp=true，首付三行 false", async () => {
    const { route } = await loadRoute();
    const { job } = await seedJobWithPriceTopUp();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // 六行按时间正序：首付三行（收款 / 服务费 / 手续费）+ 补付三行，
    // memo 完全相同，只有 topUp 区分。
    expect(data.rows.map((row) => row.typeKey)).toEqual([
      "securedAmount",
      "serviceFee",
      "paymentFee",
      "securedAmount",
      "serviceFee",
      "paymentFee",
    ]);
    expect(data.rows.map((row) => row.topUp)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
  });

  // 生效后退满（#3781 / #3782 把补付标成 refunded）：运营看到的补付行
  // 要和 applied 时一模一样。markTopUpRefunded 把 updatedAt 改成当前
  // 时间、appliedAt 原样保留——按 status = applied 或 updatedAt 认补付行
  // 的话，退满后这三行会从「补付」变回首付。
  it("生效后退满（refunded）的 price_change 补付：补付三行仍在、金额不变、topUp=true，行时间等于 appliedAt（#3780）", async () => {
    const { route } = await loadRoute();
    const repo = state.repo!;
    const { job, topUp, appliedAt } = await seedJobWithPriceTopUp();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    const whileApplied = await route.loader(
      loaderArgs(job.id, { Cookie: cookie }),
    );
    expect((await repo.getTopUp(topUp.id))!.status).toBe("applied");

    expect(await repo.markTopUpRefunded(topUp.id, "re_topup_1")).toBe(true);

    // 前提：状态已是 refunded，updatedAt 被改成当前时间（不再是生效
    // 时刻），appliedAt 没动。下面的断言分的就是「读 updatedAt / 只认
    // applied」与「读 appliedAt / 认已生效」两种口径。
    expect(await repo.getTopUp(topUp.id)).toMatchObject({
      status: "refunded",
      appliedAt,
    });
    expect(
      (await repo.getTopUp(topUp.id))!.updatedAt.getTime(),
    ).not.toBe(appliedAt.getTime());

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // 整份下发一致：行、时间串、金额、补付标记、合计都没有因为退满而变。
    expect(data).toEqual(whileApplied);
    // 再点名锁验收标准的三样：补付三行仍在、金额不变、行时间是生效
    // 时刻 appliedAt（服务端拼成展示串，按下发的语言比对）。
    const topUpRows = data.rows.filter((row) => row.topUp);
    expect(topUpRows).toHaveLength(3);
    expect(topUpRows.map((row) => row.amountCents)).toEqual([3000, 600, 37]);
    expect(topUpRows.map((row) => row.typeKey)).toEqual([
      "securedAmount",
      "serviceFee",
      "paymentFee",
    ]);
    expect(topUpRows.map((row) => row.atText)).toEqual([
      formatDateTime(appliedAt, data.lang),
      formatDateTime(appliedAt, data.lang),
      formatDateTime(appliedAt, data.lang),
    ]);
  });

  it("没生效过的 Top-up（pending、未生效就退回的 refunded、kind=variation）：updatedAt 即使与分录 at 相同也不标（loader 只收已生效的 price_change）", async () => {
    const { route } = await loadRoute();
    const repo = state.repo!;
    // 只建首付（没有已生效的补付）：没生效过的 Top-up 没有 appliedAt，
    // updatedAt 不是生效时刻；各造一笔 at 恰好等于它 updatedAt 的分录，
    // 验证不因时间巧合被标成补付。未生效就退回的 refunded（#3780）与
    // 「生效后退满」状态相同、只差 appliedAt 为空，只看状态列表或拿
    // updatedAt 顶替 appliedAt 都会把它误标。variation Top-up（#3523 不在
    // 本票范围）同样不收。
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title: "Garden tidy-up",
      description: { text: "Trim the hedge", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    await repo.appendLedgerEntry({
      at: new Date("2027-01-01T01:00:00Z"),
      from: "REQUESTER:requester-1",
      to: `SECURED:${job.id}`,
      amount: 12000,
      jobId: job.id,
      memo: "Secured Amount",
    });
    // 未生效就退回：pending 直接转 refunded（钱原路退回，没经过 applied）。
    const neverApplied = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: 15000,
      amount: 3000,
      fee: 600,
      paymentFee: 37,
    });
    expect(await repo.markTopUpRefunded(neverApplied.id, "re_never_applied")).toBe(
      true,
    );
    // 前提：状态已是 refunded（updatedAt 被改成当前时间），没有生效时刻。
    const neverAppliedNow = (await repo.getTopUp(neverApplied.id))!;
    expect(neverAppliedNow.status).toBe("refunded");
    expect(neverAppliedNow.appliedAt).toBeUndefined();
    await repo.appendLedgerEntry({
      at: neverAppliedNow.updatedAt,
      from: "REQUESTER:requester-1",
      to: `SECURED:${job.id}`,
      amount: 3000,
      jobId: job.id,
      memo: "Secured Amount",
    });
    const pending = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: 16000,
      amount: 1000,
      fee: 200,
      paymentFee: 15,
    });
    await repo.appendLedgerEntry({
      at: pending.updatedAt,
      from: "REQUESTER:requester-1",
      to: `SECURED:${job.id}`,
      amount: 1000,
      jobId: job.id,
      memo: "Secured Amount",
    });
    const variation = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "variation",
      assignmentId: "assignment-1",
      variationIndex: 0,
      amount: 500,
      fee: 100,
      paymentFee: 8,
    });
    await repo.appendLedgerEntry({
      at: variation.updatedAt,
      from: "REQUESTER:requester-1",
      to: "FEE",
      amount: 100,
      jobId: job.id,
      memo: "Service Fee",
    });
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // 前提：首付与三笔巧合分录都在（loader 漏掉 kind 过滤、只按状态列表
    // 认生效、或把这几枚 updatedAt 也收进集合时，下面的断言会变红）。
    expect(data.rows).toHaveLength(4);
    expect(data.rows.map((row) => row.topUp)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});

// #3572：账本改按单读。整表读 listLedgerEntries 在 loader 里 stub 成抛错
// ——再调用就直接失败，比断言计数更早暴露；listLedgerEntriesForJob 恰好
// 1 次、参数是本 Job；加 100 条别的 Job 的分录前后整份下发一致（查库
// 次数不随全表分录数增长，写法照 operator/job-detail.test.ts 的 #3539）。
describe("/operator/jobs/:jobId/ledger loader：按单读账本（#3572）", () => {
  it("查库次数不随全表分录数增长：加 100 条别的 Job 的分录前后整份下发一致；listLedgerEntries 0 次、listLedgerEntriesForJob 恰好 1 次且只传本 Job", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const repo = state.repo!;
    vi.spyOn(repo, "listLedgerEntries").mockImplementation(async () => {
      throw new Error("loader 不该整表读账本（#3572）");
    });
    const forJobSpy = vi.spyOn(repo, "listLedgerEntriesForJob");
    const counted = countingProxy(repo);
    state.repo = counted.proxy;
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    const run = async () => {
      counted.reset();
      return route.loader(
        loaderArgs(
          job.id,
          { Cookie: cookie },
          `http://x/operator/jobs/${job.id}/ledger.data`,
        ),
      );
    };

    const first = await run();
    const few = { ...counted.calls };
    expect(few.listLedgerEntries).toBeUndefined();
    expect(few.listLedgerEntriesForJob).toBe(1);
    expect(forJobSpy).toHaveBeenCalledTimes(1);
    expect(forJobSpy.mock.calls[0]![0]).toBe(job.id);

    // 100 条别的 Job 的分录：noise 单不走页面流程，直接仓库层写账。
    for (const i of Array.from({ length: 100 }, (_, k) => k)) {
      await repo.appendLedgerEntry({
        at: new Date(Date.UTC(2027, 0, 2, 0, 0, i)),
        from: "REQUESTER:noise-requester",
        to: "SECURED:noise-job",
        amount: 1000,
        jobId: `noise-job-${i}`,
        memo: "noise",
      });
    }

    const second = await run();
    // 下发不变：整份 loader 返回值与加噪声前一致。
    expect(second).toEqual(first);
    const many = { ...counted.calls };
    expect(many).toEqual(few);
    // 两轮各一次，传入的 jobId 都是本 Job。
    expect(forJobSpy).toHaveBeenCalledTimes(2);
    expect(forJobSpy.mock.calls[1]![0]).toBe(job.id);
  });
});

// #3661（LEDG-022）+ #3716：差额已被网关外退回事件抵扣的部分，loader 在
// 内存里从已整表读出的网关事件汇总（不新增查询），经 jobLedgerRows 记进
// 行上的展示字段 refundedOutsideGatewayCents；合计里这笔从 Refund
// shortfall 移进 refundedOutsidePlatformCents（#3716）。
describe("/operator/jobs/:jobId/ledger loader：网关外退回抵扣差额（#3661）", () => {
  it("差额全部被网关外退回时行带 refundedOutsideGatewayCents，合计移进 Refunded outside platform；事件整表只读一次", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const repo = state.repo!;
    // 给 seed 的 5400 退款分录补网关记录：退了 2700、差额 2700，在 pi 上。
    const refundEntry = (await repo.listLedgerEntriesForJob(job.id)).find(
      (entry) => entry.memo === "Refund",
    )!;
    const pi = `pi_${job.id}`;
    await repo.recordGatewayRefund({
      ledgerEntryId: refundEntry.id,
      jobId: job.id,
      paymentIntentId: pi,
      amount: 2700,
      reference: "re_pf_loader",
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: refundEntry.id,
      jobId: job.id,
      paymentIntentId: pi,
      entryAmount: 5400,
      refundedAmount: 2700,
      shortfall: 2700,
    });
    // 网关外退回 2700（外部回调）：差额被全额抵扣。
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_loader",
      paymentIntentId: pi,
      amount: 2700,
      origin: "external",
      status: "succeeded",
      at: new Date("2027-01-05T03:00:00Z"),
    });
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    const eventsSpy = vi.spyOn(repo, "listGatewayRefundEvents");

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    // 不新增查询：事件本来整表读一次（:70 已有），仍是 1 次。
    expect(eventsSpy).toHaveBeenCalledTimes(1);
    const refundRow = data.rows.find((row) => row.id === refundEntry.id)!;
    expect(refundRow.refund).toEqual({
      state: "shortfall",
      refundedCents: 2700,
      processingCents: 0,
      notAutoRefundedCents: 2700,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
      refundedOutsideGatewayCents: 2700,
    });
    // 合计（#3716）：抵扣的 2700 从「未自动退回」移进网关外已退。
    expect(data.totals.refundedOutsidePlatformCents).toBe(2700);
    expect(data.totals.refundShortfallCents).toBe(0);
    expect(data.totals.refundedCents).toBe(2700);
  });

  it("网关外事件还没成功（pending）时不抵扣，行不带展示字段", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const repo = state.repo!;
    const refundEntry = (await repo.listLedgerEntriesForJob(job.id)).find(
      (entry) => entry.memo === "Refund",
    )!;
    const pi = `pi_p_${job.id}`;
    await repo.recordGatewayRefund({
      ledgerEntryId: refundEntry.id,
      jobId: job.id,
      paymentIntentId: pi,
      amount: 2700,
      reference: "re_pf_pending",
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: refundEntry.id,
      jobId: job.id,
      paymentIntentId: pi,
      entryAmount: 5400,
      refundedAmount: 2700,
      shortfall: 2700,
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_pending",
      paymentIntentId: pi,
      amount: 2700,
      origin: "external",
      status: "pending",
      at: new Date("2027-01-05T04:00:00Z"),
    });
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    const refundRow = data.rows.find((row) => row.id === refundEntry.id)!;
    expect(refundRow.refund).toEqual({
      state: "shortfall",
      refundedCents: 2700,
      processingCents: 0,
      notAutoRefundedCents: 2700,
      failedCents: 0,
      offlineTransferCents: 0,
      dispatchedCents: 0,
    });
    // 不抵扣时合计也照旧：差额留在「未自动退回」、网关外已退为 0。
    expect(data.totals.refundShortfallCents).toBe(2700);
    expect(data.totals.refundedOutsidePlatformCents).toBe(0);
  });

  it("查库次数不随全表 Job 数增长：加别的 Job（各带网关外事件）前后整份下发一致，网关事件表仍只读一次", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const repo = state.repo!;
    // 本单先造好抵扣场景（与上面全额抵扣同一套口径）。
    const refundEntry = (await repo.listLedgerEntriesForJob(job.id)).find(
      (entry) => entry.memo === "Refund",
    )!;
    const pi = `pi_q_${job.id}`;
    await repo.recordGatewayRefund({
      ledgerEntryId: refundEntry.id,
      jobId: job.id,
      paymentIntentId: pi,
      amount: 2700,
      reference: "re_pf_count",
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: refundEntry.id,
      jobId: job.id,
      paymentIntentId: pi,
      entryAmount: 5400,
      refundedAmount: 2700,
      shortfall: 2700,
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_count",
      paymentIntentId: pi,
      amount: 2700,
      origin: "external",
      status: "succeeded",
      at: new Date("2027-01-05T05:00:00Z"),
    });

    const counted = countingProxy(repo);
    state.repo = counted.proxy;
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );
    const eventsSpy = vi.spyOn(repo, "listGatewayRefundEvents");
    const run = async () => {
      counted.reset();
      return route.loader(
        loaderArgs(
          job.id,
          { Cookie: cookie },
          `http://x/operator/jobs/${job.id}/ledger.data`,
        ),
      );
    };

    const first = await run();
    const few = { ...counted.calls };

    // 10 张别的 Job：各自的分录、差额与网关外事件（PI 都不在本单差额上，
    // 事件表会变大但额度按 PI 隔离）。
    await repo.createUser({
      id: "noise-requester",
      phone: "+64210000009",
      role: "requester",
    });
    for (const i of Array.from({ length: 10 }, (_, k) => k)) {
      const noiseJob = await repo.saveJob({
        requesterId: "noise-requester",
        title: `Noise job ${i}`,
        description: { text: "noise", lang: "en" },
        price: 1000,
        timeWindow: {
          start: new Date("2027-01-08T20:00:00Z"),
          end: new Date("2027-01-08T22:00:00Z"),
        },
        status: "open",
        publishedAt: new Date("2027-01-01T00:00:00Z"),
      });
      await repo.appendLedgerEntry({
        at: new Date(Date.UTC(2027, 0, 2, 0, 0, i)),
        from: "REQUESTER:noise-requester",
        to: `SECURED:${noiseJob.id}`,
        amount: 1000,
        jobId: noiseJob.id,
        memo: "Secured Amount",
      });
      await repo.recordGatewayRefundShortfall({
        ledgerEntryId: `noise-entry-${i}`,
        jobId: noiseJob.id,
        paymentIntentId: `pi_noise_${i}`,
        entryAmount: 1000,
        refundedAmount: 0,
        shortfall: 1000,
      });
      await repo.recordGatewayRefundEvent({
        refundId: `re_ext_noise_${i}`,
        paymentIntentId: `pi_noise_${i}`,
        amount: 500,
        origin: "external",
        status: "succeeded",
        at: new Date(Date.UTC(2027, 0, 3, 0, 0, i)),
      });
    }

    const second = await run();
    // 下发不变：整份 loader 返回值与加噪声 Job 前一致（别单的差额、事件
    // 不串进本单的合计）。
    expect(second).toEqual(first);
    const many = { ...counted.calls };
    expect(many).toEqual(few);
    // 网关事件表整表仍只读一次：两轮各恰好一次。
    expect(eventsSpy).toHaveBeenCalledTimes(2);
  });
});

describe("/operator/jobs/:jobId/ledger loader：企业单下发企业名（LEDG-013）", () => {
  /** 造一张 Organization 名下、带首付分录的 Job（ADR 0007：requesterId
   *  是 orgId、publishedBy 记发布 Member）。 */
  async function seedOrgJobWithEntries() {
    const repo = state.repo!;
    await repo.createUser({
      id: "requester-1",
      phone: "+64210000001",
      role: "requester",
    });
    const org = await repo.createOrganizationWithAdmin(
      { name: "Demo Organization Ltd", nzbn: "9429035681001", createdAt: new Date("2027-01-01T00:00:00Z") },
      "requester-1",
    );
    const job = await repo.saveJob({
      requesterId: org.id,
      publishedBy: "requester-1",
      title: "Org garden tidy-up",
      description: { text: "Trim the hedge", lang: "en" },
      price: 12000,
      timeWindow: {
        start: new Date("2027-01-08T20:00:00Z"),
        end: new Date("2027-01-08T22:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2027-01-01T00:00:00Z"),
    });
    await repo.appendLedgerEntry({
      at: new Date("2027-01-01T01:00:00Z"),
      from: `REQUESTER:${org.id}`,
      to: `SECURED:${job.id}`,
      amount: 14400,
      jobId: job.id,
      memo: "Secured Amount",
    });
    return job;
  }

  it("Organization 名下的 Job：下发 organizationName，行仍是 requester 侧的普通种类", async () => {
    const { route } = await loadRoute();
    const job = await seedOrgJobWithEntries();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.organizationName).toBe("Demo Organization Ltd");
    // 只加企业名，行结构不变：首付行的 fromKind / toKind 仍是种类值，
    // 账户原文（REQUESTER:<orgId>）不下发。
    expect(data.rows[0]!.fromKind).toBe("requester");
    expect(data.rows[0]!.toKind).toBe("secured");
    expect(JSON.stringify(data)).not.toContain("REQUESTER:");
  });

  it("个人单：不下发 organizationName", async () => {
    const { route } = await loadRoute();
    const job = await seedJobWithEntries();
    const cookie = await createOperator(
      "operator-1",
      "+64210000004",
      "finance",
    );

    const data = await route.loader(loaderArgs(job.id, { Cookie: cookie }));

    expect(data.organizationName).toBeUndefined();
  });
});
