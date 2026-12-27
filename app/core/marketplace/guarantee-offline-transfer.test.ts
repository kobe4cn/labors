// Guarantee 线下转账登记 core 命令的测试（#3194）：放行条件（failed /
// canceled、没有 pending、Guarantee 分录、未登记过）各自的拒绝路径都断
// 言登记表不变；放行时字段与金额按失败记录合计、写库在
// exclusive("advance") 锁内；登记成功后同分录的失败退款不可再作废。
// 输入校验另接 app/test/malicious-inputs.ts 的共用用例集（见
// parseGuaranteeOfflineTransferInput 的 describe）。存储层同分录唯一与
// 已登记分录不可作废的语义见 repository-contract（#3055）。

import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
} from "../../test/malicious-inputs";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../fakes";
import type {
  GuaranteeOfflineTransfer,
  VoidableGatewayRefund,
} from "../ports";
import type { GatewayRefundStatus } from "../ports/payments";
import { createMarketplace, type Marketplace } from "../marketplace";
import {
  type GuaranteeOfflineTransferErrorCode,
  type RecordGuaranteeOfflineTransferInput,
  isGuaranteeOfflineTransferError,
  parseGuaranteeOfflineTransferInput,
} from "./guarantee-offline-transfer";
import { isGatewayRefundVoidError } from "./refund-void";

afterEach(() => {
  vi.restoreAllMocks();
});

// Auckland 当地 2026-06-04 20:00（NZST，UTC+12）：今天 = 2026-06-04。
const NOW = new Date("2026-06-04T08:00:00.000Z");
const TODAY = "2026-06-04";
const OPERATOR = "op-finance";
const BANK_REFERENCE = "BK-got-0001";
const NOTE = "wired via bank branch";

/** 暴露作废记录（protected），并记录 recordGuaranteeOfflineTransfer 是否在锁里调用。 */
class TestRepository extends InMemoryRepository {
  readonly recordCallsInLock: boolean[] = [];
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

  override async recordGuaranteeOfflineTransfer(
    input: GuaranteeOfflineTransfer,
  ): Promise<"recorded" | "alreadyRecorded"> {
    this.recordCallsInLock.push(this.inLock);
    return super.recordGuaranteeOfflineTransfer(input);
  }

  voidList() {
    return [...this.gatewayRefundVoids];
  }
}

/**
 * 并发窗口（#3194 ⑥）：预查与可作废列表的读侧都按「登记尚未发生」
 * 返回，写库第二次起返回 alreadyRecorded。存储层 UNIQUE 本身的语义由
 * repository-contract 覆盖，这里只测命令把存储层的 alreadyRecorded
 * 映射成同名错误码、且不写第二行（realOfflineTransfers 走原实现读回）。
 */
class ConcurrentRegistrationRepository extends TestRepository {
  override async listGuaranteeOfflineTransfers(): Promise<
    GuaranteeOfflineTransfer[]
  > {
    return [];
  }

  // 与 fake 的 listVoidableGatewayRefunds 同构，只去掉「已登记分录不在
  // 结果里」的过滤——并发窗口里读侧看不到已发生的登记。
  override async listVoidableGatewayRefunds(
    jobId: string,
  ): Promise<VoidableGatewayRefund[]> {
    const statusOf = (refundId: string): GatewayRefundStatus | null =>
      this.gatewayRefundEvents.get(refundId)?.status ?? null;
    return [
      ...this.gatewayRefunds.values(),
      ...this.gatewayRefundParts.values(),
    ]
      .filter((record) => record.jobId === jobId)
      .map((record) => ({
        ledgerEntryId: record.ledgerEntryId,
        refundId: record.reference,
        amount: record.amount,
        createdAt: record.createdAt ?? new Date(),
        status: statusOf(record.reference),
      }));
  }

  private written = false;

  override async recordGuaranteeOfflineTransfer(
    input: GuaranteeOfflineTransfer,
  ): Promise<"recorded" | "alreadyRecorded"> {
    if (this.written) {
      return "alreadyRecorded";
    }
    this.written = true;
    return super.recordGuaranteeOfflineTransfer(input);
  }

  realOfflineTransfers(jobIds: readonly string[]) {
    return super.listGuaranteeOfflineTransfers(jobIds);
  }
}

function setup(repo: InMemoryRepository = new TestRepository()) {
  const clock = new FakeClock(NOW);
  const marketplace: Marketplace = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
  });
  return { clock, repo: repo as TestRepository, marketplace };
}

/** Guarantee 赔付分录（GUARANTEE → REQUESTER），返回分录 id。 */
async function seedGuaranteeEntry(
  repo: TestRepository,
  jobId: string,
  amount = 12_345,
) {
  const entry = await repo.appendLedgerEntry({
    at: NOW,
    from: "GUARANTEE",
    to: "REQUESTER:requester-1",
    amount,
    jobId,
    memo: "Guarantee payout",
  });
  return entry.id;
}

/**
 * 落一条平台退款（refunds 路走 recordGatewayRefund，parts 路走
 * recordGatewayRefundPart），可选带一条退款事件。
 */
async function seedRefund(
  repo: TestRepository,
  entryId: string,
  jobId: string,
  status: GatewayRefundStatus | null,
  overrides: {
    reference?: string;
    amount?: number;
    path?: "refunds" | "parts";
  } = {},
) {
  const reference = overrides.reference ?? `refund-${randomUUID()}`;
  const amount = overrides.amount ?? 5_000;
  const record = {
    ledgerEntryId: entryId,
    jobId,
    paymentIntentId: "pi_got",
    amount,
    reference,
    createdAt: NOW,
  };
  if (overrides.path === "parts") {
    await repo.recordGatewayRefundPart(record);
  } else {
    await repo.recordGatewayRefund(record);
  }
  if (status !== null) {
    await repo.recordGatewayRefundEvent({
      refundId: reference,
      paymentIntentId: "pi_got",
      amount,
      origin: "platform",
      status,
      at: NOW,
    });
  }
  return reference;
}

function transferInput(
  target: { jobId: unknown; ledgerEntryId: unknown },
  overrides: Partial<RecordGuaranteeOfflineTransferInput> = {},
): RecordGuaranteeOfflineTransferInput {
  return {
    ...target,
    transferDate: TODAY,
    bankReference: BANK_REFERENCE,
    note: NOTE,
    operatorId: OPERATOR,
    ...overrides,
  };
}

/** 断言拒绝：错误码对，登记表不变。 */
async function expectRejected(
  marketplace: Marketplace,
  repo: TestRepository,
  input: RecordGuaranteeOfflineTransferInput,
  code: GuaranteeOfflineTransferErrorCode,
  jobId: string,
) {
  const transfersBefore = await repo.listGuaranteeOfflineTransfers([jobId]);
  const error: unknown = await marketplace.recordGuaranteeOfflineTransfer(
    input,
  ).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(isGuaranteeOfflineTransferError(error)).toBe(true);
  expect(isGuaranteeOfflineTransferError(error) ? error.code : undefined).toBe(
    code,
  );
  expect(await repo.listGuaranteeOfflineTransfers([jobId])).toEqual(
    transfersBefore,
  );
}

describe("recordGuaranteeOfflineTransfer：放行", () => {
  it.each(["failed", "canceled"] as const)(
    "最新事件 %s：登记写入字段齐全（金额取失败记录、at 取时钟），写库在 advance 锁内",
    async (status) => {
      const { repo, marketplace } = setup();
      const jobId = randomUUID();
      const entryId = await seedGuaranteeEntry(repo, jobId, 8_888);
      await seedRefund(repo, entryId, jobId, status, {
        amount: 8_888,
      });

      await marketplace.recordGuaranteeOfflineTransfer(
        transferInput({ jobId, ledgerEntryId: entryId }),
      );

      expect(await repo.listGuaranteeOfflineTransfers([jobId])).toEqual([
        {
          ledgerEntryId: entryId,
          jobId,
          amount: 8_888,
          transferDate: TODAY,
          bankReference: BANK_REFERENCE,
          note: NOTE,
          operatorId: OPERATOR,
          at: NOW,
        },
      ]);
      expect(repo.recordCallsInLock).toEqual([true]);
    },
  );

  it("拆退一段成功一段失败：金额只算失败的分段", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId, 12_345);
    await seedRefund(repo, entryId, jobId, "succeeded", {
      amount: 6_000,
      reference: "re_got_ok",
    });
    await seedRefund(repo, entryId, jobId, "failed", {
      amount: 6_345,
      reference: "re_got_part_failed",
      path: "parts",
    });

    await marketplace.recordGuaranteeOfflineTransfer(
      transferInput({ jobId, ledgerEntryId: entryId }),
    );

    expect(await repo.listGuaranteeOfflineTransfers([jobId])).toEqual([
      expect.objectContaining({ jobId, ledgerEntryId: entryId, amount: 6_345 }),
    ]);
  });

  it("多条失败记录（refunds + parts 各一条，一条 failed 一条 canceled）：金额是合计", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId, 12_345);
    await seedRefund(repo, entryId, jobId, "failed", {
      amount: 12_000,
      reference: "re_got_failed",
    });
    await seedRefund(repo, entryId, jobId, "canceled", {
      amount: 345,
      reference: "re_got_part_canceled",
      path: "parts",
    });

    await marketplace.recordGuaranteeOfflineTransfer(
      transferInput({ jobId, ledgerEntryId: entryId }),
    );

    expect(await repo.listGuaranteeOfflineTransfers([jobId])).toEqual([
      expect.objectContaining({
        jobId,
        ledgerEntryId: entryId,
        amount: 12_345,
      }),
    ]);
  });
});

describe("recordGuaranteeOfflineTransfer：「今天」按 Pacific/Auckland 算", () => {
  // 2026-06-04T13:00Z 时 UTC 还是 06-04，Auckland（NZST，UTC+12）已是
  // 06-05 01:00——两边不在同一天，按 UTC 取日期的实现会在这里露馅。
  const SPLIT_DAY = new Date("2026-06-04T13:00:00.000Z");

  it("Auckland 今天（2026-06-05，UTC 仍是 06-04）放行，登记表多一条", async () => {
    const { clock, repo, marketplace } = setup();
    clock.set(SPLIT_DAY);
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    await seedRefund(repo, entryId, jobId, "failed");

    await marketplace.recordGuaranteeOfflineTransfer(
      transferInput(
        { jobId, ledgerEntryId: entryId },
        { transferDate: "2026-06-05" },
      ),
    );

    expect(await repo.listGuaranteeOfflineTransfers([jobId])).toEqual([
      expect.objectContaining({
        ledgerEntryId: entryId,
        transferDate: "2026-06-05",
      }),
    ]);
  });

  it("Auckland 明天（2026-06-06）：invalidInput 带 transferDate，登记表不变", async () => {
    const { clock, repo, marketplace } = setup();
    clock.set(SPLIT_DAY);
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    await seedRefund(repo, entryId, jobId, "failed");

    const error: unknown = await marketplace
      .recordGuaranteeOfflineTransfer(
        transferInput(
          { jobId, ledgerEntryId: entryId },
          { transferDate: "2026-06-06" },
        ),
      )
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

    expectInvalidField(error, "transferDate");
    expect(await repo.listGuaranteeOfflineTransfers([jobId])).toEqual([]);
  });
});

describe("recordGuaranteeOfflineTransfer：拒绝时登记表不变", () => {
  it.each(["pending", "requires_action"] as const)(
    "有退款最新事件是 %s：pending",
    async (status) => {
      const { repo, marketplace } = setup();
      const jobId = randomUUID();
      const entryId = await seedGuaranteeEntry(repo, jobId);
      await seedRefund(repo, entryId, jobId, "failed");
      await seedRefund(repo, entryId, jobId, status, {
        reference: "re_got_pending",
        path: "parts",
        amount: 1,
      });
      await expectRejected(
        marketplace,
        repo,
        transferInput({ jobId, ledgerEntryId: entryId }),
        "pending",
        jobId,
      );
    },
  );

  it("退款还没有任何事件（最新状态 null）：pending（#3056 决定 1）", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    await seedRefund(repo, entryId, jobId, null);
    await expectRejected(
      marketplace,
      repo,
      transferInput({ jobId, ledgerEntryId: entryId }),
      "pending",
      jobId,
    );
    expect(repo.recordCallsInLock).toEqual([]);
  });

  it("全部 succeeded：notFailed", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    await seedRefund(repo, entryId, jobId, "succeeded");
    await expectRejected(
      marketplace,
      repo,
      transferInput({ jobId, ledgerEntryId: entryId }),
      "notFailed",
      jobId,
    );
  });

  it("没有网关记录：notFailed", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    await expectRejected(
      marketplace,
      repo,
      transferInput({ jobId, ledgerEntryId: entryId }),
      "notFailed",
      jobId,
    );
    expect(repo.recordCallsInLock).toEqual([]);
  });

  it("已作废待重派：notFailed", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    const refundId = await seedRefund(repo, entryId, jobId, "failed");
    expect(
      await repo.voidGatewayRefund({
        ledgerEntryId: entryId,
        refundId,
        operatorId: OPERATOR,
        reason: "re-dispatch",
        at: NOW,
      }),
    ).toBe(true);
    await expectRejected(
      marketplace,
      repo,
      transferInput({ jobId, ledgerEntryId: entryId }),
      "notFailed",
      jobId,
    );
  });

  it("GUARANTEE → PAYABLE 的分录：notGuarantee", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = (
      await repo.appendLedgerEntry({
        at: NOW,
        from: "GUARANTEE",
        to: "PAYABLE:worker-1",
        amount: 12_345,
        jobId,
        memo: "Guarantee funded rework",
      })
    ).id;
    await seedRefund(repo, entryId, jobId, "failed");
    await expectRejected(
      marketplace,
      repo,
      transferInput({ jobId, ledgerEntryId: entryId }),
      "notGuarantee",
      jobId,
    );
  });

  it("SECURED → REQUESTER 的 Job 价格退款分录：notGuarantee", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = (
      await repo.appendLedgerEntry({
        at: NOW,
        from: `SECURED:${jobId}`,
        to: "REQUESTER:requester-1",
        amount: 12_345,
        jobId,
        memo: "Refund Secured Amount",
      })
    ).id;
    await seedRefund(repo, entryId, jobId, "failed");
    await expectRejected(
      marketplace,
      repo,
      transferInput({ jobId, ledgerEntryId: entryId }),
      "notGuarantee",
      jobId,
    );
  });

  it("别的 Job 的分录：notGuarantee", async () => {
    const { repo, marketplace } = setup();
    const entryJobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, entryJobId);
    await seedRefund(repo, entryId, entryJobId, "failed");
    await expectRejected(
      marketplace,
      repo,
      transferInput({ jobId: randomUUID(), ledgerEntryId: entryId }),
      "notGuarantee",
      entryJobId,
    );
  });

  it("不存在的分录：notGuarantee", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    await expectRejected(
      marketplace,
      repo,
      transferInput({ jobId, ledgerEntryId: `entry-${randomUUID()}` }),
      "notGuarantee",
      jobId,
    );
  });

  it("transferDate 晚于 Auckland 今天：invalidInput 带 transferDate（today 按调用时的时钟算）", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    await expectRejected(
      marketplace,
      repo,
      transferInput(
        { jobId, ledgerEntryId: entryId },
        { transferDate: "2026-06-05" },
      ),
      "invalidInput",
      jobId,
    );
    const error: unknown = await marketplace.recordGuaranteeOfflineTransfer(
      transferInput(
        { jobId, ledgerEntryId: entryId },
        { transferDate: "2026-06-05" },
      ),
    ).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(isGuaranteeOfflineTransferError(error) && error.field).toBe(
      "transferDate",
    );
  });

  it("重复登记：alreadyRecorded，登记表仍只有一条、第一笔原样保留", async () => {
    const { repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    await seedRefund(repo, entryId, jobId, "failed");

    await marketplace.recordGuaranteeOfflineTransfer(
      transferInput({ jobId, ledgerEntryId: entryId }),
    );
    await expectRejected(
      marketplace,
      repo,
      transferInput(
        { jobId, ledgerEntryId: entryId },
        { bankReference: "BK-got-0002" },
      ),
      "alreadyRecorded",
      jobId,
    );
    expect(await repo.listGuaranteeOfflineTransfers([jobId])).toEqual([
      expect.objectContaining({ bankReference: BANK_REFERENCE, amount: 5_000 }),
    ]);
  });

  it("预查漏掉、存储层返回 alreadyRecorded 时也映射成 alreadyRecorded，不写第二行", async () => {
    const repo = new ConcurrentRegistrationRepository();
    const { marketplace } = setup(repo);
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    await seedRefund(repo, entryId, jobId, "failed");

    await marketplace.recordGuaranteeOfflineTransfer(
      transferInput({ jobId, ledgerEntryId: entryId }),
    );
    const error: unknown = await marketplace.recordGuaranteeOfflineTransfer(
      transferInput({ jobId, ledgerEntryId: entryId }),
    ).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(isGuaranteeOfflineTransferError(error)).toBe(true);
    expect(
      isGuaranteeOfflineTransferError(error) ? error.code : undefined,
    ).toBe("alreadyRecorded");
    // 第二次没有写进去：登记表仍只有第一笔
    const transfers = await repo.realOfflineTransfers([jobId]);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatchObject({ bankReference: BANK_REFERENCE });
  });
});

describe("登记后作废被拒（#3194 验收 3）", () => {
  it("登记成功后同分录的 failed 退款不再可作废：refundNotVoidable，作废记录 0 条、失败记录保留", async () => {
    const { clock, repo, marketplace } = setup();
    const jobId = randomUUID();
    const entryId = await seedGuaranteeEntry(repo, jobId);
    const refundId = await seedRefund(repo, entryId, jobId, "failed", {
      reference: "re_got_then_void",
    });

    await marketplace.recordGuaranteeOfflineTransfer(
      transferInput({ jobId, ledgerEntryId: entryId }),
    );
    clock.advance(24 * 60 * 60 * 1000);
    const error: unknown = await marketplace.voidGatewayRefund({
      jobId,
      ledgerEntryId: entryId,
      refundId,
      reason: "re-dispatch after offline record",
      operatorId: OPERATOR,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(isGatewayRefundVoidError(error)).toBe(true);
    expect(isGatewayRefundVoidError(error) ? error.code : undefined).toBe(
      "refundNotVoidable",
    );
    expect(repo.voidList()).toHaveLength(0);
    // 失败记录保留（线下转账登记不改网关退款记录）
    expect(
      (await repo.listGatewayRefundOutcomes([jobId])).refunds.map(
        (record) => record.reference,
      ),
    ).toEqual([refundId]);
  });
});

/** 断言 parse 抛 invalidInput 且带指定字段名；parse 放行时这里必然失败。 */
function expectInvalidField(thrown: unknown, field: string) {
  expect(isGuaranteeOfflineTransferError(thrown)).toBe(true);
  if (isGuaranteeOfflineTransferError(thrown)) {
    expect(thrown.code).toBe("invalidInput");
    expect(thrown.field).toBe(field);
  }
}

/** 跑 parse，捕获抛出的错误原样返回；放行时返回 undefined。 */
function tryParse(
  overrides: Partial<RecordGuaranteeOfflineTransferInput>,
): unknown {
  try {
    parseGuaranteeOfflineTransferInput(parseInput(overrides), TODAY);
    return undefined;
  } catch (thrown) {
    return thrown;
  }
}

function parseInput(
  overrides: Partial<RecordGuaranteeOfflineTransferInput> = {},
): RecordGuaranteeOfflineTransferInput {
  return {
    jobId: "job-got-parse",
    ledgerEntryId: "entry-got-parse",
    transferDate: TODAY,
    bankReference: BANK_REFERENCE,
    note: NOTE,
    operatorId: OPERATOR,
    ...overrides,
  };
}

describe("parseGuaranteeOfflineTransferInput × 恶意输入用例集", () => {
  describe("transferDate", () => {
    it.each(controlChars)(
      "$label：invalidInput 带 transferDate",
      ({ value }) => {
        expectInvalidField(tryParse({ transferDate: value }), "transferDate");
      },
    );
    it.each(emptyAndLong)(
      "$label：invalidInput 带 transferDate",
      ({ value }) => {
        expectInvalidField(tryParse({ transferDate: value }), "transferDate");
      },
    );
    it.each(nonStrings)(
      "$label：invalidInput 带 transferDate",
      ({ value }) => {
        expectInvalidField(tryParse({ transferDate: value }), "transferDate");
      },
    );
    it.each(nonAsciiLookalikes)(
      "$label：invalidInput 带 transferDate（只认 ASCII 的 YYYY-MM-DD）",
      ({ value }) => {
        expectInvalidField(tryParse({ transferDate: value }), "transferDate");
      },
    );

    it("Auckland 今天放行、昨天放行", () => {
      expect(parseGuaranteeOfflineTransferInput(parseInput(), TODAY))
        .toHaveProperty("transferDate", TODAY);
      expect(
        parseGuaranteeOfflineTransferInput(
          parseInput({ transferDate: "2026-06-03" }),
          TODAY,
        ),
      ).toHaveProperty("transferDate", "2026-06-03");
    });

    it.each([
      { label: "Auckland 明天", value: "2026-06-05" },
      { label: "不存在的日期 2026-02-30", value: "2026-02-30" },
      { label: "格式不对 2026-6-4", value: "2026-6-4" },
    ])("$label：invalidInput 带 transferDate", ({ value }) => {
      expectInvalidField(tryParse({ transferDate: value }), "transferDate");
    });
  });

  describe("bankReference", () => {
    it.each(controlChars)(
      "$label：invalidInput 带 bankReference",
      ({ value }) => {
        expectInvalidField(
          tryParse({ bankReference: value }),
          "bankReference",
        );
      },
    );
    it.each(emptyAndLong)(
      "$label：invalidInput 带 bankReference（空串按缺字段拒）",
      ({ value }) => {
        expectInvalidField(
          tryParse({ bankReference: value }),
          "bankReference",
        );
      },
    );
    it.each(nonStrings)(
      "$label：invalidInput 带 bankReference",
      ({ value }) => {
        expectInvalidField(
          tryParse({ bankReference: value }),
          "bankReference",
        );
      },
    );
    it.each(nonAsciiLookalikes)(
      "$label：放行、原样保存（与 parseBankReference 现有行为一致，#3056 决定 3）",
      ({ value }) => {
        const parsed = parseGuaranteeOfflineTransferInput(
          parseInput({ bankReference: value }),
          TODAY,
        );
        expect(parsed.bankReference).toBe(value);
      },
    );
  });

  describe("note", () => {
    it.each(controlChars)("$label：invalidInput 带 note", ({ value }) => {
      expectInvalidField(tryParse({ note: value }), "note");
    });
    // emptyAndLong 里只有「空串」放行（备注可以为空）；「只有空白」含
    // TAB（C0 控制字符），「超长串」去空白后仍超 500 字符，都拒绝。
    const noteAccepted = emptyAndLong.filter(({ label }) => label === "空串");
    const noteRejected = emptyAndLong.filter(({ label }) => label !== "空串");
    it("emptyAndLong 按 label 分组没有漏项", () => {
      expect(noteAccepted).toHaveLength(1);
      expect(noteRejected).toHaveLength(emptyAndLong.length - 1);
    });
    it.each(noteAccepted)("$label：放行，note 为空串", ({ value }) => {
      expect(
        parseGuaranteeOfflineTransferInput(parseInput({ note: value }), TODAY),
      ).toHaveProperty("note", "");
    });
    it.each(noteRejected)("$label：invalidInput 带 note", ({ value }) => {
      expectInvalidField(tryParse({ note: value }), "note");
    });
    it.each(nonStrings)("$label：invalidInput 带 note", ({ value }) => {
      expectInvalidField(tryParse({ note: value }), "note");
    });
    it.each(nonAsciiLookalikes)(
      "$label：放行、原样保存（中文备注是正常输入）",
      ({ value }) => {
        const parsed = parseGuaranteeOfflineTransferInput(
          parseInput({ note: value }),
          TODAY,
        );
        expect(parsed.note).toBe(value);
      },
    );

    it("去掉首尾空白后保存；超过 500 字符拒绝（错误带 note）", () => {
      expect(
        parseGuaranteeOfflineTransferInput(
          parseInput({ note: "  wired via branch  " }),
          TODAY,
        ),
      ).toHaveProperty("note", "wired via branch");
      expectInvalidField(
        tryParse({ note: "a".repeat(501) }),
        "note",
      );
      expect(
        parseGuaranteeOfflineTransferInput(
          parseInput({ note: "a".repeat(500) }),
          TODAY,
        ),
      ).toHaveProperty("note", "a".repeat(500));
    });
  });

  it("非字符串的 jobId / ledgerEntryId：invalidInput 带各自字段名", () => {
    expectInvalidField(tryParse({ jobId: 42 }), "jobId");
    expectInvalidField(tryParse({ ledgerEntryId: {} }), "ledgerEntryId");
  });
});
