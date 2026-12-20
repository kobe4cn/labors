// 网关退款作废 core 命令的测试（#2345）：三条放行条件（属于本 Job 本
// 分录、最新事件 failed / canceled、满 24 小时）各自的拒绝路径都断言
// 两张表（gateway_refunds / parts 与作废记录 gateway_refund_voids）不变；
// 校验与写库在 exclusive("advance") 锁内。存储层同一事务与作废语义见
// #2342 / #2343 的契约测试；派发回归在 refund-dispatch.test.ts。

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
import type { GatewayRefundStatus } from "../ports/payments";
import type { GatewayRefundVoidInput } from "../ports";
import { createMarketplace, type Marketplace } from "../marketplace";
import { assertCents } from "../money";
import {
  type GatewayRefundVoidErrorCode,
  type VoidGatewayRefundInput,
  isGatewayRefundVoidError,
  voidableAt,
} from "./refund-void";

afterEach(() => {
  vi.restoreAllMocks();
});

const ISSUED_AT = new Date("2026-12-18T08:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const REASON = "Refund failed on Stripe, re-dispatching";
const OPERATOR = "op-finance";

/** 暴露作废记录与作废行（protected），并记录 voidGatewayRefund 是否在锁里调用。 */
class TestRepository extends InMemoryRepository {
  readonly voidCallsInLock: boolean[] = [];
  private inLock = false;

  override exclusive<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
  ): Promise<T> {
    return super.exclusive(key, async () => {
      const wasInLock = this.inLock;
      this.inLock = key === "advance" || wasInLock;
      try {
        return await fn();
      } finally {
        this.inLock = wasInLock;
      }
    });
  }

  override async voidGatewayRefund(
    input: GatewayRefundVoidInput,
  ): Promise<boolean> {
    this.voidCallsInLock.push(this.inLock);
    return super.voidGatewayRefund(input);
  }

  voidList(): readonly (GatewayRefundVoidInput & { amount: number })[] {
    return [...this.gatewayRefundVoids];
  }

  activePartList() {
    return [...this.gatewayRefundParts.values()];
  }
}

function setup() {
  const clock = new FakeClock(ISSUED_AT);
  const repo = new TestRepository();
  const marketplace: Marketplace = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
  });
  return { clock, repo, marketplace };
}

/** 落一条平台退款（gateway_refunds，createdAt = ISSUED_AT），可选带一条退款事件。 */
async function seedRefund(
  repo: TestRepository,
  status: GatewayRefundStatus | null,
  overrides: { jobId?: string; reference?: string } = {},
) {
  const jobId = overrides.jobId ?? randomUUID();
  const ledgerEntryId = randomUUID();
  const reference = overrides.reference ?? `refund-${randomUUID()}`;
  await repo.recordGatewayRefund({
    ledgerEntryId,
    jobId,
    paymentIntentId: "pi_void",
    amount: 5000,
    reference,
    createdAt: ISSUED_AT,
  });
  if (status !== null) {
    await repo.recordGatewayRefundEvent({
      refundId: reference,
      paymentIntentId: "pi_void",
      amount: 5000,
      origin: "platform",
      status,
      at: ISSUED_AT,
    });
  }
  return { jobId, ledgerEntryId, refundId: reference };
}

function voidInput(
  target: { jobId: unknown; ledgerEntryId: unknown; refundId: unknown },
  reason: unknown = REASON,
): VoidGatewayRefundInput {
  return { ...target, reason, operatorId: OPERATOR };
}

/** 断言拒绝：错误码对，且未作废行与作废记录两张表都不变。 */
async function expectRejected(
  marketplace: Marketplace,
  repo: TestRepository,
  input: VoidGatewayRefundInput,
  code: GatewayRefundVoidErrorCode,
) {
  const refundsBefore = await repo.listGatewayRefunds();
  const partsBefore = repo.activePartList();
  const voidsBefore = repo.voidList().length;
  const error: unknown = await marketplace.voidGatewayRefund(input).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(isGatewayRefundVoidError(error)).toBe(true);
  expect(isGatewayRefundVoidError(error) ? error.code : undefined).toBe(code);
  expect(await repo.listGatewayRefunds()).toEqual(refundsBefore);
  expect(repo.activePartList()).toEqual(partsBefore);
  expect(repo.voidList()).toHaveLength(voidsBefore);
}

describe("voidableAt", () => {
  it("等于 createdAt 加 24 小时", () => {
    expect(voidableAt(ISSUED_AT)).toEqual(
      new Date("2026-12-19T08:00:00.000Z"),
    );
  });
});

describe("voidGatewayRefund：放行", () => {
  it.each(["failed", "canceled"] as const)(
    "最新事件 %s、正好满 24 小时：作废行移出可作废列表，作废记录写明操作人、原因、时刻与金额，写库在 advance 锁内",
    async (status) => {
      const { clock, repo, marketplace } = setup();
      const target = await seedRefund(repo, status);
      clock.advance(24 * HOUR);

      await marketplace.voidGatewayRefund(voidInput(target));

      expect(await repo.listVoidableGatewayRefunds(target.jobId)).toEqual([]);
      expect(await repo.listGatewayRefunds()).toEqual([]);
      expect(repo.voidList()).toEqual([
        expect.objectContaining({
          ledgerEntryId: target.ledgerEntryId,
          refundId: target.refundId,
          operatorId: OPERATOR,
          reason: REASON,
          at: new Date("2026-12-19T08:00:00.000Z"),
          amount: 5000,
        }),
      ]);
      expect(repo.voidCallsInLock).toEqual([true]);
    },
  );

  it("parts 行按它自己的 createdAt 计 24 小时（#2276 Q2）", async () => {
    const { clock, repo, marketplace } = setup();
    const jobId = randomUUID();
    const ledgerEntryId = randomUUID();
    const partIssuedAt = new Date(ISSUED_AT.getTime() + 2 * HOUR);
    await repo.recordGatewayRefundPart({
      ledgerEntryId,
      jobId,
      paymentIntentId: "pi_topup",
      amount: 1200,
      reference: "refund-part-1",
      createdAt: partIssuedAt,
    });
    await repo.recordGatewayRefundEvent({
      refundId: "refund-part-1",
      paymentIntentId: "pi_topup",
      amount: 1200,
      origin: "platform",
      status: "failed",
      at: partIssuedAt,
    });
    const target = { jobId, ledgerEntryId, refundId: "refund-part-1" };

    // 距 ISSUED_AT 已满 24 小时，但距 part 的 createdAt 还差 2 小时
    clock.advance(24 * HOUR);
    await expectRejected(marketplace, repo, voidInput(target), "tooEarly");

    clock.advance(2 * HOUR);
    await marketplace.voidGatewayRefund(voidInput(target));
    expect(repo.activePartList()).toEqual([]);
    expect(repo.voidList()).toEqual([
      expect.objectContaining({ refundId: "refund-part-1", amount: 1200 }),
    ]);
  });
});

describe("voidGatewayRefund：拒绝时两张表都不变", () => {
  it("没有退款事件：noRefundEvent", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, null);
    clock.advance(48 * HOUR);
    await expectRejected(marketplace, repo, voidInput(target), "noRefundEvent");
  });

  it("最新事件是 succeeded：refundNotFailed", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "succeeded");
    clock.advance(48 * HOUR);
    await expectRejected(marketplace, repo, voidInput(target), "refundNotFailed");
  });

  it("最新事件是 pending：refundNotFailed", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "pending");
    clock.advance(48 * HOUR);
    await expectRejected(marketplace, repo, voidInput(target), "refundNotFailed");
  });

  it("failed 但只过了 23 小时 59 分：tooEarly", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    clock.advance(24 * HOUR - 60 * 1000);
    await expectRejected(marketplace, repo, voidInput(target), "tooEarly");
  });

  it("24 小时按调用时的时钟现算：先 tooEarly，时钟推进到满 24 小时再调就放行", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    clock.advance(24 * HOUR - 1);
    await expectRejected(marketplace, repo, voidInput(target), "tooEarly");
    clock.advance(1);
    await marketplace.voidGatewayRefund(voidInput(target));
    expect(repo.voidList()).toHaveLength(1);
  });

  it("已作废过的退款号再作废：refundNotVoidable，作废记录仍只有一条", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    clock.advance(24 * HOUR);
    await marketplace.voidGatewayRefund(voidInput(target));
    await expectRejected(
      marketplace,
      repo,
      voidInput(target),
      "refundNotVoidable",
    );
    expect(repo.voidList()).toHaveLength(1);
  });

  it("校验读到未作废、存储层却已作废（返回 false）：alreadyVoided", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    clock.advance(24 * HOUR);
    const stale = await repo.listVoidableGatewayRefunds(target.jobId);
    await marketplace.voidGatewayRefund(voidInput(target));
    vi.spyOn(repo, "listVoidableGatewayRefunds").mockResolvedValue(stale);
    await expectRejected(marketplace, repo, voidInput(target), "alreadyVoided");
  });

  // #2368 代理验收补充：封顶后的部分退款落了差额记录，派发规则把这条
  // 分录当已处理，作废后不会重新派发；命令要拒绝，不能让财务以为已重派。
  it("分录有退款差额记录（封顶后的部分退款）：hasShortfall", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: target.ledgerEntryId,
      jobId: target.jobId,
      paymentIntentId: "pi_void",
      entryAmount: assertCents(8000),
      refundedAmount: assertCents(5000),
      shortfall: assertCents(3000),
    });
    clock.advance(48 * HOUR);
    await expectRejected(marketplace, repo, voidInput(target), "hasShortfall");
  });

  it("同一 Job 别的分录有差额记录：不影响本分录作废", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: randomUUID(),
      jobId: target.jobId,
      paymentIntentId: "pi_void",
      entryAmount: assertCents(8000),
      refundedAmount: assertCents(5000),
      shortfall: assertCents(3000),
    });
    clock.advance(24 * HOUR);
    await marketplace.voidGatewayRefund(voidInput(target));
    expect(repo.voidList()).toHaveLength(1);
  });

  it("退款号属于别的 Job：refundNotVoidable", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    clock.advance(24 * HOUR);
    await expectRejected(
      marketplace,
      repo,
      voidInput({ ...target, jobId: randomUUID() }),
      "refundNotVoidable",
    );
  });

  it("退款号属于本 Job 的别的分录：refundNotVoidable", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    const other = await seedRefund(repo, "failed", { jobId: target.jobId });
    clock.advance(24 * HOUR);
    await expectRejected(
      marketplace,
      repo,
      voidInput({ ...target, refundId: other.refundId }),
      "refundNotVoidable",
    );
  });

  it("不存在的退款号：refundNotVoidable", async () => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    clock.advance(24 * HOUR);
    await expectRejected(
      marketplace,
      repo,
      voidInput({ ...target, refundId: "refund-unknown" }),
      "refundNotVoidable",
    );
  });

  it.each([
    ["jobId", { jobId: 1 }],
    ["ledgerEntryId", { ledgerEntryId: null }],
    ["refundId", { refundId: ["refund-1"] }],
  ])("%s 不是字符串：invalidInput", async (_field, patch) => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    clock.advance(24 * HOUR);
    await expectRejected(
      marketplace,
      repo,
      voidInput({ ...target, ...patch }),
      "invalidInput",
    );
  });

  it.each([
    ["空串", ""],
    ["只有空白", " \t\n "],
    ["非字符串", 42],
  ])("原因是%s：invalidReason", async (_label, reason) => {
    const { clock, repo, marketplace } = setup();
    const target = await seedRefund(repo, "failed");
    clock.advance(24 * HOUR);
    await expectRejected(
      marketplace,
      repo,
      voidInput(target, reason),
      "invalidReason",
    );
  });
});
