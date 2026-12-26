// withInstantPayment 的用例（#693）：Fake 网关下模拟支付 webhook 的包装。
// 组装方式照 marketplace.test.ts 的 setup()（Fake 仓库 + FakePaymentGateway）。

import { describe, expect, it } from "vitest";

import { checkInOpensAt } from "../check-in-rejected";
import type { NewJob } from "../ports";
import { createMarketplace, type Marketplace } from "../marketplace";
import type { PublishJobInput } from "../marketplace";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../fakes";
import { withInstantPayment } from "./instant-payment";
// 支付手续费保持 0（#2959 前的口径）：包装后的账本断言都是两笔口径写的；
// 三项合计本身由 marketplace.test.ts 的 #2959 用例专测。
import { useZeroPaymentFee } from "../../test/fee-rate-fixtures";

const NOW = new Date("2026-12-08T08:00:00.000Z");

/** 桩用例里替换 inner.publishJob 时落库的 NewJob（同 #692 的辅助函数）。 */
function awaitingPaymentJob(input: PublishJobInput): NewJob {
  return {
    requesterId: input.requesterId,
    title: input.title,
    description: input.description,
    price: input.price,
    timeWindow: input.timeWindow,
    status: "open",
    publishedAt: NOW,
  };
}

function publishInput(): PublishJobInput {
  return {
    requesterId: "r1",
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    // 预置 plumbing（5% + $0.30）：Service Fee 非零，两笔分录都落。
    categoryId: "plumbing",
    timeWindow: {
      start: new Date("2026-12-09T08:00:00.000Z"),
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  };
}

/** 组装 inner 与包装后的 marketplace，桩用例要在包装之后再改 inner。 */
async function setup(): Promise<{
  repo: InMemoryRepository;
  clock: FakeClock;
  inner: Marketplace;
  marketplace: Marketplace;
}> {
  const repo = new InMemoryRepository();
  await useZeroPaymentFee(repo);
  const clock = new FakeClock(NOW);
  const inner = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
  });
  return { repo, clock, inner, marketplace: withInstantPayment(inner) };
}

describe("withInstantPayment：发布后立即确认支付（#693）", () => {
  it("发布后返回的 Job 是 open，账本有这张 Job 的两笔分录", async () => {
    const { repo, marketplace } = await setup();

    const job = await marketplace.publishJob(publishInput());

    expect(job.status).toBe("open");
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
      [`SECURED:${job.id}`, 10_000],
      ["FEE", 500],
    ]);
  });

  it("inner 的 publishJob 造 pendingPayment Job 时，包装调 confirmJobPayment 转 open 并按付款记录记账", async () => {
    const { repo, inner, marketplace } = await setup();
    // 模拟下一张票的语义：publishJob 只落 pendingPayment Job 与付款
    // 记录，等 webhook（这里是包装里的 confirmJobPayment）结算。
    // 桩被调用的次数：证明包装在调用时才取 inner.publishJob（包装时就
    // 解构的话会调到原来的真实 publishJob，计数为 0）。fee 用 777 与真实
    // 费率算出的 500 区分开（#838 验收）。
    let stubCalls = 0;
    inner.publishJob = async (input) => {
      stubCalls += 1;
      return repo.saveJobAwaitingPayment(awaitingPaymentJob(input), {
        price: input.price,
        fee: 777,
      });
    };

    const job = await marketplace.publishJob(publishInput());

    expect(stubCalls).toBe(1);
    expect(job.status).toBe("open");
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
      [`SECURED:${job.id}`, 10_000],
      ["FEE", 777],
    ]);
  });

  it("inner 的 changeJobPrice 加价返回 topUpPending 时，包装调 confirmTopUp 改价记账，返回 changed 与新价 Job（#2041）", async () => {
    const { repo, inner, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput());
    // 桩调用次数与 confirmTopUp 的入参：证明包装调用时才取 inner 上的
    // 方法，并按 Top-up 记录上的 id 与 PI id 确认。
    const realChange = inner.changeJobPrice;
    const realConfirm = inner.confirmTopUp;
    let changeCalls = 0;
    const confirmCalls: [string, string][] = [];
    inner.changeJobPrice = async (...args) => {
      changeCalls += 1;
      return realChange(...args);
    };
    inner.confirmTopUp = async (topUpId, paymentIntentId) => {
      confirmCalls.push([topUpId, paymentIntentId]);
      return realConfirm(topUpId, paymentIntentId);
    };

    const result = await marketplace.changeJobPrice("r1", job.id, 20_000);

    expect(changeCalls).toBe(1);
    const topUps = (await repo.getTopUpsByJobIds([job.id])).get(job.id) ?? [];
    expect(topUps).toHaveLength(1);
    const [topUp] = topUps;
    expect(topUp?.status).toBe("applied");
    expect(confirmCalls).toEqual([[topUp?.id, topUp?.paymentIntentId]]);
    expect(result).toEqual({
      kind: "changed",
      job: { ...job, price: 20_000 },
    });
    // 到账记账：价差 10_000 与 Service Fee 差额 500 两笔（plumbing 5% + $0.30）
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    expect(entries.slice(2).map((entry) => [entry.to, entry.amount])).toEqual([
      [`SECURED:${job.id}`, 10_000],
      ["FEE", 500],
    ]);
  });

  it("changeJobPrice 降价：inner 的 changed 原样返回，不调 confirmTopUp", async () => {
    const { inner, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput());
    let confirmCalls = 0;
    inner.confirmTopUp = async () => {
      confirmCalls += 1;
    };

    const result = await marketplace.changeJobPrice("r1", job.id, 6_000);

    expect(confirmCalls).toBe(0);
    expect(result).toEqual({ kind: "changed", job: { ...job, price: 6_000 } });
  });

  it("confirmTopUp 后价格没变成新价（到账被退回）：抛错，不返回旧价 Job", async () => {
    const { inner, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput());
    inner.confirmTopUp = async () => {};

    await expect(
      marketplace.changeJobPrice("r1", job.id, 20_000),
    ).rejects.toThrow(`job ${job.id} not repriced after top-up confirmation`);
  });

  // 发布 → Grab → Check-in → 提出 Variation（最后一条 pending），
  // #2186 的批准包装用例共用。签到拨到开放时刻（#1541）；plumbing
  // 预置要求 plumber（#717），Grab 前给 w1 发一张有效证书。
  async function checkedInPendingVariation(
    repo: InMemoryRepository,
    marketplace: Marketplace,
    clock: FakeClock,
  ) {
    await repo.createWorkerCredential({
      id: "wc-w1-plumber",
      workerId: "w1",
      typeId: "plumber",
      licenceNumber: "EW-wc-w1-plumber",
      photoRef: "photo-wc-w1-plumber",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    const job = await marketplace.publishJob(publishInput());
    const grabbed = await marketplace.grab("w1", job.id);
    clock.set(checkInOpensAt(job.timeWindow));
    await marketplace.checkIn("w1", grabbed.id, {
      beforePhotos: [{ data: new Uint8Array([1]), capturedAt: clock.now() }],
    });
    const assignment = await marketplace.proposeVariation("w1", grabbed.id, {
      amount: 2_500,
      note: { text: "Stairs", lang: "en" },
    });
    return { job, assignment };
  }

  it("inner 的 approveVariation 返回 topUpPending 时，包装调 confirmTopUp 生效，返回 approved 与批准后的 Assignment（#2186）", async () => {
    const { repo, clock, inner, marketplace } = await setup();
    const { job, assignment } = await checkedInPendingVariation(
      repo,
      marketplace,
      clock,
    );
    // 桩调用次数与 confirmTopUp 的入参：证明包装调用时才取 inner 上的
    // 方法，并按 Top-up 记录上的 id 与 PI id 确认。
    const realApprove = inner.approveVariation;
    const realConfirm = inner.confirmTopUp;
    let approveCalls = 0;
    const confirmCalls: [string, string][] = [];
    inner.approveVariation = async (...args) => {
      approveCalls += 1;
      return realApprove(...args);
    };
    inner.confirmTopUp = async (topUpId, paymentIntentId) => {
      confirmCalls.push([topUpId, paymentIntentId]);
      return realConfirm(topUpId, paymentIntentId);
    };

    const result = await marketplace.approveVariation("r1", assignment.id);

    expect(approveCalls).toBe(1);
    const topUps = (await repo.getTopUpsByJobIds([job.id])).get(job.id) ?? [];
    expect(topUps).toHaveLength(1);
    const [topUp] = topUps;
    expect(topUp).toMatchObject({
      kind: "variation",
      amount: 2_500,
      fee: 125,
      status: "applied",
    });
    expect(confirmCalls).toEqual([[topUp?.id, topUp?.paymentIntentId]]);
    expect(result.kind).toBe("approved");
    if (result.kind !== "approved") throw new Error("unreachable");
    expect(result.assignment.id).toBe(assignment.id);
    expect(result.assignment.status).toBe("checkedIn");
    expect(result.assignment.variations.at(-1)).toMatchObject({
      status: "approved",
      amount: 2_500,
    });
    // 到账记账：差额 2_500 与追加 Service Fee 125 两笔（plumbing 5% 只收比例部分）
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    expect(entries.slice(2).map((entry) => [entry.to, entry.amount])).toEqual([
      [`SECURED:${job.id}`, 2_500],
      ["FEE", 125],
    ]);
  });

  it("confirmTopUp 后最后一条 Variation 没变成 approved（到账没生效）：抛错，不返回 Assignment", async () => {
    const { repo, clock, inner, marketplace } = await setup();
    const { assignment } = await checkedInPendingVariation(
      repo,
      marketplace,
      clock,
    );
    inner.confirmTopUp = async () => {};

    await expect(
      marketplace.approveVariation("r1", assignment.id),
    ).rejects.toThrow(
      `variation on assignment ${assignment.id} not approved after top-up confirmation`,
    );
  });

  it("其他方法原样透传：与 inner 上是同一个函数", async () => {
    const { inner, marketplace } = await setup();

    expect(marketplace.getJob).toBe(inner.getJob);
    expect(marketplace.listOpenJobs).toBe(inner.listOpenJobs);
    expect(marketplace.grab).toBe(inner.grab);
    expect(marketplace.confirmJobPayment).toBe(inner.confirmJobPayment);
    expect(marketplace.failJobPayment).toBe(inner.failJobPayment);
    expect(marketplace.getLedger).toBe(inner.getLedger);
  });
});
