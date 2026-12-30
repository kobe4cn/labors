// loadRequesterJobAccess（#767 拆 2）的归属门规则：本人放行；Organization
// 名下的单实时查成员关系，admin / member 都放行并带 onBehalfOf；非成员、
// 被移出的 Member、别人的个人单（requesterId 不是合法 orgId）、不存在的
// id 一律 undefined（调用方据此抛与「不存在」同一个 404，ADR 0007）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryRepository } from "../core/fakes";
import { countingProxy } from "../test/counting-proxy";
import { loadRequesterJobAccess } from "./job-access";

const TIME_WINDOW = {
  start: new Date("2027-01-08T20:00:00Z"),
  end: new Date("2027-01-08T22:00:00Z"),
};

let repo: InMemoryRepository;
let orgId: string;

beforeEach(async () => {
  repo = new InMemoryRepository();
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  await repo.createUser({
    id: "requester-2",
    phone: "+64210000009",
    role: "requester",
  });
  const org = await repo.createOrganizationWithAdmin(
    {
      name: "Acme Ltd",
      nzbn: "1234567890123",
      createdAt: new Date("2027-01-01T00:00:00Z"),
    },
    "requester-1",
  );
  orgId = org.id;
});

/** requester-1 的个人单（12000 分）与 Organization 名下的单（8000 分）。 */
async function seedJobs() {
  const mine = await repo.saveJob({
    requesterId: "requester-1",
    title: "My personal job",
    description: { text: "Mine", lang: "en" },
    price: 12000,
    timeWindow: TIME_WINDOW,
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
  const orgJob = await repo.saveJob({
    requesterId: orgId,
    title: "Org-owned job",
    description: { text: "For members", lang: "en" },
    price: 8000,
    timeWindow: TIME_WINDOW,
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
  return { mine, orgJob };
}

/** 别的 Requester 的个人单：requesterId 是 user id，不是合法 orgId。 */
async function seedOthersPersonalJob() {
  return repo.saveJob({
    requesterId: "requester-2",
    title: "Someone else's job",
    description: { text: "Not yours", lang: "en" },
    price: 9000,
    timeWindow: TIME_WINDOW,
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
}

describe("loadRequesterJobAccess", () => {
  it("本人的单：放行，onBehalfOf 为 undefined，行按本人取", async () => {
    const { mine } = await seedJobs();

    const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, mine.id);

    expect(access).toBeDefined();
    expect(access!.job.id).toBe(mine.id);
    expect(access!.onBehalfOf).toBeUndefined();
    expect(access!.member).toBeUndefined();
    expect(access!.row.title).toBe("My personal job");
    expect(access!.row.jobPriceCents).toBe(12000);
  });

  it("admin：Organization 的单放行，onBehalfOf 是 orgId，行按 Organization 取", async () => {
    const { orgJob } = await seedJobs();

    const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, orgJob.id);

    expect(access).toBeDefined();
    expect(access!.onBehalfOf).toBe(orgId);
    expect(access!.member).toEqual({
      orgId,
      userId: "requester-1",
      role: "admin",
    });
    expect(access!.row.title).toBe("Org-owned job");
    expect(access!.row.jobPriceCents).toBe(8000);
  });

  it("普通 member：同样放行并带 onBehalfOf", async () => {
    const { orgJob } = await seedJobs();
    await repo.addOrganizationMember({
      orgId,
      userId: "requester-2",
      role: "member",
    });

    const access = await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id);

    expect(access).toBeDefined();
    expect(access!.onBehalfOf).toBe(orgId);
    expect(access!.row.id).toBe(orgJob.id);
  });

  it("带上限的 member：带出归属门查到的成员行（含 paymentLimitCents），不多查库（#2351）", async () => {
    const { orgJob } = await seedJobs();
    await repo.addOrganizationMember({
      orgId,
      userId: "requester-2",
      role: "member",
    });
    await repo.setOrganizationMemberPaymentLimit(orgId, "requester-2", 15780);
    const memberSpy = vi.spyOn(repo, "getOrganizationMember");

    const access = await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id);

    expect(access!.member).toEqual({
      orgId,
      userId: "requester-2",
      role: "member",
      paymentLimitCents: 15780,
    });
    expect(memberSpy).toHaveBeenCalledTimes(1);
  });

  it("非成员：undefined（响应可与其余 404 同一处理）", async () => {
    const { orgJob } = await seedJobs();

    const access = await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id);

    expect(access).toBeUndefined();
  });

  it("被移出 Organization 的成员：undefined（成员关系实时查，不缓存）", async () => {
    const { orgJob } = await seedJobs();
    await repo.addOrganizationMember({
      orgId,
      userId: "requester-2",
      role: "member",
    });
    expect(
      await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id),
    ).toBeDefined();

    await repo.removeOrganizationMember(orgId, "requester-2");

    expect(
      await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id),
    ).toBeUndefined();
  });

  it("requesterId 是别人的 user id（不是合法 orgId）：undefined", async () => {
    const theirs = await seedOthersPersonalJob();

    const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, theirs.id);

    expect(access).toBeUndefined();
  });

  it("不存在的 jobId：undefined", async () => {
    await seedJobs();

    expect(
      await loadRequesterJobAccess(repo, { id: "requester-1" }, "nonexistent"),
    ).toBeUndefined();
  });

  // #695 决定 Q1=A（#1411）：待付款、支付失败的单还没记账，行上的两格取
  // 付款记录的 price 和 fee（多查一次 getJobPayment，只查这一张），不显示
  // 账本净额；已记账的状态（open 等）不多查，照旧取 Job 价格与账本。
  describe("待付款 / 支付失败的单金额取付款记录（#695 Q1=A）", () => {
    const PRICE = 50_000;
    const FEE = 2_500;

    /** 走待付款流程落一张单（status = pendingPayment）。Job 自己的 price
     *  故意与付款记录不同：行上的金额取自哪一边，断言一目了然。 */
    async function saveUnpaidJob(requesterId: string) {
      return repo.saveJobAwaitingPayment(
        {
          requesterId,
          title: "Fence painting",
          description: { text: "Pay first", lang: "en" },
          price: 1_000,
          timeWindow: TIME_WINDOW,
          status: "open",
          publishedAt: new Date("2027-01-04T00:00:00Z"),
        },
        { price: PRICE, fee: FEE },
      );
    }

    /** 支付失败单的付款记录与 Job 状态（付款成功时记的分录一条都没有）。 */
    async function saveFailedJob(requesterId: string) {
      const job = await saveUnpaidJob(requesterId);
      await repo.settleJobPayment(job.id, "failed", []);
      return job;
    }

    it("open 的单：getJobPayment 一次都不调，两格照旧取 Job 价格与账本净额", async () => {
      const { mine } = await seedJobs();
      const paymentSpy = vi.spyOn(repo, "getJobPayment");

      const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, mine.id);

      expect(access).toBeDefined();
      expect(access!.row).toMatchObject({
        status: "open",
        jobPriceCents: 12_000,
        serviceFeeCents: 0,
      });
      expect(paymentSpy).toHaveBeenCalledTimes(0);
    });

    it("待付款的单：getJobPayment 恰好一次、只查这一张；两格是付款记录的金额", async () => {
      const job = await saveUnpaidJob("requester-1");
      const paymentSpy = vi.spyOn(repo, "getJobPayment");

      const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, job.id);

      expect(access).toBeDefined();
      expect(access!.row).toMatchObject({
        id: job.id,
        status: "pendingPayment",
        jobPriceCents: PRICE,
        serviceFeeCents: FEE,
      });
      expect(paymentSpy.mock.calls).toEqual([[job.id]]);
    });

    it("支付失败的单：getJobPayment 恰好一次、只查这一张；两格是付款记录的金额", async () => {
      const job = await saveFailedJob("requester-1");
      const paymentSpy = vi.spyOn(repo, "getJobPayment");

      const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, job.id);

      expect(access).toBeDefined();
      expect(access!.row).toMatchObject({
        id: job.id,
        status: "paymentFailed",
        jobPriceCents: PRICE,
        serviceFeeCents: FEE,
      });
      expect(paymentSpy.mock.calls).toEqual([[job.id]]);
    });

    it("Organization 名下的支付失败单：Member 看同样查一次，行按 Organization 取付款记录金额", async () => {
      const orgJob = await saveFailedJob(orgId);
      const paymentSpy = vi.spyOn(repo, "getJobPayment");

      const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, orgJob.id);

      expect(access).toBeDefined();
      expect(access!.onBehalfOf).toBe(orgId);
      expect(access!.row).toMatchObject({
        jobPriceCents: PRICE,
        serviceFeeCents: FEE,
      });
      expect(paymentSpy.mock.calls).toEqual([[orgJob.id]]);
    });

    it("这两种状态但查不到付款记录的旧单：照旧取 Job 价格与账本净额，不抛错", async () => {
      const legacy = await repo.saveJob({
        requesterId: "requester-1",
        title: "Legacy unpaid job",
        description: { text: "No payment record", lang: "en" },
        price: 8_000,
        timeWindow: TIME_WINDOW,
        status: "paymentFailed",
        publishedAt: new Date("2027-01-04T00:00:00Z"),
      });
      const paymentSpy = vi.spyOn(repo, "getJobPayment");

      const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, legacy.id);

      expect(access).toBeDefined();
      expect(access!.row).toMatchObject({
        status: "paymentFailed",
        jobPriceCents: 8_000,
        serviceFeeCents: 0,
      });
      expect(paymentSpy.mock.calls).toEqual([[legacy.id]]);
    });

    it("没有权限的人不触发这次查询：别人的个人单、非成员看 Organization 的支付失败单", async () => {
      const theirs = await saveFailedJob("requester-2");
      const orgJob = await saveFailedJob(orgId);
      const paymentSpy = vi.spyOn(repo, "getJobPayment");

      expect(
        await loadRequesterJobAccess(repo, { id: "requester-1" }, theirs.id),
      ).toBeUndefined();
      expect(
        await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id),
      ).toBeUndefined();
      expect(paymentSpy).toHaveBeenCalledTimes(0);
    });
  });

  it("查库次数不随全表 Assignment 数增长：加 100 条别的 Job 的 Assignment 后调用组合不变，本人单的行仍恰好一条；整表 listAssignments 一次都不出现，listAssignmentsForJobs 恰好 1 次（#3364）", async () => {
    const { mine } = await seedJobs();
    // 本人单上一条被抢的 Assignment：归属门带出的 assignments 只含它，
    // 别的 Job 的行不串进来。
    const claimedMine = await repo.claimJob(
      mine.id,
      "worker-1",
      new Date("2027-01-09T00:00:00Z"),
    );
    if (claimedMine === undefined) {
      throw new Error("claimJob(本人的单) 意外返回 undefined");
    }

    // 写法照 worker.jobs.test.ts 的查库次数用例（#1101）：换上
    // countingProxy 后每次调用之前清零，比较 100 条前后的整份 repo
    // 调用表。
    const repoCounted = countingProxy(repo);
    const run = async () => {
      repoCounted.reset();
      return loadRequesterJobAccess(
        repoCounted.proxy,
        { id: "requester-1" },
        mine.id,
      );
    };

    const withFew = await run();
    expect(withFew?.assignments.map((a) => a.id)).toEqual([claimedMine.id]);
    const few = { ...repoCounted.calls };

    // 100 条别的 Job 的 Assignment：别的 Requester 的单逐张被 worker-2
    // 抢（slot 错开时间窗，#479 的重叠拦截按工人算）。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const offset = slot * 3 * 3_600_000;
      const otherJob = await repo.saveJob({
        requesterId: "requester-2",
        title: `Someone else's job ${slot}`,
        description: { text: "Not yours", lang: "en" },
        price: 9000,
        timeWindow: {
          start: new Date(new Date("2027-01-08T20:00:00Z").getTime() + offset),
          end: new Date(new Date("2027-01-08T22:00:00Z").getTime() + offset),
        },
        status: "open",
        publishedAt: new Date("2027-01-01T00:00:00Z"),
      });
      const claimed = await repo.claimJob(
        otherJob.id,
        "worker-2",
        new Date("2027-01-09T00:00:00Z"),
      );
      if (claimed === undefined) {
        throw new Error(`claimJob(第 ${slot} 张) 意外返回 undefined`);
      }
    }

    const withMany = await run();
    expect(withMany?.assignments.map((a) => a.id)).toEqual([claimedMine.id]);
    const many = { ...repoCounted.calls };

    expect(many).toEqual(few);
    // #3364：归属门按这张 Job 读取——整表 listAssignments 0 次，
    // listAssignmentsForJobs 恰好 1 次。
    expect(few.listAssignments).toBeUndefined();
    expect(few.listAssignmentsForJobs).toBe(1);
  });

  it("查库次数不随全表分录数增长：加 100 张别人的单和分录后调用组合不变，ledger 只含本单分录；整表 listLedgerEntries 0 次、listLedgerEntriesForJob 恰好 1 次且只传本 Job（#3573）", async () => {
    const { mine } = await seedJobs();
    const entry = await repo.appendLedgerEntry({
      at: new Date("2027-01-02T00:00:00Z"),
      from: "REQUESTER:requester-1",
      to: `SECURED:${mine.id}`,
      amount: 12000,
      jobId: mine.id,
      memo: "Secured on publish",
    });

    // 写法照上面的 #3364 用例：换上 countingProxy 后每次调用之前清零，
    // 比较 100 张噪声单前后的整份 repo 调用表。
    const forJobSpy = vi.spyOn(repo, "listLedgerEntriesForJob");
    const repoCounted = countingProxy(repo);
    const run = async () => {
      repoCounted.reset();
      return loadRequesterJobAccess(
        repoCounted.proxy,
        { id: "requester-1" },
        mine.id,
      );
    };

    const withFew = await run();
    expect(withFew?.ledger.map((e) => e.id)).toEqual([entry.id]);
    const few = { ...repoCounted.calls };

    // 100 张别人的单与对应分录：账本不该读它们（noise 单不走页面流程，
    // 直接仓库层写账，不用抢）。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const offset = slot * 3 * 3_600_000;
      const otherJob = await repo.saveJob({
        requesterId: "requester-2",
        title: `Someone else's job ${slot}`,
        description: { text: "Not yours", lang: "en" },
        price: 9000,
        timeWindow: {
          start: new Date(new Date("2027-01-08T20:00:00Z").getTime() + offset),
          end: new Date(new Date("2027-01-08T22:00:00Z").getTime() + offset),
        },
        status: "open",
        publishedAt: new Date("2027-01-01T00:00:00Z"),
      });
      await repo.appendLedgerEntry({
        at: new Date(Date.UTC(2027, 0, 2, 0, 0, slot)),
        from: "REQUESTER:requester-2",
        to: `SECURED:${otherJob.id}`,
        amount: 9000,
        jobId: otherJob.id,
        memo: "noise",
      });
    }

    const withMany = await run();
    expect(withMany?.ledger.map((e) => e.id)).toEqual([entry.id]);
    const many = { ...repoCounted.calls };

    expect(many).toEqual(few);
    // #3573：账本按这张 Job 读取——整表 listLedgerEntries 0 次，
    // listLedgerEntriesForJob 恰好 1 次，两轮传的都是本 Job。
    expect(few.listLedgerEntries).toBeUndefined();
    expect(few.listLedgerEntriesForJob).toBe(1);
    expect(forJobSpy).toHaveBeenCalledTimes(2);
    expect(forJobSpy.mock.calls[0]![0]).toBe(mine.id);
    expect(forJobSpy.mock.calls[1]![0]).toBe(mine.id);
  });
});
