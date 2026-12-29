import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PRODUCTION_BANK_ACCOUNT_KEYS,
  testBankAccountKey,
} from "../test/bank-account-keys";
import { AdditionalBonusDuplicateError } from "./additional-bonus";
import type { NewLedgerEntry } from "./ledger";
import { GatewayRateLimitedError, type NotificationEvent } from "./ports";
import { FakeNotifier } from "./fakes/messaging";
import { FakePaymentGateway } from "./fakes/payments";
import { InMemoryPhotoStore, InMemoryRepository } from "./fakes";
import { notifierContract } from "./notifier-contract";
import { paymentGatewayContract } from "./payment-gateway-contract";
import { photoStoreContract } from "./photo-store-contract";
import { repositoryContract } from "./repository-contract";
import { recoveryActionLedgerEntry } from "./recovery-actions";
import { workerBanContract } from "./worker-ban-contract";
import { maskNzBankAccount } from "../worker/bank-account";
import { decryptBankAccountNumber } from "../worker/bank-account-crypto.server";

// ADR 0005：内存 fake 也跑同一套契约（app/core/repository-contract.ts），
// 保证它与 PostgreSQL 适配器行为一致；业务规则测试继续用 fake。
repositoryContract("InMemoryRepository", async () => ({
  repo: new InMemoryRepository(),
  reset: async () => {},
}));

// Worker Ban 同理（app/core/worker-ban-contract.ts，#1937）：fake 与
// PostgreSQL 适配器行为一致，PG 侧在 postgres-repository.test.ts。
workerBanContract("InMemoryRepository Worker Ban", async () => ({
  repo: new InMemoryRepository(),
  reset: async () => {},
}));

// PhotoStore 同理（app/core/photo-store-contract.ts）：fake 与真实适配器
// 行为一致——S3 适配器对进程内 S3 桩跑同一套用例（scripts/s3-stub.test.ts）。
photoStoreContract("InMemoryPhotoStore", async () => ({
  store: new InMemoryPhotoStore(),
  reset: async () => {},
}));

/**
 * Fake 契约 handle 的 refundLedgerEntryId（#1474）：Fake 的退款记录就是
 * 网关侧的 metadata。找不到记录就抛错，只有记录上的 ledgerEntryId 为 null
 * 才返回 undefined（#1561）——两种都回 undefined 的话，「传 null」那条契约
 * 用例在 reference 传错时空过。
 */
async function fakeRefundLedgerEntryId(
  gateway: FakePaymentGateway,
  reference: string,
): Promise<string | undefined> {
  const refund = gateway.refunds.find(
    (refund) => refund.reference === reference,
  );
  if (refund === undefined) {
    throw new Error(`Fake 网关上没有 reference 为 ${reference} 的退款记录`);
  }
  return refund.ledgerEntryId ?? undefined;
}

// PaymentGateway 同理（app/core/payment-gateway-contract.ts）：fake 与
// Stripe 适配器行为一致；Stripe 的契约在 app/payments/stripe-gateway.test.ts，
// 配 STRIPE_SECRET_KEY 本地手动跑（#515）。
paymentGatewayContract("FakePaymentGateway", async () => {
  const gateway = new FakePaymentGateway();
  // 离线扣款的被拒 / 要求验证（#1122）：Fake 走正常绑定拿到付款方式，
  // 再拨一次性旋钮；被拒码取 Stripe 测试卡实跑的 generic_decline
  async function bindCard() {
    const { customerId } = await gateway.createCustomer({
      organizationId: `org-${crypto.randomUUID()}`,
    });
    const setupIntent = await gateway.createSetupIntent(customerId);
    await gateway.completeSetupIntent(setupIntent.id);
    const { paymentMethodId } = await gateway.getSetupIntent(setupIntent.id);
    return { customerId, paymentMethodId: paymentMethodId! };
  }
  return {
    gateway,
    succeed: (id) => gateway.succeed(id),
    completeSetupIntent: (id) => gateway.completeSetupIntent(id),
    // Fake 的意图当场可查（不走 Search），没有延迟这道等待
    waitForPaymentIntentSearch: async () => {},
    savedPaymentMethodThatDeclines: async () => {
      const saved = await bindCard();
      gateway.declineNextOffSessionPayment("generic_decline");
      return saved;
    },
    savedPaymentMethodRequiringAuthentication: async () => {
      const saved = await bindCard();
      gateway.requireActionNextOffSessionPayment();
      return saved;
    },
    refundLedgerEntryId: (reference) =>
      fakeRefundLedgerEntryId(gateway, reference),
    // #2091：网关外退款造数。Fake 的 seedExternalRefund 要 Stripe 形状
    // 的退款号（re_ 开头），这里按契约用例的意图生成一个；sandbox 造的
    // 退款立即 succeeded，与 Stripe 的 handle 一致
    seedExternalRefund: async (input) =>
      gateway.seedExternalRefund({
        ...input,
        id: `re_${crypto.randomUUID()}`,
        status: "succeeded",
      }),
    // 非 succeeded 的退款只有 Fake 造得出来（sandbox 里退款立即成功）
    seedRefundWithStatus: async (input) =>
      gateway.seedExternalRefund({
        ...input,
        id: `re_${crypto.randomUUID()}`,
      }),
  };
});

// handle 的区分力本身也要有测试守着（#1561）：删掉「找不到就抛错」，
// 「传 null」那条契约用例就退回到 reference 传错也能过。
describe("FakePaymentGateway 的契约 handle", () => {
  it("refundLedgerEntryId：网关上没有这个 reference 的退款时抛错，不回 undefined", async () => {
    await expect(
      fakeRefundLedgerEntryId(new FakePaymentGateway(), "refund-no-such"),
    ).rejects.toThrow("Fake 网关上没有 reference 为 refund-no-such 的退款记录");
  });

  // #2127：空串 reference 同样按找不到抛错（与 Stripe handle 同口径）；
  // 网关上已经有一笔退款时也不能被空串命中（例如改成前缀匹配）
  it("refundLedgerEntryId：reference 为空串时抛错，即使网关上已有退款", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-2127",
      amount: 1_000,
    });
    await gateway.succeed(intent.id);
    await gateway.refund({
      paymentIntentId: intent.id,
      amount: 500,
      idempotencyKey: "entry-2127",
      ledgerEntryId: "entry-2127",
    });

    await expect(fakeRefundLedgerEntryId(gateway, "")).rejects.toThrow(
      "Fake 网关上没有 reference 为  的退款记录",
    );
  });
});

// Notifier 同理（app/core/notifier-contract.ts，#536）：FakeNotifier 与
// PostgreSQL 适配器跑同一套契约（PG 侧在
// app/db/postgres-repository.test.ts，#538）。
notifierContract("FakeNotifier", async () => ({
  notifier: new FakeNotifier(),
  reset: async () => {},
}));

// paymentVerificationRequired（#1449）：这里只锁 Fake 的写入侧白名单；PG
// 侧的写入与读回（eventFromRow）在 app/db/postgres-repository.test.ts。
describe("FakeNotifier：paymentVerificationRequired 的写入侧白名单（#1449）", () => {
  it("带多余字段只留 kind、jobId、orgId：Organization 名称、电话不进通知（#27）", async () => {
    const notifier = new FakeNotifier();
    await notifier.publish("org-admin-1", {
      kind: "paymentVerificationRequired",
      jobId: "job-9",
      orgId: "org-9",
      organizationName: "Demo Organization Ltd",
      phone: "0210000002",
    } as NotificationEvent);

    expect(
      (await notifier.listFor("org-admin-1", { limit: 50 })).map((n) => n.event),
    ).toEqual([
      { kind: "paymentVerificationRequired", jobId: "job-9", orgId: "org-9" },
    ]);
  });
});

// 契约之外的 fake 专属行为（错误路径、离线扣款），Stripe 侧不共享：
// Stripe 的失败语义由 API 决定，接线票（#23 子票 6）再对齐。
describe("FakePaymentGateway（契约之外的 fake 行为）", () => {
  // #2091：seedExternalRefund 是测试造数入口，退款号必须是 Stripe 形状
  // 的 re_ 开头；造重复的退款号是测试写错了，抛错而不是静默覆盖。
  it("seedExternalRefund：退款号不是 re_ 开头抛错，重复造同一退款号也抛错", async () => {
    const gateway = new FakePaymentGateway();
    const input = {
      paymentIntentId: "pi_2091",
      amount: 1_000,
      status: "succeeded" as const,
    };

    await expect(
      gateway.seedExternalRefund({ ...input, id: "refund-not-stripe-shaped" }),
    ).rejects.toThrow(/re_/);

    await gateway.seedExternalRefund({ ...input, id: "re_2091" });
    await expect(
      gateway.seedExternalRefund({ ...input, id: "re_2091" }),
    ).rejects.toThrow(/already exists/);
  });

  it("failNextPaymentIntent 让下一次 createPaymentIntent 抛错，且不留下意图", async () => {
    const gateway = new FakePaymentGateway();
    gateway.failNextPaymentIntent();
    await expect(
      gateway.createPaymentIntent({ jobId: "job-1", amount: 1_000 }),
    ).rejects.toThrow(/createPaymentIntent failed/);
    expect(gateway.paymentIntents).toEqual([]);
  });

  it("failNextPaymentIntents 让前 n 次 createPaymentIntent 抛给定错误（#3414），之后恢复且失败次数不留意图", async () => {
    const gateway = new FakePaymentGateway();
    gateway.failNextPaymentIntents(2, new GatewayRateLimitedError());

    await expect(
      gateway.createPaymentIntent({ jobId: "job-3414", amount: 1_000 }),
    ).rejects.toMatchObject({ name: "GatewayRateLimitedError" });
    await expect(
      gateway.createPaymentIntent({ jobId: "job-3414", amount: 1_000 }),
    ).rejects.toMatchObject({ name: "GatewayRateLimitedError" });

    // 第 3 次恢复正常；前两次失败没留下意图，幂等键仍按首次创建算
    const intent = await gateway.createPaymentIntent({
      jobId: "job-3414",
      amount: 1_000,
    });
    expect(intent.jobId).toBe("job-3414");
    expect(gateway.paymentIntents).toHaveLength(1);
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
        ledgerEntryId: "entry-1",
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
      ledgerEntryId: "entry-1",
    });
    await expect(
      gateway.refund({
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-2",
        ledgerEntryId: "entry-2",
      }),
    ).rejects.toThrow(/exceeds paid amount/);

    // 重放已存在的键不新增记录
    await gateway.refund({
      paymentIntentId: intent.id,
      amount: 600,
      idempotencyKey: "refund-1",
      ledgerEntryId: "entry-1",
    });
    expect(gateway.refunds).toEqual([
      {
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-1",
        ledgerEntryId: "entry-1",
        reference: expect.any(String),
      },
    ]);
  });

  // #1474：ledgerEntryId 是退款参数的一部分。同一个幂等键换了它也按
  // 「参数不同」抛错，不能静默返回旧退款的 reference——否则调用方会把
  // 「另一条分录的退款」当成已经发出去。
  it("refund 同一幂等键、ledgerEntryId 不同：按参数不同抛错，不新增记录", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
    });
    await gateway.succeed(intent.id);
    const first = await gateway.refund({
      paymentIntentId: intent.id,
      amount: 600,
      idempotencyKey: "refund-1",
      ledgerEntryId: "entry-1",
    });

    // 对照：键、金额、分录都相同的重放照旧返回同一 reference（同参重放
    // 的行为不变）。下面抛错的调用与它只差 ledgerEntryId 一处
    await expect(
      gateway.refund({
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-1",
        ledgerEntryId: "entry-1",
      }),
    ).resolves.toEqual(first);
    await expect(
      gateway.refund({
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-1",
        ledgerEntryId: "entry-2",
      }),
    ).rejects.toThrow(/already used for a different refund/);
    // null 与有值也算不同：没有分录的路径不能借用有分录的键
    await expect(
      gateway.refund({
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-1",
        ledgerEntryId: null,
      }),
    ).rejects.toThrow(/already used for a different refund/);
    expect(gateway.refunds).toEqual([
      {
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-1",
        ledgerEntryId: "entry-1",
        reference: first.reference,
      },
    ]);
  });

  it("getPaymentIntent 未知 id 抛错", async () => {
    const gateway = new FakePaymentGateway();
    await expect(gateway.getPaymentIntent("pi_unknown")).rejects.toThrow(
      /pi_unknown/,
    );
  });

  // #1122：离线扣款的结果以状态返回而不是抛错（ADR 0010「待付款」）。
  // 网络错误才抛——failNextPaymentIntent 语义不变。
  it("declineNextOffSessionPayment：离线扣款返回 requires_payment_method + declineCode 且不抛，只作用一次", async () => {
    const gateway = new FakePaymentGateway();
    gateway.declineNextOffSessionPayment("insufficient_funds");
    const declined = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
      customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
    });
    expect(declined.status).toBe("requires_payment_method");
    expect(declined.declineCode).toBe("insufficient_funds");
    // 被拒的意图留在网关侧，getPaymentIntent 读回同一状态与错误码
    const read = await gateway.getPaymentIntent(declined.id);
    expect(read.status).toBe("requires_payment_method");
    expect(read.declineCode).toBe("insufficient_funds");

    // 旋钮只作用一次：下一次离线扣款回到正常 processing，无错误码
    const second = await gateway.createPaymentIntent({
      jobId: "job-2",
      amount: 1_000,
      customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
    });
    expect(second.status).toBe("processing");
    // 没有错误码时不写 declineCode 键（与 Stripe 适配器一致）
    expect("declineCode" in second).toBe(false);
  });

  it("requireActionNextOffSessionPayment：离线扣款返回 requires_action（发卡行要求验证）", async () => {
    const gateway = new FakePaymentGateway();
    gateway.requireActionNextOffSessionPayment();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
      customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
    });
    // 与 Stripe 适配器同形：创建回 requires_action，错误码
    // authentication_required；读回网关上的真实状态
    expect(intent.status).toBe("requires_action");
    expect(intent.declineCode).toBe("authentication_required");
    const read = await gateway.getPaymentIntent(intent.id);
    expect(read.status).toBe("requires_payment_method");
    expect(read.declineCode).toBe("authentication_required");
    // 只作用一次
    const second = await gateway.createPaymentIntent({
      jobId: "job-2",
      amount: 1_000,
      customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
    });
    expect(second.status).toBe("processing");
    expect("declineCode" in second).toBe(false);
  });

  it("两个离线扣款旋钮同时设置：被拒优先，一次扣款把两个都清掉", async () => {
    const gateway = new FakePaymentGateway();
    gateway.declineNextOffSessionPayment("insufficient_funds");
    gateway.requireActionNextOffSessionPayment();
    const first = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
      customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
    });
    expect(first.status).toBe("requires_payment_method");
    expect(first.declineCode).toBe("insufficient_funds");

    // 要求验证的旋钮也被这一次清掉，不泄漏到下一次
    const second = await gateway.createPaymentIntent({
      jobId: "job-2",
      amount: 1_000,
      customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
    });
    expect(second.status).toBe("processing");
    expect("declineCode" in second).toBe(false);
  });

  it("离线扣款旋钮不碰不带 customer 的收款意图；failNextPaymentIntent 对离线扣款仍抛（网络错误照旧抛）", async () => {
    const gateway = new FakePaymentGateway();
    gateway.declineNextOffSessionPayment("insufficient_funds");
    gateway.requireActionNextOffSessionPayment();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
    });
    // 不带 customer：旋钮不消费，照旧 requires_payment_method
    expect(intent.status).toBe("requires_payment_method");

    gateway.failNextPaymentIntent();
    await expect(
      gateway.createPaymentIntent({
        jobId: "job-2",
        amount: 1_000,
        customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
      }),
    ).rejects.toThrow(/createPaymentIntent failed/);
    expect(gateway.paymentIntents).toHaveLength(1);
  });

  it("completeSetupIntent 把 SetupIntent 推成 succeeded 并挂上付款方式；可自定义 type / brand / last4", async () => {
    const gateway = new FakePaymentGateway();
    const { customerId } = await gateway.createCustomer({
      organizationId: "org-1",
    });
    const setupIntent = await gateway.createSetupIntent(customerId);
    expect(setupIntent.clientSecret.startsWith(setupIntent.id)).toBe(true);

    await gateway.completeSetupIntent(setupIntent.id);
    const done = await gateway.getSetupIntent(setupIntent.id);
    expect(done.status).toBe("succeeded");
    expect(done.paymentMethodId).not.toBeUndefined();

    // 默认挂测试卡
    expect(await gateway.getPaymentMethodSummary(done.paymentMethodId!)).toEqual(
      { type: "card", brand: "visa", last4: "4242" },
    );

    // 自定义 NZ BECS：无 brand，只有末 4 位
    const bankIntent = await gateway.createSetupIntent(customerId);
    await gateway.completeSetupIntent(bankIntent.id, {
      type: "nz_bank_account",
      last4: "0002",
    });
    const bank = await gateway.getSetupIntent(bankIntent.id);
    expect(await gateway.getPaymentMethodSummary(bank.paymentMethodId!)).toEqual(
      { type: "nz_bank_account", last4: "0002" },
    );
  });

  // 读不存在的 SetupIntent 抛 SetupIntentNotFoundError（#1317）：由同一
  // 文件里的契约用例「getSetupIntent 读不存在的 id」覆盖，这里不重复。
  it("绑定的未知对象抛错：Customer 不存在、付款方式未知", async () => {
    const gateway = new FakePaymentGateway();
    await expect(gateway.createSetupIntent("cus_unknown")).rejects.toThrow(
      /cus_unknown/,
    );
    await expect(
      gateway.getPaymentMethodSummary("pm_unknown"),
    ).rejects.toThrow(/pm_unknown/);
    await expect(gateway.detachPaymentMethod("pm_unknown")).rejects.toThrow(
      /pm_unknown/,
    );
  });

  it("detachPaymentMethod 解绑后摘要仍可读（与 Stripe 解绑后仍可 retrieve 一致）", async () => {
    const gateway = new FakePaymentGateway();
    const { customerId } = await gateway.createCustomer({
      organizationId: "org-1",
    });
    const setupIntent = await gateway.createSetupIntent(customerId);
    await gateway.completeSetupIntent(setupIntent.id);
    const { paymentMethodId } = await gateway.getSetupIntent(setupIntent.id);

    await gateway.detachPaymentMethod(paymentMethodId!);

    const summary = await gateway.getPaymentMethodSummary(paymentMethodId!);
    expect(summary.type).toBe("card");
    expect(summary.last4).toBe("4242");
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
        idempotencyKey: null,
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
      idempotencyKey: null,
    });
    expect(await repo.listLedgerEntries()).toHaveLength(1);
    expect(await repo.listAdditionalBonuses()).toHaveLength(1);
  });

  // 幂等键查重（#1222）：契约测不了 Bonus 记录条数（port 上没有读取
  // 接口），这里用 fake 专用的 listAdditionalBonuses 断言；PG 侧在
  // app/db/postgres-repository.test.ts 用 bonusRowCount 做同样断言。
  it("recordAdditionalBonus 同一 idempotencyKey 第二次抛 AdditionalBonusDuplicateError；null 互不冲突；listAdditionalBonuses 读出的记录都带 idempotencyKey", async () => {
    const repo = new InMemoryRepository();
    const base = {
      workerId: "worker-1",
      amount: 4_500,
      reason: "Tier: senior, weekly reward",
      operatorId: "operator-1",
      at: new Date("2026-01-05T08:00:00.000Z"),
      idempotencyKey: "bonus-2026-W51-worker",
    };

    await repo.recordAdditionalBonus(base);
    await expect(
      repo.recordAdditionalBonus(base),
    ).rejects.toBeInstanceOf(AdditionalBonusDuplicateError);
    expect(await repo.listAdditionalBonuses()).toHaveLength(1);
    expect(await repo.listLedgerEntries()).toHaveLength(1);

    // 键为 null 的两笔互不冲突，各记一笔
    await repo.recordAdditionalBonus({ ...base, idempotencyKey: null });
    await repo.recordAdditionalBonus({ ...base, idempotencyKey: null });
    const bonuses = await repo.listAdditionalBonuses();
    // 读出的记录总带属性（#1281）：带键的是那个键，null 写入的是 null
    expect(bonuses.map((b) => b.idempotencyKey)).toEqual([
      "bonus-2026-W51-worker",
      null,
      null,
    ]);
  });

  // #2156 代理验收补充：绕过类型传 undefined 时，fake 和 PG 写入处的
  // `?? null` 一样归一成 null，不存成 undefined。
  it("recordAdditionalBonus 绕过类型传 undefined：返回值和读出的记录都是 idempotencyKey: null", async () => {
    const repo = new InMemoryRepository();
    const { bonus } = await repo.recordAdditionalBonus({
      workerId: "worker-1",
      amount: 4_500,
      reason: "Tier: senior, weekly reward",
      operatorId: "operator-1",
      at: new Date("2026-01-05T08:00:00.000Z"),
      idempotencyKey: undefined as unknown as null,
    });

    expect(bonus).toHaveProperty("idempotencyKey", null);
    expect(await repo.listAdditionalBonuses()).toEqual([
      expect.objectContaining({ idempotencyKey: null }),
    ]);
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

// applyTopUpPriceChange 的记账失败回滚（#1985）：写法同上面的
// settleJobPayment——注入钩子不在 port 上，契约测不了；PG 侧在
// app/db/postgres-repository.test.ts 用超出 bigint 的金额让 INSERT 真实
// 失败，两边各测各的。三步（改价、记账、转 applied）一起撤回，pending
// 槽位也要空出来（同槽位能再次「新建或沿用」）。
describe("InMemoryRepository applyTopUpPriceChange 写账失败回滚（#1985）", () => {
  function openJob() {
    return {
      requesterId: "requester-1",
      title: "Job 1",
      description: { text: "description", lang: "en" },
      price: 10_001,
      timeWindow: {
        start: new Date("2026-01-05T09:00:00.000Z"),
        end: new Date("2026-01-05T12:00:00.000Z"),
      },
      status: "open" as const,
      publishedAt: new Date("2026-01-01T08:00:00.000Z"),
    };
  }

  // applyTopUpPriceChange 的生效时间（#2087 review）：显式传入，不再用宿主机时间
  const APPLIED_AT = new Date("2026-01-03T08:30:00.000Z");
  function topUpEntries(jobId: string): NewLedgerEntry[] {
    const at = new Date("2026-01-03T08:00:00.000Z");
    return [
      {
        at,
        from: "REQUESTER:requester-1",
        to: `SECURED:${jobId}`,
        amount: 2_000,
        jobId,
        memo: "Top-up Secured Amount",
      },
      {
        at,
        from: "REQUESTER:requester-1",
        to: "FEE",
        amount: 106,
        jobId,
        memo: "Top-up Service Fee",
      },
    ];
  }

  it("failNextLedgerAppend：Job 价格不变、Top-up 回到 pending、账本没多、pending 槽位还在；重试三件事一起落", async () => {
    const repo = new InMemoryRepository();
    const job = await repo.saveJob(openJob());
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: 12_001,
      amount: 2_000,
      fee: 106,
    });
    const entries = topUpEntries(job.id);

    repo.failNextLedgerAppend();
    await expect(
      repo.applyTopUpPriceChange(
        topUp.id,
        { status: "open", price: job.price },
        entries,
        APPLIED_AT,
      ),
    ).rejects.toThrow(/ledger append failed/);
    expect(await repo.getJob(job.id)).toEqual(job);
    expect(await repo.getTopUp(topUp.id)).toEqual(topUp);
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 回滚把 pending 槽位让了出来：同槽位「新建或沿用」拿到原笔，不是
    // 撞唯一约束后卡死
    expect(
      await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: 12_001,
        amount: 2_000,
        fee: 106,
      }),
    ).toEqual(topUp);

    // 重试（故障一次后钩子自动复位）：三件事一起落库
    expect(
      await repo.applyTopUpPriceChange(
        topUp.id,
        { status: "open", price: job.price },
        entries,
        APPLIED_AT,
      ),
    ).toBeDefined();
    expect((await repo.getJob(job.id))?.price).toBe(12_001);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
    expect(await repo.listLedgerEntries()).toHaveLength(2);
  });
});

// savePayoutWithLines 的原子性（#1307）：注入钩子不在 port 上，契约测
// 不了；PG 侧在 app/db/postgres-repository.test.ts 用 FK 对不上的 worker
// 让行 insert 真实失败。放行第一条、第二条抛错：批次、行、条目都不留。
describe("InMemoryRepository savePayoutWithLines 写账失败不留半批（#1307）", () => {
  it("failNextLedgerAppend(1)：批次、批次行、账本条目都不留，序号不前进；重试只建一批", async () => {
    const repo = new InMemoryRepository();
    const at = new Date("2026-01-05T08:00:00.000Z");
    const entries: NewLedgerEntry[] = [
      {
        at,
        from: "PAYABLE:worker-1",
        to: "PAYOUT_PENDING:worker-1",
        amount: 4_500,
        memo: "Payout batch pending",
      },
      {
        at,
        from: "PAYABLE:worker-2",
        to: "PAYOUT_PENDING:worker-2",
        amount: 3_000,
        memo: "Payout batch pending",
      },
    ];
    const lines = [
      {
        workerId: "worker-1",
        amount: 4_500,
        recovered: 0,
        accountName: "A Ngata",
        accountNumber: "01-0123-4567890-012",
        payableEntryIds: ["entry-1"],
      },
    ];

    repo.failNextLedgerAppend(1);
    await expect(
      repo.savePayoutWithLines(
        { at, operatorId: "operator-1" },
        lines,
        entries,
      ),
    ).rejects.toThrow(/ledger append failed/);
    expect(await repo.listPayouts()).toEqual([]);
    expect(await repo.listPayoutLines()).toEqual([]);
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 重试（故障一次后钩子自动复位）：三样一起落，批次序号从 1 起
    const { payout } = await repo.savePayoutWithLines(
      { at, operatorId: "operator-1" },
      lines,
      entries,
    );
    expect(payout.seq).toBe(1);
    expect(await repo.listPayouts()).toEqual([payout]);
    expect(await repo.listPayoutLines()).toHaveLength(1);
    expect(await repo.listLedgerEntries()).toHaveLength(2);
  });
});

// savePayoutWithLines 的加密列（#1719）：存储结构不在 port 上，契约测
// 不了；PG 侧在 app/db/postgres-repository.test.ts 直接查列断言。
describe("InMemoryRepository savePayoutWithLines 写入密文列与掩码列（#1719）", () => {
  it("建批时存下密文与掩码：密文以该行 worker_id 作 AAD、解得回建批时的账号，掩码等于 maskNzBankAccount；返回值与读回的行不带加密列", async () => {
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64211900131",
      role: "worker",
    });
    const account = "01-0123-4567890-012";
    const { lines } = await repo.savePayoutWithLines(
      { at: new Date("2026-12-16T08:00:00.000Z"), operatorId: "operator-1" },
      [
        {
          workerId: worker.id,
          amount: 4_500,
          recovered: 0,
          accountName: "A Ngata",
          accountNumber: account,
          payableEntryIds: ["entry-1"],
        },
      ],
      [],
    );
    const stored = repo.storedPayoutLineCrypto(lines[0]!.id);
    expect(stored?.accountNumberCiphertext).toMatch(/^v[1-9][0-9]*:/);
    // 密文以该行 worker_id 作 AAD：本人的 userId 解得回原账号，别人的解不开。
    expect(
      decryptBankAccountNumber(worker.id, stored?.accountNumberCiphertext ?? ""),
    ).toBe(account);
    expect(() =>
      decryptBankAccountNumber("other-worker", stored?.accountNumberCiphertext ?? ""),
    ).toThrow();
    expect(stored?.accountNumberMasked).toBe(maskNzBankAccount(account));

    // 加密列只留在存储里，完整账号只出 getPayoutBatch（#1722，ADR 0015）：
    // savePayoutWithLines 返回值与 listPayoutLines 读回的行都没有密文与
    // 完整账号，掩码等于建批账号打点；getPayoutBatch 的行带完整账号、
    // 没有密文。
    const maskedReadBack = [lines[0]!, ...(await repo.listPayoutLines())];
    expect(maskedReadBack.length).toBeGreaterThanOrEqual(2);
    for (const line of maskedReadBack) {
      expect(Object.keys(line)).not.toContain("accountNumberCiphertext");
      expect(Object.keys(line)).not.toContain("accountNumber");
      expect(line.accountNumberMasked).toBe(maskNzBankAccount(account));
    }
    const exportLines =
      (await repo.getPayoutBatch(lines[0]!.payoutId))?.lines ?? [];
    expect(exportLines.length).toBeGreaterThanOrEqual(1);
    for (const line of exportLines) {
      expect(Object.keys(line)).not.toContain("accountNumberCiphertext");
      expect(line.accountNumber).toBe(account);
    }
  });

  it("账号不是规范账号（2 位后缀）时建批被拒：批次、批次行、账本条目都不留", async () => {
    const repo = new InMemoryRepository();
    const at = new Date("2026-12-16T08:00:00.000Z");
    await expect(
      repo.savePayoutWithLines(
        { at, operatorId: "operator-1" },
        [
          {
            workerId: "worker-1",
            amount: 4_500,
            recovered: 0,
            accountName: "A Ngata",
            accountNumber: "01-0123-4567890-12",
            payableEntryIds: ["entry-1"],
          },
        ],
        [
          {
            at,
            from: "PAYABLE:worker-1",
            to: "PAYOUT_PENDING:worker-1",
            amount: 4_500,
            memo: "Payout batch pending",
          },
        ],
      ),
    ).rejects.toThrow("银行账号加密失败：明文不是规范化的新西兰银行账号");
    expect(await repo.listPayouts()).toEqual([]);
    expect(await repo.listPayoutLines()).toEqual([]);
    expect(await repo.listLedgerEntries()).toEqual([]);
  });
});

// recordPayoutLineResult 的原子性（#1311）：fake 没有事务，靠「全部算好再
// 一起写」保证（写法同 savePayoutWithLines）。放行第一条、第二条抛错：
// 行状态、登记记录、账本都不留。
describe("InMemoryRepository recordPayoutLineResult 写账失败不留半笔登记（#1311）", () => {
  it("failNextLedgerAppend(1)：行仍待转账，登记表与账本都没多；重试只登记一次", async () => {
    const repo = new InMemoryRepository();
    const at = new Date("2026-01-05T08:00:00.000Z");
    const { lines } = await repo.savePayoutWithLines(
      { at, operatorId: "operator-1" },
      [
        {
          workerId: "worker-1",
          amount: 5_000,
          recovered: 234,
          accountName: "A Ngata",
          accountNumber: "01-0123-4567890-012",
          payableEntryIds: ["entry-1"],
        },
      ],
      [],
    );
    const result = {
      payoutLineId: lines[0]!.id,
      outcome: "failed" as const,
      reason: "Account closed",
      operatorId: "operator-1",
      at,
    };
    const entries: NewLedgerEntry[] = [
      {
        at,
        from: "PAYOUT_PENDING:worker-1",
        to: "PAYABLE:worker-1",
        amount: 5_000,
        memo: "Payout failed",
      },
      {
        at,
        from: "RECOVERY:worker-1",
        to: "PAYABLE:worker-1",
        amount: 234,
        memo: "Recovery reversal",
      },
    ];

    repo.failNextLedgerAppend(1);
    await expect(repo.recordPayoutLineResult(result, entries)).rejects.toThrow(
      /ledger append failed/,
    );
    expect((await repo.listPayoutLines()).map((line) => line.status)).toEqual([
      "pending",
    ]);
    expect(await repo.listPayoutLineResults()).toEqual([]);
    expect(await repo.listLedgerEntries()).toEqual([]);

    // 重试（故障一次后钩子自动复位）：行状态、两条账目、登记一起落，只登记一次
    const saved = await repo.recordPayoutLineResult(result, entries);
    expect(await repo.listPayoutLines()).toEqual([
      { ...lines[0], status: "failed" },
    ]);
    expect(await repo.listLedgerEntries()).toHaveLength(2);
    expect(await repo.listPayoutLineResults()).toEqual([saved]);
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

// 内存版的 ForPayout 从密文解出完整账号，不直接用存着的明文（#1461）：与 PG
// 一致，换密钥时同样报错——付款路由的错误路径才能在 fake 上测。
describe("InMemoryRepository listWorkerBankAccountsForPayout 走真解密（#1461）", () => {
  afterEach(() => {
    // 密钥配置不能漏到别的用例里。
    vi.unstubAllEnvs();
  });

  it("换一把密钥读取：抛解密失败的固定文案，不带账号和户名，也不挂 cause", async () => {
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64219991360",
      role: "worker",
    });
    const secretAccount = "12-3456-7654367-000";
    const savedAt = new Date("2026-12-14T08:00:00.000Z");
    await repo.saveWorkerBankAccount(
      {
        userId: worker.id,
        accountName: "Secret Holder",
        accountNumber: secretAccount,
      },
      savedAt,
    );
    // ForPayout 返回解密后的完整账号（#1461），不是 save 返回的掩码。
    expect(await repo.listWorkerBankAccountsForPayout()).toEqual([
      {
        userId: worker.id,
        accountName: "Secret Holder",
        accountNumber: secretAccount,
        updatedAt: savedAt,
      },
    ]);

    // 同一个版本号、换一把密钥：密文解不开。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", testBankAccountKey(1, 0x22));
    const caught = await repo.listWorkerBankAccountsForPayout().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.message).toBe(
      "银行账号解密失败：密钥不对、密文被篡改，或不属于这个 Worker",
    );
    expect(error.cause).toBeUndefined();
    for (const text of [String(error), error.message, error.stack ?? ""]) {
      expect(text).not.toContain(secretAccount);
      expect(text).not.toContain("Secret");
      expect(text).not.toContain("Holder");
    }

    // 只影响 ForPayout：get / list 读掩码（#1463），不依赖密钥，也不带完整账号。
    const expectedMasked = {
      userId: worker.id,
      accountName: "Secret Holder",
      accountNumberMasked: maskNzBankAccount(secretAccount),
      updatedAt: savedAt,
    };
    expect(await repo.getWorkerBankAccount(worker.id)).toEqual(expectedMasked);
    expect(await repo.listWorkerBankAccounts()).toEqual([expectedMasked]);
  });
});
