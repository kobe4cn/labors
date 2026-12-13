import { describe, expect, it } from "vitest";

import type { NewLedgerEntry } from "./ledger";
import { FakeNotifier } from "./fakes/messaging";
import { FakePaymentGateway } from "./fakes/payments";
import { InMemoryPhotoStore, InMemoryRepository } from "./fakes";
import { notifierContract } from "./notifier-contract";
import { paymentGatewayContract } from "./payment-gateway-contract";
import { photoStoreContract } from "./photo-store-contract";
import { repositoryContract } from "./repository-contract";
import { recoveryActionLedgerEntry } from "./recovery-actions";

// ADR 0005：内存 fake 也跑同一套契约（app/core/repository-contract.ts），
// 保证它与 PostgreSQL 适配器行为一致；业务规则测试继续用 fake。
repositoryContract("InMemoryRepository", async () => ({
  repo: new InMemoryRepository(),
  reset: async () => {},
}));

// PhotoStore 同理（app/core/photo-store-contract.ts）：fake 与磁盘适配器
// 行为一致；S3 适配器不连真实服务，只有单元测试（#78）。
photoStoreContract("InMemoryPhotoStore", async () => ({
  store: new InMemoryPhotoStore(),
  reset: async () => {},
}));

// PaymentGateway 同理（app/core/payment-gateway-contract.ts）：fake 与
// Stripe 适配器行为一致；Stripe 的契约在 app/payments/stripe-gateway.test.ts，
// 配 STRIPE_SECRET_KEY 本地手动跑（#515）。
paymentGatewayContract("FakePaymentGateway", async () => {
  const gateway = new FakePaymentGateway();
  return { gateway, succeed: (id) => gateway.succeed(id) };
});

// Notifier 同理（app/core/notifier-contract.ts，#536）：FakeNotifier 与
// PostgreSQL 适配器跑同一套契约（PG 侧在
// app/db/postgres-repository.test.ts，#538）。
notifierContract("FakeNotifier", async () => ({
  notifier: new FakeNotifier(),
  reset: async () => {},
}));

// 契约之外的 fake 专属行为（错误路径、离线扣款），Stripe 侧不共享：
// Stripe 的失败语义由 API 决定，接线票（#23 子票 6）再对齐。
describe("FakePaymentGateway（契约之外的 fake 行为）", () => {
  it("failNextPaymentIntent 让下一次 createPaymentIntent 抛错，且不留下意图", async () => {
    const gateway = new FakePaymentGateway();
    gateway.failNextPaymentIntent();
    await expect(
      gateway.createPaymentIntent({ jobId: "job-1", amount: 1_000 }),
    ).rejects.toThrow(/createPaymentIntent failed/);
    expect(gateway.paymentIntents).toEqual([]);
  });

  it("同一 jobId 但金额不同：幂等重放抛错（与 Stripe 幂等键参数一致性一致）", async () => {
    const gateway = new FakePaymentGateway();
    await gateway.createPaymentIntent({ jobId: "job-1", amount: 1_000 });
    await expect(
      gateway.createPaymentIntent({ jobId: "job-1", amount: 2_000 }),
    ).rejects.toThrow(/amount/);
  });

  it("不同实例生成的意图 id 不重（#694）：每次组装各 new 一个网关，同一个库里两次发布不能撞 job_payments.payment_intent_id 的唯一约束", async () => {
    // e2e 的夹具正是这么组装的（e2e/support/db.ts 的 marketplace() 每次
    // 调用都建新 FakePaymentGateway）：真实网关的意图 id 全局唯一，库的
    // 唯一约束按这个语义建，fake 不能只在单实例内自增。
    const first = await new FakePaymentGateway().createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
    });
    const second = await new FakePaymentGateway().createPaymentIntent({
      jobId: "job-2",
      amount: 1_000,
    });
    expect(second.id).not.toBe(first.id);
  });

  it("带 customer 的 createPaymentIntent 按离线扣款确认：processing、无 clientSecret", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
      customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
    });
    expect(intent.status).toBe("processing");
    expect(intent.clientSecret).toBeNull();
  });

  it("fail(id) 把 PaymentIntent 置为 canceled；succeed 再推回 succeeded", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
    });
    await gateway.fail(intent.id);
    expect((await gateway.getPaymentIntent(intent.id)).status).toBe("canceled");
    await gateway.succeed(intent.id);
    expect((await gateway.getPaymentIntent(intent.id)).status).toBe("succeeded");
  });

  it("refund 未成功的意图抛错", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
    });
    await expect(
      gateway.refund({
        paymentIntentId: intent.id,
        amount: 500,
        idempotencyKey: "refund-1",
      }),
    ).rejects.toThrow(/succeeded/);
    expect(gateway.refunds).toEqual([]);
  });

  it("累计退款超过已付金额抛错；同一幂等键重放不重复记账", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
    });
    await gateway.succeed(intent.id);
    await gateway.refund({
      paymentIntentId: intent.id,
      amount: 600,
      idempotencyKey: "refund-1",
    });
    await expect(
      gateway.refund({
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-2",
      }),
    ).rejects.toThrow(/exceeds paid amount/);

    // 重放已存在的键不新增记录
    await gateway.refund({
      paymentIntentId: intent.id,
      amount: 600,
      idempotencyKey: "refund-1",
    });
    expect(gateway.refunds).toEqual([
      {
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-1",
        reference: expect.any(String),
      },
    ]);
  });

  it("getPaymentIntent 未知 id 抛错", async () => {
    const gateway = new FakePaymentGateway();
    await expect(gateway.getPaymentIntent("pi_unknown")).rejects.toThrow(
      /pi_unknown/,
    );
  });
});

// settleJobPayment 的记账失败回滚（#517）：注入失败的钩子
// （failNextLedgerAppend）不在 port 上，契约测不了，fake 在这里写、
// PG 在 app/db/postgres-repository.test.ts 里用超出 bigint 的金额让
// INSERT 真实失败，两边各测各的。
describe("InMemoryRepository settleJobPayment 写账失败回滚（#517）", () => {
  function awaitingPaymentJob() {
    return {
      requesterId: "requester-1",
      title: "Job 1",
      description: { text: "description", lang: "en" },
      price: 10_001,
      timeWindow: {
        start: new Date("2026-01-05T09:00:00.000Z"),
        end: new Date("2026-01-05T12:00:00.000Z"),
      },
      // 故意传 open：saveJobAwaitingPayment 不看传入的 status
      status: "open" as const,
      publishedAt: new Date("2026-01-01T08:00:00.000Z"),
    };
  }

  function secureEntries(jobId: string): NewLedgerEntry[] {
    const at = new Date("2026-01-03T08:00:00.000Z");
    return [
      {
        at,
        from: "REQUESTER:requester-1",
        to: `SECURED:${jobId}`,
        amount: 10_001,
        jobId,
        memo: "Secure Job price",
      },
      {
        at,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: 530,
        jobId,
        memo: "Service Fee",
      },
    ];
  }

  it("failNextLedgerAppend：Job 回到 pendingPayment、付款记录回到 pending、账本没多；重试只记一次", async () => {
    const repo = new InMemoryRepository();
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob(), {
      price: 10_001,
      fee: 530,
    });
    const entries = secureEntries(job.id);

    repo.failNextLedgerAppend();
    await expect(
      repo.settleJobPayment(job.id, "succeeded", entries),
    ).rejects.toThrow(/ledger append failed/);
    expect((await repo.getJob(job.id))?.status).toBe("pendingPayment");
    expect((await repo.getJobPayment(job.id))?.status).toBe("pending");
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 重试（故障一次后钩子自动复位）：三步一起落库，只记一次
    expect(await repo.settleJobPayment(job.id, "succeeded", entries)).toBe(
      true,
    );
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect((await repo.getJobPayment(job.id))?.status).toBe("succeeded");
    expect(await repo.listLedgerEntries()).toHaveLength(2);
  });

  it("failNextLedgerAppend(1)：第一条已落账也一起撤回，不留部分写入", async () => {
    const repo = new InMemoryRepository();
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob(), {
      price: 10_001,
      fee: 530,
    });
    const entries = secureEntries(job.id);

    // 放行第一条（托管 Job 价格），第二条（Service Fee）抛错
    repo.failNextLedgerAppend(1);
    await expect(
      repo.settleJobPayment(job.id, "succeeded", entries),
    ).rejects.toThrow(/ledger append failed/);
    expect((await repo.getJob(job.id))?.status).toBe("pendingPayment");
    expect((await repo.getJobPayment(job.id))?.status).toBe("pending");
    expect(await repo.listLedgerEntries()).toEqual([]);
  });

  // recordAdditionalBonus 的记账失败回滚（#1017）：注入钩子不在 port 上，
  // 契约测不了（写法同上面的 settleJobPayment），PG 侧在
  // app/db/postgres-repository.test.ts 用真实故障各测各的。
  it("failNextLedgerAppend：Bonus 记录与账本条目都不留", async () => {
    const repo = new InMemoryRepository();
    repo.failNextLedgerAppend();
    await expect(
      repo.recordAdditionalBonus({
        workerId: "worker-1",
        amount: 4_500,
        reason: "Tier: senior, weekly reward",
        operatorId: "operator-1",
        at: new Date("2026-01-05T08:00:00.000Z"),
      }),
    ).rejects.toThrow(/ledger append failed/);
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(await repo.listAdditionalBonuses()).toEqual([]);

    // 重试（故障一次后钩子自动复位）：两边一起落库，只记一次
    await repo.recordAdditionalBonus({
      workerId: "worker-1",
      amount: 4_500,
      reason: "Tier: senior, weekly reward",
      operatorId: "operator-1",
      at: new Date("2026-01-05T08:00:00.000Z"),
    });
    expect(await repo.listLedgerEntries()).toHaveLength(1);
    expect(await repo.listAdditionalBonuses()).toHaveLength(1);
  });

  // recordRecoveryAction 的记账失败回滚（#1024）：注入钩子不在 port 上，
  // 契约测不了（写法同上面的 recordAdditionalBonus），PG 侧在
  // app/db/postgres-repository.test.ts 用真实故障各测各的。
  it("failNextLedgerAppend：Recovery 处理记录与账本条目都不留", async () => {
    const repo = new InMemoryRepository();
    repo.failNextLedgerAppend();
    await expect(
      repo.recordRecoveryAction(
        {
          workerId: "worker-1",
          kind: "write_off",
          amount: 4_500,
          reason: "Worker left NZ; debt uncollectable",
          operatorId: "operator-1",
          at: new Date("2026-01-05T08:00:00.000Z"),
        },
        recoveryActionLedgerEntry({
          workerId: "worker-1",
          kind: "write_off",
          amount: 4_500,
          reason: "Worker left NZ; debt uncollectable",
          operatorId: "operator-1",
          at: new Date("2026-01-05T08:00:00.000Z"),
        }),
      ),
    ).rejects.toThrow(/ledger append failed/);
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(await repo.listRecoveryActions()).toEqual([]);

    // 重试（故障一次后钩子自动复位）：两边一起落库，只记一次
    await repo.recordRecoveryAction(
      {
        workerId: "worker-1",
        kind: "write_off",
        amount: 4_500,
        reason: "Worker left NZ; debt uncollectable",
        operatorId: "operator-1",
        at: new Date("2026-01-05T08:00:00.000Z"),
      },
      recoveryActionLedgerEntry({
        workerId: "worker-1",
        kind: "write_off",
        amount: 4_500,
        reason: "Worker left NZ; debt uncollectable",
        operatorId: "operator-1",
        at: new Date("2026-01-05T08:00:00.000Z"),
      }),
    );
    expect(await repo.listLedgerEntries()).toHaveLength(1);
    expect(await repo.listRecoveryActions()).toHaveLength(1);
  });

  // #859：recoverFailedJobPayment 与 settle 同款手工回滚——账本写入
  // 注入失败时 Job、付款记录、账本三样一起恢复原样。
  it("failNextLedgerAppend：recover 回滚——Job 回到 paymentFailed、付款记录回到 failed、账本没多；重试只记一次", async () => {
    const repo = new InMemoryRepository();
    const job = await repo.saveJobAwaitingPayment(awaitingPaymentJob(), {
      price: 10_001,
      fee: 530,
    });
    await repo.setJobPaymentIntent(job.id, "pi_859_recover");
    expect(await repo.settleJobPayment(job.id, "failed", [])).toBe(true);

    repo.failNextLedgerAppend();
    await expect(
      repo.recoverFailedJobPayment(job.id, "pi_859_recover", secureEntries(job.id)),
    ).rejects.toThrow(/ledger append failed/);
    expect((await repo.getJob(job.id))?.status).toBe("paymentFailed");
    expect((await repo.getJobPayment(job.id))?.status).toBe("failed");
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 重试（故障一次后钩子自动复位）：三步一起落库，只记一次
    expect(
      await repo.recoverFailedJobPayment(job.id, "pi_859_recover", secureEntries(job.id)),
    ).toBe(true);
    expect((await repo.getJob(job.id))?.status).toBe("open");
    expect((await repo.getJobPayment(job.id))?.status).toBe("succeeded");
    expect(await repo.listLedgerEntries()).toHaveLength(2);
  });
});

// #629 审查补测：fake 的 transitionAssignmentAndJobWithEntries 在账本写入
// 失败时要像 PG 事务一样整体回滚（PG 由事务自动保证，契约用例覆盖不到
// fake 的手工恢复）。放行第一笔、第二笔抛错，三处都必须恢复原样。
describe("InMemoryRepository transitionAssignmentAndJobWithEntries 写账失败整体回滚（#629）", () => {
  it("第二笔账抛错：Assignment、Job 状态、账本都恢复原样", async () => {
    const repo = new InMemoryRepository();
    const job = await repo.saveJob({
      requesterId: "requester-1",
      title: "Job 1",
      description: { text: "description 1", lang: "en" },
      price: 10_000,
      timeWindow: {
        start: new Date("2026-01-05T09:00:00.000Z"),
        end: new Date("2026-01-05T12:00:00.000Z"),
      },
      status: "open",
      publishedAt: new Date("2026-01-01T08:00:00.000Z"),
    });
    const claimed = await repo.claimJob(
      job.id,
      "worker-1",
      new Date("2026-01-05T08:30:00.000Z"),
    );
    if (claimed === undefined) throw new Error("claimJob 意外返回 undefined");
    const at = new Date("2026-01-05T10:00:00.000Z");
    const entry = (memo: string, amount: number): NewLedgerEntry => ({
      at,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:requester-1",
      amount,
      jobId: job.id,
      memo,
    });
    const ledgerBefore = await repo.listLedgerEntries();
    repo.failNextLedgerAppend(1);

    await expect(
      repo.transitionAssignmentAndJobWithEntries(
        { ...claimed, status: "withdrawn", abandonedAt: at },
        {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        },
        "open",
        [
          entry("Refund Secured Amount", 6_000),
          entry("Refund Secured Amount", 4_000),
        ],
      ),
    ).rejects.toThrow(/ledger append failed/);

    expect(await repo.getAssignment(claimed.id)).toEqual(claimed);
    expect(await repo.getAssignment(claimed.id)).not.toHaveProperty(
      "abandonedAt",
    );
    expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
  });
});
