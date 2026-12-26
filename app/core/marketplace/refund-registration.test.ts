// 网关外退款登记 core 命令的测试（#2133，#1995，ADR 0018）：退款号 /
// 原因的输入校验（恶意输入用例集）、向网关核对的各拒绝路径（拒绝时
// 两张表都不写）、写库只在 exclusive("advance") 锁内（与退款派发规则
// 同锁，去掉锁就变红）。存储层同一事务与冲突语义的细节在 #2122 的
// 契约与两侧测试里；财务权限门禁与页面由后续子票接上。

import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../fakes";
import { withInstantPayment } from "../fakes/instant-payment";
import type {
  ExternalRefundRegistration,
  GatewayRefundShortfallRecord,
} from "../ports";
import { createMarketplace, type Marketplace, type PublishJobInput } from "../marketplace";
import {
  type RefundRegistrationError,
  type RefundRegistrationErrorCode,
  type RegisterExternalRefundInput,
  expectedSplitPartAmount,
  isRefundRegistrationError,
  parseStripeRefundId,
} from "./refund-registration";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../../test/malicious-inputs";

// vi.spyOn 用完就还原：不还原的话替身会漏到后面的用例，真正的失败
// 日志被吞掉、断言「没被调用」也会空过（口径同 refund-dispatch.test.ts）
afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = new Date("2026-12-18T08:00:00.000Z");
const START = new Date("2026-12-19T08:00:00.000Z");
const END = new Date("2026-12-20T12:00:00.000Z");
const REASON = "Refunded manually in the Stripe dashboard";
const OPERATOR = "op1";

/**
 * 测试用的仓库：暴露 protected 的审计记录列表（#1995 约定不改端口，
 * 在测试文件里写子类出口），顺带记录每次 exclusive 的 key 与
 * registerExternalRefund 调用时是否在锁里——锁的两条断言靠它们。
 */
class TestRepository extends InMemoryRepository {
  readonly lockKeys: ("payout" | "advance")[] = [];
  readonly registerCallsInLock: boolean[] = [];
  private inLock = false;

  override exclusive<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
  ): Promise<T> {
    this.lockKeys.push(key);
    // 在锁真正开始执行时置位（不是调用 exclusive 时）：排队等锁期间
    // 不算在锁里（#2139 代理验收补充）。
    return super.exclusive(key, async () => {
      const wasInLock = this.inLock;
      this.inLock = true;
      try {
        return await fn();
      } finally {
        this.inLock = wasInLock;
      }
    });
  }

  /** 当前是否在 exclusive 的回调里（网关调用不得发生在锁内）。 */
  get locked(): boolean {
    return this.inLock;
  }

  override async registerExternalRefund(
    input: ExternalRefundRegistration,
  ): Promise<
    { ok: true } | { ok: false; reason: "duplicateRefundId" | "alreadyRecorded" }
  > {
    this.registerCallsInLock.push(this.inLock);
    return super.registerExternalRefund(input);
  }

  /** registerExternalRefundPart 的锁内标记（口径同 registerCallsInLock）。 */
  readonly registerPartCallsInLock: boolean[] = [];

  /** 拆分路径（#2096）的写库出口：同样记录是否在锁里。 */
  override async registerExternalRefundPart(
    input: ExternalRefundRegistration,
  ): Promise<
    { ok: true } | { ok: false; reason: "duplicateRefundId" | "alreadyRecorded" }
  > {
    this.registerPartCallsInLock.push(this.inLock);
    return super.registerExternalRefundPart(input);
  }

  /** 审计表 gateway_refund_registrations 的测试出口。 */
  externalRefundRegistrationList(): readonly ExternalRefundRegistration[] {
    return this.externalRefundRegistrations;
  }

  /** 差额表 gateway_refund_shortfalls 的测试出口（#2274）。 */
  gatewayRefundShortfallList(): GatewayRefundShortfallRecord[] {
    return [...this.gatewayRefundShortfalls.values()];
  }
}

async function setup() {
  const clock = new FakeClock(NOW);
  const repo = new TestRepository();
  const payments = new FakePaymentGateway();
  const marketplace = withInstantPayment(
    createMarketplace({
      clock,
      repo,
      payments,
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    }),
  );
  return { clock, repo, payments, marketplace };
}

/**
 * 发布并把 Fake 意图推进到 succeeded（口径同 refund-dispatch.test.ts 的
 * publishPaid：withInstantPayment 只落账转 open，不把 Fake 意图改成
 * succeeded）。
 */
async function publishPaid(
  marketplace: Marketplace,
  payments: FakePaymentGateway,
  requesterId: string,
) {
  const job = await marketplace.publishJob(publishInput(requesterId));
  const intent = payments.paymentIntents.find((item) => item.jobId === job.id);
  if (intent === undefined) {
    throw new Error(`payment intent for job ${job.id} not found`);
  }
  await payments.succeed(intent.id);
  return { job, intentId: intent.id };
}

function publishInput(requesterId: string): PublishJobInput {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    categoryId: "plumbing",
    timeWindow: { start: START, end: END },
  };
}

/**
 * 不经业务命令、直接在账本里造一条退给 Requester 的分录（口径同
 * refund-dispatch.test.ts）：listRegistrableRefundEntries 认的形状
 * （to = REQUESTER:*、from = SECURED:*）。
 */
function appendRefundEntry(
  repo: TestRepository,
  jobId: string,
  requesterId: string,
  amount: number,
) {
  return repo.appendLedgerEntry({
    at: NOW,
    from: `SECURED:${jobId}`,
    to: `REQUESTER:${requesterId}`,
    amount,
    jobId,
    memo: "Refund Secured Amount",
  });
}

/** Stripe 形状的退款号：re_ 后跟 32 个十六进制字符。 */
function refundIdLike(): string {
  return `re_${randomUUID().replaceAll("-", "")}`;
}

/**
 * 标准种子：已付款的 Job + 一条金额 10_000 的待登记退款分录 + 网关上
 * 一笔已成功、退在该 Job 首次付款上的外退款。除成功用例外的每条用例
 * 从这里出发，改坏一个字段制造对应的拒绝。
 */
async function seedRegistrable(
  repo: TestRepository,
  marketplace: Marketplace,
  payments: FakePaymentGateway,
  requesterId = "r1",
  entryAmount = 10_000,
) {
  const { job, intentId } = await publishPaid(marketplace, payments, requesterId);
  const entry = await appendRefundEntry(repo, job.id, requesterId, entryAmount);
  const refundId = refundIdLike();
  await payments.seedExternalRefund({
    id: refundId,
    paymentIntentId: intentId,
    amount: entryAmount,
    status: "succeeded",
  });
  return { jobId: job.id, entryId: entry.id, intentId, refundId, entryAmount };
}

/**
 * 拆分路径的标准种子（#2096）：已付款的 Job + 一笔在分录产生前已生效、
 * PI 已 succeeded 的加价 Top-up（实收 5_280）+ 一条金额 10_000 的待登记
 * 退款分录（分录 at = NOW > 生效时间 → path = split）+ 网关上一笔已
 * 成功、退在该 Top-up PI 上的外退款（金额 = 该来源本应退的 5_280）。
 */
async function seedSplitRegistrable(
  repo: TestRepository,
  marketplace: Marketplace,
  payments: FakePaymentGateway,
  overrides: { topUpAppliedAt?: Date; refundAmount?: number } = {},
) {
  const { job } = await publishPaid(marketplace, payments, "r1");
  const saved = await repo.savePendingTopUp({
    jobId: job.id,
    kind: "price_change",
    // 转 applied 的前提：期望现价 + amount 必须正好等于 newPrice
    newPrice: 10_000 + 5_000,
    amount: 5_000,
    fee: 280,
  });
  const topUpIntent = await payments.createTopUpPaymentIntent({
    jobId: job.id,
    topUpId: saved.id,
    amount: 5_000 + 280,
  });
  await payments.succeed(topUpIntent.id);
  await repo.setTopUpPaymentIntent(saved.id, topUpIntent.id);
  const applied = await repo.applyTopUpPriceChange(
    saved.id,
    { status: "open", price: 10_000 },
    [],
    overrides.topUpAppliedAt ?? new Date(NOW.getTime() - 60_000),
  );
  // Top-up 确实生效：否则后面登记的拒绝 / 成功都说明不了拆分路径
  expect(applied).toBeDefined();
  const entry = await appendRefundEntry(repo, job.id, "r1", 10_000);
  const refundId = refundIdLike();
  await payments.seedExternalRefund({
    id: refundId,
    paymentIntentId: topUpIntent.id,
    amount: overrides.refundAmount ?? 5_280,
    status: "succeeded",
  });
  return {
    jobId: job.id,
    entryId: entry.id,
    topUpIntentId: topUpIntent.id,
    refundId,
  };
}

function registrationInput(overrides: {
  jobId?: unknown;
  ledgerEntryId?: unknown;
  refundId?: unknown;
  reason?: unknown;
  acceptShortfall?: unknown;
}): RegisterExternalRefundInput {
  return {
    jobId: overrides.jobId,
    ledgerEntryId: overrides.ledgerEntryId,
    refundId: overrides.refundId,
    reason: overrides.reason ?? REASON,
    operatorId: OPERATOR,
    ...("acceptShortfall" in overrides
      ? { acceptShortfall: overrides.acceptShortfall }
      : {}),
  };
}

/**
 * 断言拒绝：错误类型与 code，且三张表（gateway_refunds、差额表与审计
 * 表）都没写、存储层的 registerExternalRefund 没被调（核对在进锁前就
 * 拒绝）。返回抛出的错误，供调用方再断言 refundAmount 等附带字段。
 */
async function expectRejected(
  marketplace: Marketplace,
  repo: TestRepository,
  input: RegisterExternalRefundInput,
  code: RefundRegistrationErrorCode,
): Promise<RefundRegistrationError> {
  const refundsBefore = await repo.listGatewayRefunds();
  const shortfallsBefore = repo.gatewayRefundShortfallList();
  const storageSpy = vi.spyOn(repo, "registerExternalRefund");
  const registrationsBefore = repo.externalRefundRegistrationList().length;
  const error: unknown = await marketplace
    .registerExternalRefund(input)
    .then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  expect(isRefundRegistrationError(error)).toBe(true);
  expect(
    isRefundRegistrationError(error) ? error.code : undefined,
  ).toBe(code);
  expect(await repo.listGatewayRefunds()).toEqual(refundsBefore);
  expect(repo.gatewayRefundShortfallList()).toEqual(shortfallsBefore);
  expect(repo.externalRefundRegistrationList()).toHaveLength(
    registrationsBefore,
  );
  expect(storageSpy).not.toHaveBeenCalled();
  if (!isRefundRegistrationError(error)) {
    throw new Error("unreachable: asserted above");
  }
  return error;
}

/**
 * 拆分路径的拒绝断言（口径同 expectRejected）：错误类型与 code，且
 * parts、gateway_refunds 与审计表都没写、存储层的
 * registerExternalRefundPart 没被调。
 */
async function expectSplitRejected(
  marketplace: Marketplace,
  repo: TestRepository,
  input: RegisterExternalRefundInput,
  code: RefundRegistrationErrorCode,
  jobId: string,
) {
  const refundsBefore = await repo.listGatewayRefunds();
  const partsBefore = await repo.listGatewayRefundParts([jobId]);
  const storageSpy = vi.spyOn(repo, "registerExternalRefundPart");
  const registrationsBefore = repo.externalRefundRegistrationList().length;
  const error: unknown = await marketplace
    .registerExternalRefund(input)
    .then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  expect(isRefundRegistrationError(error)).toBe(true);
  expect(
    isRefundRegistrationError(error) ? error.code : undefined,
  ).toBe(code);
  expect(await repo.listGatewayRefunds()).toEqual(refundsBefore);
  expect(await repo.listGatewayRefundParts([jobId])).toEqual(partsBefore);
  expect(repo.externalRefundRegistrationList()).toHaveLength(
    registrationsBefore,
  );
  expect(storageSpy).not.toHaveBeenCalled();
}

describe("parseStripeRefundId × 恶意输入用例集", () => {
  it.each(controlChars)("$label：回落 undefined", ({ value }) => {
    expect(parseStripeRefundId(value)).toBeUndefined();
  });

  it.each(slashBackslash)("$label：回落 undefined", ({ value }) => {
    expect(parseStripeRefundId(value)).toBeUndefined();
  });

  it.each(protocolAndAt)("$label：回落 undefined", ({ value }) => {
    expect(parseStripeRefundId(value)).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：回落 undefined", ({ value }) => {
    expect(parseStripeRefundId(value)).toBeUndefined();
  });

  it.each(fullWidthDigits)("$label：回落 undefined", ({ value }) => {
    expect(parseStripeRefundId(value)).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：回落 undefined", ({ value }) => {
    expect(parseStripeRefundId(value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：回落 undefined", ({ value }) => {
    expect(parseStripeRefundId(value)).toBeUndefined();
  });

  // 不可见字符与 bidi 控制拼在合法前缀之后：只有白名单正则能挡住
  // （#2139 代理验收补充）
  it.each([...invisibleAndBidi, ...invisibleFormatting])(
    "re_1A 后接 $label：回落 undefined",
    ({ value }) => {
      expect(parseStripeRefundId(`re_1A${value}`)).toBeUndefined();
    },
  );

  it("合法 re_ 退款号：原样返回（字母数字下划线，上限 250 字符）", () => {
    expect(parseStripeRefundId("re_1nAbC_Z09")).toBe("re_1nAbC_Z09");
    expect(parseStripeRefundId(`re_${"a".repeat(250)}`)).toBe(
      `re_${"a".repeat(250)}`,
    );
  });

  it.each([
    { label: "re_ 后拼控制字符 NUL", value: "re_\u0000abc" },
    { label: "re_ 后拼反斜杠", value: "re_a\\b" },
    { label: "re_ 后拼斜杠", value: "re_a//b" },
    { label: "re_ 后拼协议形式", value: "re_javascript:alert(1)" },
    { label: "re_ 后拼 @ 形式", value: "re_a@b" },
    { label: "re_ 后拼全角字符", value: "re_ＡＢＣ１２３" },
    { label: "re_ 后拼零宽字符", value: "re_a​b" },
    { label: "re_ 后拼空格", value: "re_a b" },
    { label: "re_ 后拼连字符", value: "re_a-b" },
    { label: "re_ 后拼换行", value: "re_a\nb" },
    { label: "超过 250 字符的后缀", value: `re_${"a".repeat(251)}` },
    { label: "只有 re_ 前缀", value: "re_" },
  ])("$label：回落 undefined", ({ value }) => {
    expect(parseStripeRefundId(value)).toBeUndefined();
  });
});

describe("expectedSplitPartAmount（#2096，续退重算的同一口径，#2088）", () => {
  const base = {
    sourceAmount: 5_280,
    sourceRefunded: 0,
    entryRemaining: 10_000,
    countedRefund: false,
    refundAmount: 5_280,
  };

  it("来源没退过：该来源本应退的就是实收 5_280", () => {
    expect(expectedSplitPartAmount(base)).toBe(5_280);
  });

  it("来源已退过一部分：只补实收减已退的差额", () => {
    expect(
      expectedSplitPartAmount({ ...base, sourceRefunded: 1_000 }),
    ).toBe(4_280);
  });

  it("分录剩余更小时封顶到剩余：来源的余额留给派发规则接着退", () => {
    expect(
      expectedSplitPartAmount({ ...base, entryRemaining: 2_000 }),
    ).toBe(2_000);
  });

  it("webhook 先到（这笔已被 external 事件计入已退）：把这笔加回来，不扣第二次", () => {
    expect(
      expectedSplitPartAmount({
        ...base,
        sourceRefunded: 5_280,
        countedRefund: true,
      }),
    ).toBe(5_280);
  });

  it("已退超过实收（超退的极端数据）：可退余额下限 0，不再算出负数", () => {
    expect(
      expectedSplitPartAmount({ ...base, sourceRefunded: 6_000 }),
    ).toBe(0);
    // webhook 计入时按加回这笔之后算：5_280 − 6_000 + 5_280 = 4_560
    expect(
      expectedSplitPartAmount({
        ...base,
        sourceRefunded: 6_000,
        countedRefund: true,
      }),
    ).toBe(4_560);
  });

  it("两个约束同时起作用：取可退余额与分录剩余里更小的那个", () => {
    expect(
      expectedSplitPartAmount({
        ...base,
        sourceRefunded: 3_000,
        entryRemaining: 1_500,
      }),
    ).toBe(1_500);
  });
});

describe("registerExternalRefund 输入校验（不查库、不查网关就拒）", () => {
  it.each(nonStrings)("$label 当 jobId：invalidInput", async ({ value }) => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const gatewaySpy = vi.spyOn(payments, "getRefund");
    await expectRejected(
      marketplace,
      repo,
      registrationInput({
        jobId: value,
        ledgerEntryId: entryId,
        refundId,
      }),
      "invalidInput",
    );
    expect(gatewaySpy).not.toHaveBeenCalled();
  });

  it.each(nonStrings)(
    "$label 当 ledgerEntryId：invalidInput",
    async ({ value }) => {
      const { repo, payments, marketplace } = await setup();
      const { jobId, refundId } = await seedRegistrable(
        repo,
        marketplace,
        payments,
      );
      await expectRejected(
        marketplace,
        repo,
        registrationInput({ jobId, ledgerEntryId: value, refundId }),
        "invalidInput",
      );
    },
  );

  it.each([
    { label: "ch_ 开头的收款意图 id", value: "ch_1ABC" },
    { label: "缺 re_ 前缀", value: "refund_1ABC" },
    { label: "只有 re_ 前缀", value: "re_" },
    { label: "re_ 后带连字符", value: "re_a-b" },
  ])("退款号 $label：invalidRefundId", async ({ value }) => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId } = await seedRegistrable(repo, marketplace, payments);
    const gatewaySpy = vi.spyOn(payments, "getRefund");
    await expectRejected(
      marketplace,
      repo,
      registrationInput({ jobId, ledgerEntryId: entryId, refundId: value }),
      "invalidRefundId",
    );
    expect(gatewaySpy).not.toHaveBeenCalled();
  });

  it.each([
    { label: "数字 42", value: 42 },
    { label: "空串", value: "" },
    { label: "只有空白", value: "   " },
    { label: "含控制字符 NUL", value: "Stripe\u0000refund" },
    { label: "含换行（单行文本）", value: "line1\nline2" },
    { label: "超过 500 字符", value: "r".repeat(501) },
  ])("原因 $label：invalidReason", async ({ value }) => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const gatewaySpy = vi.spyOn(payments, "getRefund");
    await expectRejected(
      marketplace,
      repo,
      registrationInput({
        jobId,
        ledgerEntryId: entryId,
        refundId,
        reason: value,
      }),
      "invalidReason",
    );
    expect(gatewaySpy).not.toHaveBeenCalled();
  });

  it("operatorId 为空：直接拒绝（调用方约定，非用户输入）", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const refundsBefore = await repo.listGatewayRefunds();
    await expect(
      marketplace.registerExternalRefund({
        jobId,
        ledgerEntryId: entryId,
        refundId,
        reason: REASON,
        operatorId: "",
      }),
    ).rejects.toThrow("operator id must not be empty");
    expect(await repo.listGatewayRefunds()).toEqual(refundsBefore);
    expect(repo.externalRefundRegistrationList()).toHaveLength(0);
  });
});

describe("registerExternalRefund 核对拒绝（分录白名单）", () => {
  it("分录属于别的 Job：entryNotRegistrable", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId } = await seedRegistrable(repo, marketplace, payments);
    const { job: otherJob } = await publishPaid(marketplace, payments, "r2");
    await expectRejected(
      marketplace,
      repo,
      registrationInput({
        jobId: otherJob.id,
        ledgerEntryId: entryId,
        refundId: refundIdLike(),
      }),
      "entryNotRegistrable",
    );
  });

  it("分录不是退款分录（Secured Amount 那笔）：entryNotRegistrable", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, refundId } = await seedRegistrable(repo, marketplace, payments);
    const securedEntry = (await repo.listLedgerEntries()).find(
      (entry) => entry.jobId === jobId && entry.to === `SECURED:${jobId}`,
    );
    expect(securedEntry).toBeDefined();
    await expectRejected(
      marketplace,
      repo,
      registrationInput({
        jobId,
        ledgerEntryId: securedEntry?.id,
        refundId,
      }),
      "entryNotRegistrable",
    );
  });

  it("分录已被派发规则记过网关退款：entryNotRegistrable", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, intentId, entryAmount, refundId } =
      await seedRegistrable(repo, marketplace, payments);
    // 派发规则写的 gateway_refunds（口径同 recordGatewayRefund）
    await repo.recordGatewayRefund({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: intentId,
      amount: entryAmount,
      reference: "refund_dispatched",
    });
    await expectRejected(
      marketplace,
      repo,
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
      "entryNotRegistrable",
    );
  });
});

describe("registerExternalRefund 核对拒绝（向网关核对）", () => {
  it("网关上没有这笔退款（手工抄错退款号）：refundNotFound", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId } = await seedRegistrable(repo, marketplace, payments);
    await expectRejected(
      marketplace,
      repo,
      registrationInput({
        jobId,
        ledgerEntryId: entryId,
        refundId: refundIdLike(),
      }),
      "refundNotFound",
    );
  });

  it("网关退款还没成功（pending）：refundNotSucceeded", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, intentId, entryAmount } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const refundId = refundIdLike();
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: intentId,
      amount: entryAmount,
      status: "pending",
    });
    await expectRejected(
      marketplace,
      repo,
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
      "refundNotSucceeded",
    );
  });

  it("网关调用抛错：gatewayUnavailable，错误信息不回显 Stripe 原文", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const secret = "sk_test_51abc_raw_secret_material";
    vi.spyOn(payments, "getRefund").mockRejectedValueOnce(
      new Error(`Stripe: invalid API key ${secret}`),
    );
    const refundsBefore = await repo.listGatewayRefunds();
    const error: unknown = await marketplace
      .registerExternalRefund(
        registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
      )
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
    expect(isRefundRegistrationError(error)).toBe(true);
    expect(
      isRefundRegistrationError(error) ? error.code : undefined,
    ).toBe("gatewayUnavailable");
    expect(isRefundRegistrationError(error) && error.message).not.toContain(
      secret,
    );
    expect(isRefundRegistrationError(error) && error.message).not.toContain(
      "invalid API key",
    );
    expect(await repo.listGatewayRefunds()).toEqual(refundsBefore);
    expect(repo.externalRefundRegistrationList()).toHaveLength(0);
  });
});

describe("registerExternalRefund 核对拒绝（资金来源与金额）", () => {
  it("原路径仍只认首次付款：Top-up 在分录产生之后才生效（#2087 固定规则），退在它的 PI 上：paymentNotOfJob", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { jobId, entryId, entryAmount } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    // 造一笔已 applied、PI 已 succeeded 的加价 Top-up（口径同
    // refund-dispatch.test.ts 的 applyPaidTopUp），生效时间晚于分录 at
    //（NOW）：分录按固定规则走原路径，只认首次付款
    const saved = await repo.savePendingTopUp({
      jobId,
      kind: "price_change",
      // 转 applied 的前提：期望现价 + amount 必须正好等于 newPrice
      newPrice: 10_000 + 5_000,
      amount: 5_000,
      fee: 280,
    });
    const intent = await payments.createTopUpPaymentIntent({
      jobId,
      topUpId: saved.id,
      amount: 5_000 + 280,
    });
    await payments.succeed(intent.id);
    await repo.setTopUpPaymentIntent(saved.id, intent.id);
    const applied = await repo.applyTopUpPriceChange(
      saved.id,
      { status: "open", price: 10_000 },
      [],
      new Date(clock.now().getTime() + 60_000),
    );
    // Top-up 确实生效（只是晚于分录）：拒绝说明的是「生效晚于分录的
    // Top-up 不进这条分录的资金来源」，不是 PI 对不上
    expect(applied).toBeDefined();
    const sources = (await repo.getJobFundingSources([jobId])).get(jobId) ?? [];
    expect(sources).toContainEqual(
      expect.objectContaining({ kind: "top_up", paymentIntentId: intent.id }),
    );
    // 分录是原路径（path = original）；退款退在 Top-up 的 PI 上、金额
    // 与分录相等：走到资金来源核对才拒
    expect(
      (await repo.listRegistrableRefundEntries(jobId)).find(
        (candidate) => candidate.id === entryId,
      )?.path,
    ).toBe("original");
    const refundId = refundIdLike();
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: intent.id,
      amount: entryAmount,
      status: "succeeded",
    });
    await expectRejected(
      marketplace,
      repo,
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
      "paymentNotOfJob",
    );
  });

  it("Job 没有首次付款（付款记录还没拿到 PI）：paymentNotOfJob", async () => {
    const { repo, payments, marketplace } = await setup();
    // 直接落一条 pendingPayment 的 Job 与付款记录：没有 PI，资金来源里
    // 没有首次付款
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: "r2",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        timeWindow: { start: START, end: END },
        status: "pendingPayment",
        publishedAt: NOW,
      },
      { price: 10_000, fee: 530 },
    );
    const entry = await appendRefundEntry(repo, job.id, "r2", 10_000);
    const refundId = refundIdLike();
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: "pi_only_topup",
      amount: 10_000,
      status: "succeeded",
    });
    // 确认走的是「没有首次付款」这一支，而不是 PI 对不上（#2139 代理
    // 验收补充）
    const sources =
      (await repo.getJobFundingSources([job.id])).get(job.id) ?? [];
    expect(sources.some((source) => source.kind === "initial_payment")).toBe(
      false,
    );
    await expectRejected(
      marketplace,
      repo,
      registrationInput({ jobId: job.id, ledgerEntryId: entry.id, refundId }),
      "paymentNotOfJob",
    );
  });

  it("退款退在别的 Job 的首次付款上：paymentNotOfJob", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId } = await seedRegistrable(repo, marketplace, payments);
    const { intentId: otherIntentId } = await publishPaid(
      marketplace,
      payments,
      "r2",
    );
    const refundId = refundIdLike();
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: otherIntentId,
      amount: 10_000,
      status: "succeeded",
    });
    await expectRejected(
      marketplace,
      repo,
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
      "paymentNotOfJob",
    );
  });

  // 10_001 是只多 1 分的边界（#2313 代理验收补）：「大于」判断写松
  // 一分，这笔就会既不算大于也不算小于、按退款金额落库。
  it.each([
    ["不带 acceptShortfall", {}, 10_100],
    ["带 acceptShortfall: true", { acceptShortfall: true }, 10_100],
    ["不带 acceptShortfall、只多 1 分", {}, 10_001],
    ["带 acceptShortfall: true、只多 1 分", { acceptShortfall: true }, 10_001],
  ] as const)(
    "网关退款金额大于分录金额（%s）：amountMismatch、不可确认、不写库",
    async (_label, extra, refundAmount) => {
      const { repo, payments, marketplace } = await setup();
      const { jobId, entryId, intentId } = await seedRegistrable(
        repo,
        marketplace,
        payments,
      );
      const refundId = refundIdLike();
      await payments.seedExternalRefund({
        id: refundId,
        paymentIntentId: intentId,
        amount: refundAmount,
        status: "succeeded",
      });
      const error = await expectRejected(
        marketplace,
        repo,
        registrationInput({
          jobId,
          ledgerEntryId: entryId,
          refundId,
          ...extra,
        }),
        "amountMismatch",
      );
      expect(error.shortfallConfirmable).toBeUndefined();
      expect(error.refundAmount).toBe(refundAmount);
    },
  );

  it.each([
    ["NaN", Number.NaN],
    ["0", 0],
    ["小数", 9_999.5],
  ])(
    "网关退款金额不是正整数（%s）：amountMismatch、不可确认、不写库（#2313 代理验收）",
    async (_label, refundAmount) => {
      const { repo, payments, marketplace } = await setup();
      const { jobId, entryId, intentId } = await seedRegistrable(
        repo,
        marketplace,
        payments,
      );
      const refundId = refundIdLike();
      await payments.seedExternalRefund({
        id: refundId,
        paymentIntentId: intentId,
        amount: refundAmount,
        status: "succeeded",
      });
      const error = await expectRejected(
        marketplace,
        repo,
        registrationInput({
          jobId,
          ledgerEntryId: entryId,
          refundId,
          acceptShortfall: true,
        }),
        "amountMismatch",
      );
      expect(error.shortfallConfirmable).toBeUndefined();
    },
  );

  it("网关退款金额小于分录金额、未确认：amountMismatch，错误带 refundAmount 与可确认标记", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, intentId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const refundId = refundIdLike();
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: intentId,
      amount: 9_900,
      status: "succeeded",
    });
    const error = await expectRejected(
      marketplace,
      repo,
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
      "amountMismatch",
    );
    expect(error.refundAmount).toBe(9_900);
    expect(error.shortfallConfirmable).toBe(true);
  });

  it.each([
    ["字符串 \"yes\"", "yes"],
    ["字符串 \"true\"", "true"],
    ["数字 1", 1],
    ["数组 [true]", [true]],
    ["布尔 false", false],
    ["null", null],
  ] as const)("acceptShortfall 是非 true 的值（%s）：按未确认处理，amountMismatch、不写库", async (_label, acceptShortfall) => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, intentId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const refundId = refundIdLike();
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: intentId,
      amount: 9_900,
      status: "succeeded",
    });
    const error = await expectRejected(
      marketplace,
      repo,
      registrationInput({
        jobId,
        ledgerEntryId: entryId,
        refundId,
        acceptShortfall,
      }),
      "amountMismatch",
    );
    expect(error.shortfallConfirmable).toBe(true);
  });

  it("退款不在首次付款上时，即使带 acceptShortfall: true 也按 paymentNotOfJob 拒、不写库", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId } = await seedRegistrable(repo, marketplace, payments);
    const other = await publishPaid(marketplace, payments, "r2");
    const refundId = refundIdLike();
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: other.intentId,
      amount: 9_900,
      status: "succeeded",
    });
    await expectRejected(
      marketplace,
      repo,
      registrationInput({
        jobId,
        ledgerEntryId: entryId,
        refundId,
        acceptShortfall: true,
      }),
      "paymentNotOfJob",
    );
  });
});

describe("registerExternalRefund 首次付款上的部分退款（#2274）", () => {
  it("确认差额后同一次写 gateway_refunds（amount = 退款金额）、差额记录与审计表", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { jobId, entryId, intentId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const refundId = refundIdLike();
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: intentId,
      amount: 9_900,
      status: "succeeded",
    });
    const refundsBefore = await repo.listGatewayRefunds();

    await marketplace.registerExternalRefund(
      registrationInput({
        jobId,
        ledgerEntryId: entryId,
        refundId,
        acceptShortfall: true,
      }),
    );

    const refunds = await repo.listGatewayRefunds();
    expect(refunds).toHaveLength(refundsBefore.length + 1);
    expect(refunds.find((item) => item.ledgerEntryId === entryId)).toEqual({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: intentId,
      amount: 9_900,
      reference: refundId,
      createdAt: NOW,
    });
    expect(repo.gatewayRefundShortfallList()).toEqual([
      {
        ledgerEntryId: entryId,
        jobId,
        paymentIntentId: intentId,
        entryAmount: 10_000,
        refundedAmount: 9_900,
        shortfall: 100,
      },
    ]);
    const registrations = repo.externalRefundRegistrationList();
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).toMatchObject({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: intentId,
      amount: 9_900,
      refundId,
      reason: REASON,
      operatorId: OPERATOR,
      at: clock.now(),
    });
    // 差额是终止状态：分录不再出现在待登记列表里
    const after = await repo.listRegistrableRefundEntries(jobId);
    expect(after.map((entry) => entry.id)).not.toContain(entryId);
  });

  it("金额相等时带 acceptShortfall: true 也不写差额记录", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    await marketplace.registerExternalRefund(
      registrationInput({
        jobId,
        ledgerEntryId: entryId,
        refundId,
        acceptShortfall: true,
      }),
    );
    expect(repo.gatewayRefundShortfallList()).toEqual([]);
    expect(
      (await repo.listGatewayRefunds()).find(
        (item) => item.ledgerEntryId === entryId,
      )?.amount,
    ).toBe(10_000);
  });
});

describe("registerExternalRefund 拆分路径（#2096）", () => {
  it("候选带 path=split 与已登记/剩余金额；核对通过后写 gateway_refund_parts 与审计表，原路径那张表不写", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { jobId, entryId, topUpIntentId, refundId } =
      await seedSplitRegistrable(repo, marketplace, payments);

    // 拆分路径的候选形状：Top-up 生效（NOW − 60s）早于分录 at（NOW）
    const candidates = await repo.listRegistrableRefundEntries(jobId);
    expect(candidates).toEqual([
      {
        id: entryId,
        amount: 10_000,
        at: NOW,
        memo: "Refund Secured Amount",
        source: "jobPrice",
        path: "split",
        registeredAmount: 0,
        remainingAmount: 10_000,
      },
    ]);

    await marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );

    // gateway_refund_parts 落一条：金额是该来源本应退的 5_280（实收
    // 5000 + 280），reference 是退款号，created_at 是登记时刻
    expect(await repo.listGatewayRefundParts([jobId])).toEqual([
      {
        ledgerEntryId: entryId,
        jobId,
        paymentIntentId: topUpIntentId,
        amount: 5_280,
        reference: refundId,
        createdAt: clock.now(),
      },
    ]);
    // 原路径的 gateway_refunds 不写
    expect(await repo.listGatewayRefunds()).toEqual([]);
    // 审计表照写
    const registrations = repo.externalRefundRegistrationList();
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).toMatchObject({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: topUpIntentId,
      amount: 5_280,
      refundId,
      reason: REASON,
      operatorId: OPERATOR,
      at: clock.now(),
    });
    // 没退满：分录仍在候选里，带已登记 / 剩余金额
    expect(await repo.listRegistrableRefundEntries(jobId)).toEqual([
      {
        id: entryId,
        amount: 10_000,
        at: NOW,
        memo: "Refund Secured Amount",
        source: "jobPrice",
        path: "split",
        registeredAmount: 5_280,
        remainingAmount: 4_720,
      },
    ]);
  });

  it("退款退在生效晚于分录 at 的 Top-up 上（不进这条分录的资金来源）：paymentNotOfJob", async () => {
    const { repo, payments, marketplace } = await setup();
    const { job } = await publishPaid(marketplace, payments, "r1");
    // 已生效的 Top-up A（分录的资金来源里有它）
    await (async () => {
      const saved = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: 10_000 + 5_000,
        amount: 5_000,
        fee: 280,
      });
      const intent = await payments.createTopUpPaymentIntent({
        jobId: job.id,
        topUpId: saved.id,
        amount: 5_280,
      });
      await payments.succeed(intent.id);
      await repo.setTopUpPaymentIntent(saved.id, intent.id);
      expect(
        await repo.applyTopUpPriceChange(
          saved.id,
          { status: "open", price: 10_000 },
          [],
          new Date(NOW.getTime() - 60_000),
        ),
      ).toBeDefined();
    })();
    const entry = await appendRefundEntry(repo, job.id, "r1", 10_000);
    // 生效晚于分录 at 的 Top-up B：整 Job 的资金来源里有它，这条分录的
    // 资金来源里没有（固定规则按分录 at 筛，#2087）
    const savedB = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: 15_000 + 1_000,
      amount: 1_000,
      fee: 56,
    });
    const intentB = await payments.createTopUpPaymentIntent({
      jobId: job.id,
      topUpId: savedB.id,
      amount: 1_056,
    });
    await payments.succeed(intentB.id);
    await repo.setTopUpPaymentIntent(savedB.id, intentB.id);
    expect(
      await repo.applyTopUpPriceChange(
        savedB.id,
        { status: "open", price: 15_000 },
        [],
        new Date(NOW.getTime() + 60_000),
      ),
    ).toBeDefined();
    // 分录确实是拆分路径（A 已生效），B 的 PI 也确实在整 Job 的资金
    // 来源里：拒绝说明的是生效时间筛掉它，不是退款退在别人的钱上
    expect(
      (await repo.listRegistrableRefundEntries(job.id)).find(
        (candidate) => candidate.id === entry.id,
      )?.path,
    ).toBe("split");
    const allSources =
      (await repo.getJobFundingSources([job.id])).get(job.id) ?? [];
    expect(allSources).toContainEqual(
      expect.objectContaining({
        kind: "top_up",
        paymentIntentId: intentB.id,
      }),
    );
    const refundId = refundIdLike();
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: intentB.id,
      amount: 1_056,
      status: "succeeded",
    });
    await expectSplitRejected(
      marketplace,
      repo,
      registrationInput({ jobId: job.id, ledgerEntryId: entry.id, refundId }),
      "paymentNotOfJob",
      job.id,
    );
  });

  it("该 PaymentIntent 已有 part：alreadyRecorded，parts 与审计表都不多写", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, topUpIntentId, refundId } =
      await seedSplitRegistrable(repo, marketplace, payments);
    await marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );
    const partsAfterFirst = await repo.listGatewayRefundParts([jobId]);
    expect(partsAfterFirst).toHaveLength(1);

    // 同一来源的第二笔退款（新退款号）：该 PI 已有 part，份额已记上
    const secondRefundId = refundIdLike();
    await payments.seedExternalRefund({
      id: secondRefundId,
      paymentIntentId: topUpIntentId,
      amount: 5_280,
      status: "succeeded",
    });
    await expectSplitRejected(
      marketplace,
      repo,
      registrationInput({ jobId, ledgerEntryId: entryId, refundId: secondRefundId }),
      "alreadyRecorded",
      jobId,
    );
    expect(repo.externalRefundRegistrationList()).toHaveLength(1);
  });

  it.each([
    ["小于", 5_000],
    ["大于", 5_281],
  ] as const)("网关退款金额%s该来源本应退的 5_280：amountMismatch", async (_label, refundAmount) => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedSplitRegistrable(
      repo,
      marketplace,
      payments,
      { refundAmount },
    );
    await expectSplitRejected(
      marketplace,
      repo,
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
      "amountMismatch",
      jobId,
    );
  });

  it("网关退款金额小于该来源本应退的金额时，即使带 acceptShortfall: true 也按 amountMismatch 拒，三张表都不写", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedSplitRegistrable(
      repo,
      marketplace,
      payments,
      { refundAmount: 5_000 },
    );
    await expectSplitRejected(
      marketplace,
      repo,
      registrationInput({
        jobId,
        ledgerEntryId: entryId,
        refundId,
        acceptShortfall: true,
      }),
      "amountMismatch",
      jobId,
    );
    expect(repo.gatewayRefundShortfallList()).toEqual([]);
  });

  it("站外退款的 webhook 已把这笔计入已退（external 事件先到）：把这笔加回来，登记照样成功", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { jobId, entryId, topUpIntentId, refundId } =
      await seedSplitRegistrable(repo, marketplace, payments);
    // webhook 先到：refund-ledger 口径下该来源的 refunded 已含这笔 5_280
    await repo.recordGatewayRefundEvent({
      refundId,
      paymentIntentId: topUpIntentId,
      amount: 5_280,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    const sources =
      (await repo.getJobFundingSources([jobId])).get(jobId) ?? [];
    expect(
      sources.find((source) => source.paymentIntentId === topUpIntentId)
        ?.refunded,
    ).toBe(5_280);

    // 不加回来的话 expected = 5_280 − 5_280 = 0，金额核对会把登记拒掉
    await marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );

    expect(await repo.listGatewayRefundParts([jobId])).toEqual([
      {
        ledgerEntryId: entryId,
        jobId,
        paymentIntentId: topUpIntentId,
        amount: 5_280,
        reference: refundId,
        createdAt: clock.now(),
        // webhook 先到的那条事件行是 succeeded，parts 带上它的最新状态（#2946）
        gatewayStatus: "succeeded",
      },
    ]);
  });

  it("同一退款号登记到第二条分录：进锁前就按 amountMismatch 拒（该来源的已退已含第一笔 part，本应退的金额成了 0），parts 与审计表都不多写", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, topUpIntentId, refundId } =
      await seedSplitRegistrable(repo, marketplace, payments);
    await marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );
    const partsAfterFirst = await repo.listGatewayRefundParts([jobId]);

    // 存储层的 duplicateRefundId 在这里到不了：第一笔 part 已把该来源
    // 的已退推到 5_280，金额核对（锁外）先算出 expected = 0 ≠ 5_280。
    // 退款号防重的最后防线在存储层（并发登记、契约测试覆盖），命令层
    // 的核对顺序是先金额后写库。
    const secondEntry = await appendRefundEntry(repo, jobId, "r1", 10_000);
    const error: unknown = await marketplace
      .registerExternalRefund(
        registrationInput({ jobId, ledgerEntryId: secondEntry.id, refundId }),
      )
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
    expect(isRefundRegistrationError(error)).toBe(true);
    expect(
      isRefundRegistrationError(error) ? error.code : undefined,
    ).toBe("amountMismatch");
    expect(await repo.listGatewayRefundParts([jobId])).toEqual(
      partsAfterFirst,
    );
    expect(repo.externalRefundRegistrationList()).toHaveLength(1);
    // 第二条分录自己没被写坏：还是干净的候选
    expect(
      (await repo.listRegistrableRefundEntries(jobId)).find(
        (candidate) => candidate.id === secondEntry.id,
      ),
    ).toMatchObject({ path: "split", registeredAmount: 0, remainingAmount: 10_000 });
  });

  it("写库在 advance 锁内执行、网关核对在锁外（口径同原路径）", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedSplitRegistrable(
      repo,
      marketplace,
      payments,
    );

    const getRefund = payments.getRefund.bind(payments);
    const gatewayCallsInLock: boolean[] = [];
    vi.spyOn(payments, "getRefund").mockImplementation(async (id) => {
      gatewayCallsInLock.push(repo.locked);
      return getRefund(id);
    });

    await marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );

    expect(gatewayCallsInLock).toEqual([false]);
    expect(repo.lockKeys).toEqual(["advance"]);
    expect(repo.registerPartCallsInLock).toEqual([true]);
    expect(repo.registerCallsInLock).toEqual([]);
  });
});

describe("registerExternalRefund 存储层冲突（进锁后由 alreadyRecorded / duplicateRefundId 兜住）", () => {
  it("同一退款号登记到第二条分录：duplicateRefundId，两张表不写", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId, entryAmount } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    await marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );
    const refundsAfterFirst = await repo.listGatewayRefunds();
    expect(refundsAfterFirst).toHaveLength(1);

    // 第二条分录还没有网关记录（白名单放行），退款号却已登记过
    const secondEntry = await appendRefundEntry(repo, jobId, "r1", entryAmount);
    const error: unknown = await marketplace
      .registerExternalRefund(
        registrationInput({ jobId, ledgerEntryId: secondEntry.id, refundId }),
      )
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
    expect(isRefundRegistrationError(error)).toBe(true);
    expect(
      isRefundRegistrationError(error) ? error.code : undefined,
    ).toBe("duplicateRefundId");
    expect(await repo.listGatewayRefunds()).toEqual(refundsAfterFirst);
    expect(repo.externalRefundRegistrationList()).toHaveLength(1);
  });

  it("白名单核对后、写库前派发规则抢先记了分录：alreadyRecorded，审计表不写", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, intentId, entryAmount, refundId } =
      await seedRegistrable(repo, marketplace, payments);
    const registrable = repo.listRegistrableRefundEntries.bind(repo);
    vi.spyOn(repo, "listRegistrableRefundEntries").mockImplementation(
      async (jobId: string) => {
        const entries = await registrable(jobId);
        // 模拟并发窗口：核对分录之后、进锁写库之前，派发规则先调了
        // 网关并落了这条分录的 gateway_refunds
        await repo.recordGatewayRefund({
          ledgerEntryId: entryId,
          jobId,
          paymentIntentId: intentId,
          amount: entryAmount,
          reference: "refund_dispatched",
        });
        return entries;
      },
    );
    const error: unknown = await marketplace
      .registerExternalRefund(
        registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
      )
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
    expect(isRefundRegistrationError(error)).toBe(true);
    expect(
      isRefundRegistrationError(error) ? error.code : undefined,
    ).toBe("alreadyRecorded");
    // 只有派发那条，没有登记写进来的记录；审计表没写
    const refunds = await repo.listGatewayRefunds();
    expect(refunds).toHaveLength(1);
    expect(refunds[0]?.reference).toBe("refund_dispatched");
    expect(repo.externalRefundRegistrationList()).toHaveLength(0);
  });
});

describe("registerExternalRefund 成功", () => {
  it("核对通过后写 gateway_refunds 与审计表：恰多一条，字段与入参都对", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { jobId, entryId, intentId, entryAmount, refundId } =
      await seedRegistrable(repo, marketplace, payments);
    const refundsBefore = await repo.listGatewayRefunds();

    await marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );

    const refunds = await repo.listGatewayRefunds();
    expect(refunds).toHaveLength(refundsBefore.length + 1);
    const record = refunds.find((item) => item.ledgerEntryId === entryId);
    expect(record).toEqual({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: intentId,
      amount: entryAmount,
      reference: refundId,
      createdAt: NOW,
    });
    const registrations = repo.externalRefundRegistrationList();
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).toMatchObject({
      ledgerEntryId: entryId,
      jobId,
      paymentIntentId: intentId,
      amount: entryAmount,
      refundId,
      reason: REASON,
      operatorId: OPERATOR,
      at: clock.now(),
    });
  });

  it("登记后分录不再出现在待登记列表里", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    const before = await repo.listRegistrableRefundEntries(jobId);
    expect(before.map((entry) => entry.id)).toContain(entryId);

    await marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );

    const after = await repo.listRegistrableRefundEntries(jobId);
    expect(after.map((entry) => entry.id)).not.toContain(entryId);
  });
});

describe("exclusive(\"advance\") 锁（与退款派发规则同锁，#2133）", () => {
  it("写库在 advance 锁内执行：只拿一次锁，存储层调用发生在锁里", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );

    const getRefund = payments.getRefund.bind(payments);
    const gatewayCallsInLock: boolean[] = [];
    vi.spyOn(payments, "getRefund").mockImplementation(async (id) => {
      gatewayCallsInLock.push(repo.locked);
      return getRefund(id);
    });

    await marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );

    // 网关调用不在锁内（#2139 代理验收补充）：把 exclusive 外扩到包住
    // 整个流程，这条就红
    expect(gatewayCallsInLock).toEqual([false]);
    // 网关核对在锁外（不占锁），写库那次 exclusive 的 key 是 advance，
    // 且存储层被调时已在锁里。去掉命令里的 exclusive 包装，这条就红：
    // lockKeys 变成空数组、registerCallsInLock 变成 [false]
    expect(repo.lockKeys).toEqual(["advance"]);
    expect(repo.registerCallsInLock).toEqual([true]);
  });

  it("advance 锁被占用时登记等待：锁放开前不写库，放开后才写", async () => {
    const { repo, payments, marketplace } = await setup();
    const { jobId, entryId, refundId } = await seedRegistrable(
      repo,
      marketplace,
      payments,
    );
    let releaseOuter!: () => void;
    const outer = repo.exclusive("advance", async () => {
      await new Promise<void>((resolve) => {
        releaseOuter = resolve;
      });
    });
    const flush = () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    const registration = marketplace.registerExternalRefund(
      registrationInput({ jobId, ledgerEntryId: entryId, refundId }),
    );
    const gatewaySpy = vi.spyOn(payments, "getRefund");
    await flush();
    // 外层锁没放开时网关已核对过：核对不排在锁后面（#2139 代理验收补充）
    expect(gatewaySpy).toHaveBeenCalledTimes(1);
    // 派发规则占着 advance 锁（已调网关、还没落记录）时，登记不写库；
    // 去掉命令里的 exclusive 包装，登记会立刻写库，这条就红
    expect(await repo.listGatewayRefunds()).toHaveLength(0);
    releaseOuter();
    await outer;
    await registration;
    expect(await repo.listGatewayRefunds()).toHaveLength(1);
  });
});
