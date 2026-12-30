// Recovery 处理命令的核心层测试（#1024）：金额 / 类型 / 原因 / workerId
// 的校验（恶意输入用例集）、余额判断（Payout 锁内重读）与并发下不多
// 处理。存储层的同一事务语义在契约与两侧失败回滚用例里测（本票的
// repository-contract.ts、fakes.test.ts、postgres-repository.test.ts）。

import { describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../fakes";
import { balances } from "../ledger";
import { outstandingRecovery } from "../recovery";
import {
  RecoveryActionError,
  WRITEOFF_ACCOUNT,
  EXTERNAL_RECEIPT_ACCOUNT,
} from "../recovery-actions";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  nonStrings,
} from "../../test/malicious-inputs";
import { createMarketplaceContext } from "./context";
import { createRecoveryActionCommands } from "./recovery-actions";

const NOW = new Date("2026-12-13T08:00:00.000Z");
const REASON = "Worker left NZ; debt uncollectable";

function setup() {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const recovery = createRecoveryActionCommands(
    createMarketplaceContext({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    }),
  );
  return { clock, repo, recovery };
}

/** 种子欠款：Guarantee 赔付记回 RECOVERY:<workerId>（RECOVERY 负余额即未结）。 */
async function seedOutstanding(
  repo: InMemoryRepository,
  workerId: string,
  amount: number,
) {
  await repo.appendLedgerEntry({
    at: new Date(NOW.getTime() - 24 * 60 * 60_000),
    from: `RECOVERY:${workerId}`,
    to: "GUARANTEE",
    amount,
    memo: "Guarantee refund recovery",
  });
}

describe("processRecovery", () => {
  it("核销：记 WRITEOFF → RECOVERY:<workerId>（金额 = 处理金额），同时留一条处理记录；处理完余额为 0", async () => {
    const { clock, repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);
    // 时钟先走一段，证明 at 取的是处理当下的 clock.now()
    clock.advance(5 * 60_000);
    const processedAt = clock.now();

    const action = await recovery.processRecovery({
      workerId: "worker-1",
      kind: "write_off",
      amount: "100",
      reason: REASON,
      operatorId: "operator-1",
    });

    expect(action).toMatchObject({
      workerId: "worker-1",
      kind: "write_off",
      amount: 10_000,
      reason: REASON,
      operatorId: "operator-1",
      at: processedAt,
    });
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      at: processedAt,
      from: WRITEOFF_ACCOUNT,
      to: "RECOVERY:worker-1",
      amount: 10_000,
      memo: "Recovery write-off",
    });
    expect(entries[1].jobId).toBeUndefined();
    expect(await repo.listRecoveryActions()).toHaveLength(1);
    // 处理记录带操作人与时间；原因不进账本
    expect((await repo.listRecoveryActions())[0]).toMatchObject({
      kind: "write_off",
      operatorId: "operator-1",
      at: processedAt,
    });
    expect(
      outstandingRecovery(await repo.listLedgerEntries(), "worker-1"),
    ).toBe(0);
  });

  it("收回：记 EXTERNAL_RECEIPT → RECOVERY:<workerId>，处理记录与账本条目一一对应", async () => {
    const { clock, repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);
    clock.advance(5 * 60_000);
    const processedAt = clock.now();

    const action = await recovery.processRecovery({
      workerId: "worker-1",
      kind: "collection",
      amount: "40.50",
      reason: "Bank transfer received outside the platform",
      operatorId: "operator-1",
    });

    expect(action.amount).toBe(4_050);
    expect(action.at).toEqual(processedAt);
    const entries = await repo.listLedgerEntries();
    expect(entries[1]).toMatchObject({
      at: processedAt,
      from: EXTERNAL_RECEIPT_ACCOUNT,
      to: "RECOVERY:worker-1",
      amount: 4_050,
      memo: "Recovery collection",
    });
  });

  it("部分核销：余额按处理金额减少，剩余还能继续处理", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);

    await recovery.processRecovery({
      workerId: "worker-1",
      kind: "write_off",
      amount: "40",
      reason: REASON,
      operatorId: "operator-1",
    });
    expect(
      outstandingRecovery(await repo.listLedgerEntries(), "worker-1"),
    ).toBe(6_000);

    await recovery.processRecovery({
      workerId: "worker-1",
      kind: "write_off",
      amount: "60",
      reason: REASON,
      operatorId: "operator-1",
    });
    expect(
      outstandingRecovery(await repo.listLedgerEntries(), "worker-1"),
    ).toBe(0);
    expect(await repo.listRecoveryActions()).toHaveLength(2);
  });

  it("催收中：只写处理记录（amount 为空、带原因与操作人），不记账", async () => {
    const { clock, repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);
    clock.advance(5 * 60_000);
    const processedAt = clock.now();

    const action = await recovery.processRecovery({
      workerId: "worker-1",
      kind: "collecting",
      amount: undefined,
      reason: "Payment plan agreed, awaiting bank transfer",
      operatorId: "operator-2",
    });

    expect(action).toMatchObject({
      workerId: "worker-1",
      kind: "collecting",
      amount: null,
      operatorId: "operator-2",
      at: processedAt,
    });
    // 只多了处理记录，账本没有新条目
    expect(await repo.listLedgerEntries()).toHaveLength(1);
    expect(await repo.listRecoveryActions()).toHaveLength(1);
  });

  it("余额为 0 时一律拒绝（含编造的 workerId），不造出新的 RECOVERY:<任意值> 账户（去掉余额检查必须变红）", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);
    const accountsBefore = new Set(
      balances(await repo.listLedgerEntries()).keys(),
    );

    // 编造的、形状说得过去的 workerId：走完校验，倒在余额检查上
    await expect(
      recovery.processRecovery({
        workerId: "worker-999",
        kind: "write_off",
        amount: "100",
        reason: REASON,
        operatorId: "operator-1",
      }),
    ).rejects.toMatchObject({
      name: "RecoveryActionError",
      code: "no_outstanding",
    });
    // 催收中一样拒绝
    await expect(
      recovery.processRecovery({
        workerId: "worker-999",
        kind: "collecting",
        amount: undefined,
        reason: REASON,
        operatorId: "operator-1",
      }),
    ).rejects.toMatchObject({ code: "no_outstanding" });

    // 账本里没有新账户（尤其没有 RECOVERY:worker-999）
    const accountsAfter = new Set(
      balances(await repo.listLedgerEntries()).keys(),
    );
    expect([...accountsAfter]).toEqual([...accountsBefore]);
    expect(await repo.listRecoveryActions()).toHaveLength(0);
  });

  it("处理完欠款后再来一次：余额 0，拒绝", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);
    await recovery.processRecovery({
      workerId: "worker-1",
      kind: "write_off",
      amount: "100",
      reason: REASON,
      operatorId: "operator-1",
    });

    await expect(
      recovery.processRecovery({
        workerId: "worker-1",
        kind: "write_off",
        amount: "0.01",
        reason: REASON,
        operatorId: "operator-1",
      }),
    ).rejects.toMatchObject({ code: "no_outstanding" });
    expect(await repo.listRecoveryActions()).toHaveLength(1);
  });

  it("金额超过锁内重读的余额：exceeds_outstanding，不写库", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);

    await expect(
      recovery.processRecovery({
        workerId: "worker-1",
        kind: "write_off",
        amount: "100.01",
        reason: REASON,
        operatorId: "operator-1",
      }),
    ).rejects.toMatchObject({
      name: "RecoveryActionError",
      code: "exceeds_outstanding",
    });
    expect(await repo.listLedgerEntries()).toHaveLength(1);
    expect(await repo.listRecoveryActions()).toHaveLength(0);
  });

  it("非字符串 / 格式非法的金额：invalid_amount（可区分于超过余额）", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);

    // 负数、0、三位小数都在 parseGuaranteeAmount 的格式关被拒
    for (const amount of ["-5", "0", "0.00", "1.234"]) {
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind: "write_off",
          amount,
          reason: REASON,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_amount" });
    }
    expect(await repo.listLedgerEntries()).toHaveLength(1);
    expect(await repo.listRecoveryActions()).toHaveLength(0);
  });

  it.each(controlChars)(
    "金额 × 恶意输入（$label）：invalid_amount，不写库",
    async ({ value }) => {
      const { repo, recovery } = setup();
      await seedOutstanding(repo, "worker-1", 10_000);
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind: "write_off",
          amount: value,
          reason: REASON,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_amount" });
      expect(await repo.listRecoveryActions()).toHaveLength(0);
    },
  );

  it.each(emptyAndLong)(
    "金额 × 恶意输入（$label）：invalid_amount",
    async ({ value }) => {
      const { repo, recovery } = setup();
      await seedOutstanding(repo, "worker-1", 10_000);
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind: "write_off",
          amount: value,
          reason: REASON,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_amount" });
    },
  );

  it.each(nonStrings)(
    "金额 × 非字符串（$label）：invalid_amount，不抛 TypeError",
    async ({ value }) => {
      const { repo, recovery } = setup();
      await seedOutstanding(repo, "worker-1", 10_000);
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind: "write_off",
          amount: value,
          reason: REASON,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_amount" });
    },
  );

  it.each(nonAsciiLookalikes)(
    "金额 × 非 ASCII 近形字符（$label）：invalid_amount",
    async ({ value }) => {
      const { repo, recovery } = setup();
      await seedOutstanding(repo, "worker-1", 10_000);
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind: "write_off",
          amount: value,
          reason: REASON,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_amount" });
    },
  );

  it.each(fullWidthDigits)(
    "金额 × 全角数字（$label）：invalid_amount",
    async ({ value }) => {
      const { repo, recovery } = setup();
      await seedOutstanding(repo, "worker-1", 10_000);
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind: "write_off",
          amount: value,
          reason: REASON,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_amount" });
    },
  );

  it("催收中不校验金额：amount 是页面不传的字段（#162 decided：金额为空、不记账），传了也不影响结果", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);
    const action = await recovery.processRecovery({
      workerId: "worker-1",
      kind: "collecting",
      amount: "\u0000",
      reason: REASON,
      operatorId: "operator-1",
    });
    expect(action).toMatchObject({ kind: "collecting", amount: null });
    // 记录落了，但账本没有新条目
    expect(await repo.listRecoveryActions()).toHaveLength(1);
    expect(await repo.listLedgerEntries()).toHaveLength(1);
  });

  it("非法 kind：invalid_kind（大小写、拼写、非字符串都不放行）", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);

    for (const kind of ["writeoff", "WRITE_OFF", "", "write_off ", "cancel"]) {
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind,
          amount: "100",
          reason: REASON,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_kind" });
    }
    for (const kind of [null, undefined, 42, ["write_off"], Symbol("x")]) {
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind,
          amount: "100",
          reason: REASON,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_kind" });
    }
    expect(await repo.listRecoveryActions()).toHaveLength(0);
  });

  it("形状非法的 workerId：invalid_worker，不进锁、不写库", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);

    for (const workerId of [
      "\u0000",
      "worker/1",
      "w".repeat(129),
      "",
      "worker-１",
      null,
      undefined,
      42,
      ["worker-1"],
    ]) {
      await expect(
        recovery.processRecovery({
          workerId,
          kind: "write_off",
          amount: "100",
          reason: REASON,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_worker" });
    }
    expect(await repo.listRecoveryActions()).toHaveLength(0);
    expect(await repo.listLedgerEntries()).toHaveLength(1);
  });

  it("原因：空 / 只有空白 / 超过 500 字 / 非字符串都拒绝（invalid_reason）", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);

    for (const reason of [
      "",
      " ",
      " \t ",
      "a".repeat(501),
      null,
      undefined,
      42,
      [REASON],
    ]) {
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind: "write_off",
          amount: "100",
          reason,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_reason" });
    }
    // 500 字整可以
    await expect(
      recovery.processRecovery({
        workerId: "worker-1",
        kind: "write_off",
        amount: "100",
        reason: "a".repeat(500),
        operatorId: "operator-1",
      }),
    ).resolves.toMatchObject({ kind: "write_off" });
    expect(await repo.listRecoveryActions()).toHaveLength(1);
  });

  // 控制字符夹在非空原因中间，过了空白关，只能倒在控制字符关上
  it.each(controlChars)(
    "原因 × 控制字符（$label）：invalid_reason，不写库",
    async ({ value }) => {
      const { repo, recovery } = setup();
      await seedOutstanding(repo, "worker-1", 10_000);
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind: "write_off",
          amount: "100",
          reason: `Worker left${value}NZ`,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_reason" });
      expect(await repo.listRecoveryActions()).toHaveLength(0);
      expect(await repo.listLedgerEntries()).toHaveLength(1);
    },
  );

  // 只含零宽等不可见字符（G4 POUT-012）：trim 后看似空白、原因列显示空白，拒绝
  it.each([
    { label: "纯零宽空格（U+200B×2）", value: "\u200B\u200B" },
    { label: "BOM（U+FEFF）", value: "\uFEFF" },
    { label: "ZWNJ + ZWJ（U+200C U+200D）", value: "\u200C\u200D" },
    { label: "零宽夹空格", value: "\u200B \u200B" },
    { label: "夹带双向覆盖符", value: "账号\u202E已注销" },
    { label: "夹带 isolate 控制符", value: "Account\u2066closed" },
  ])(
    "原因 × $label：invalid_reason，不写记录、不记账",
    async ({ value }) => {
      const { repo, recovery } = setup();
      await seedOutstanding(repo, "worker-1", 10_000);
      await expect(
        recovery.processRecovery({
          workerId: "worker-1",
          kind: "write_off",
          amount: "100",
          reason: value,
          operatorId: "operator-1",
        }),
      ).rejects.toMatchObject({ code: "invalid_reason" });
      expect(await repo.listRecoveryActions()).toHaveLength(0);
      expect(await repo.listLedgerEntries()).toHaveLength(1);
    },
  );

  it("正常原因（中文 + ZWJ 组合 emoji）通过：记录存 trim 后的原文", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);

    await expect(
      recovery.processRecovery({
        workerId: "worker-1",
        kind: "write_off",
        amount: "100",
        reason: "  账号已注销 👨‍👩‍👧  ",
        operatorId: "operator-1",
      }),
    ).resolves.toMatchObject({ kind: "write_off" });
    expect(await repo.listRecoveryActions()).toHaveLength(1);
    expect((await repo.listRecoveryActions())[0]?.reason).toBe(
      "账号已注销 👨‍👩‍👧",
    );
  });

  it("操作人为空串：拒绝（不写记录、不记账）", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);

    await expect(
      recovery.processRecovery({
        workerId: "worker-1",
        kind: "write_off",
        amount: "100",
        reason: REASON,
        operatorId: "",
      }),
    ).rejects.toThrow(/operator id must not be empty/);
    expect(await repo.listRecoveryActions()).toHaveLength(0);
    expect(await repo.listLedgerEntries()).toHaveLength(1);
  });

  it("并发下不能多处理：两路各核销全部欠款，只有一路成功、账本只多一条、记录只有一条", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);

    const results = await Promise.allSettled([
      recovery.processRecovery({
        workerId: "worker-1",
        kind: "write_off",
        amount: "100",
        reason: REASON,
        operatorId: "operator-1",
      }),
      recovery.processRecovery({
        workerId: "worker-1",
        kind: "collection",
        amount: "100",
        reason: "Bank transfer received outside the platform",
        operatorId: "operator-1",
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    // 后到者锁内重读余额为 0 → no_outstanding
    expect(rejected[0].reason).toMatchObject({ code: "no_outstanding" });
    expect(await repo.listLedgerEntries()).toHaveLength(2);
    expect(await repo.listRecoveryActions()).toHaveLength(1);
    expect(
      outstandingRecovery(await repo.listLedgerEntries(), "worker-1"),
    ).toBe(0);
  });

  // #3560 拆 4：锁内重读改按账户读。整表读 listLedgerEntries stub 成
  // 抛错——再调用就直接失败；ForAccounts 恰好 1 次、只传涉事 Worker
  // 一个 RECOVERY 账户；别的 Worker 的 RECOVERY 分录在场时结果与改动
  // 前相同（扣回金额、写入的分录都不变）。
  it("锁内按账户重读：只传 RECOVERY:<workerId>，别的 Worker 的欠款不影响处理结果，listLedgerEntries 0 次", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);
    // 别的 Worker 的欠款（worker-2 欠 4_000）与一条无关分录在场。
    await seedOutstanding(repo, "worker-2", 4_000);
    await repo.appendLedgerEntry({
      at: NOW,
      from: "GUARANTEE",
      to: "PAYABLE:worker-2",
      amount: 1_000,
      memo: "Repair fee payout (test fixture)",
    });
    const fullReadSpy = vi.spyOn(repo, "listLedgerEntries").mockImplementation(
      async () => {
        throw new Error("processRecovery 不该整表读账本（#3560 拆 4）");
      },
    );
    const forAccountsSpy = vi.spyOn(repo, "listLedgerEntriesForAccounts");

    const action = await recovery.processRecovery({
      workerId: "worker-1",
      kind: "write_off",
      amount: "100",
      reason: REASON,
      operatorId: "operator-1",
    });

    // 扣回金额与改动前相同：全部 10_000（别的 Worker 的欠款不掺进来）。
    expect(action).toMatchObject({
      workerId: "worker-1",
      kind: "write_off",
      amount: 10_000,
    });
    expect(forAccountsSpy).toHaveBeenCalledTimes(1);
    expect(forAccountsSpy.mock.calls[0]![0]).toEqual(["RECOVERY:worker-1"]);
    // 写入的分录与改动前相同：WRITEOFF → RECOVERY:worker-1，只有这一条
    //（先恢复整表读，测试自身的断言还要用它）。
    fullReadSpy.mockRestore();
    const entries = await repo.listLedgerEntries();
    expect(entries).toHaveLength(4);
    expect(entries.at(-1)).toMatchObject({
      from: WRITEOFF_ACCOUNT,
      to: "RECOVERY:worker-1",
      amount: 10_000,
    });
  });
});

describe("listRecoveries", () => {
  it("列出欠款 > 0 的 Worker 与各自最新一条处理记录；余额为 0 的不出现", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-b", 10_000);
    await seedOutstanding(repo, "worker-a", 5_000);

    // 没处理过：没有 latest 键
    expect(await recovery.listRecoveries()).toEqual([
      { workerId: "worker-a", outstanding: 5_000 },
      { workerId: "worker-b", outstanding: 10_000 },
    ]);

    const first = await recovery.processRecovery({
      workerId: "worker-b",
      kind: "write_off",
      amount: "40",
      reason: REASON,
      operatorId: "operator-1",
    });
    const second = await recovery.processRecovery({
      workerId: "worker-b",
      kind: "collecting",
      amount: undefined,
      reason: "Payment plan agreed",
      operatorId: "operator-2",
    });

    const list = await recovery.listRecoveries();
    expect(list).toHaveLength(2);
    const b = list.find((r) => r.workerId === "worker-b");
    // outstanding 是处理后的最新余额；latest 是最新一条记录（催收中那条）
    expect(b).toMatchObject({ outstanding: 6_000, latest: second });
    expect(b?.latest).not.toMatchObject({ id: first.id });
    // worker-a 从未处理：没有 latest
    expect(list.find((r) => r.workerId === "worker-a")).toEqual({
      workerId: "worker-a",
      outstanding: 5_000,
    });

    // 处理清零后退出列表
    await recovery.processRecovery({
      workerId: "worker-a",
      kind: "write_off",
      amount: "50",
      reason: REASON,
      operatorId: "operator-1",
    });
    const after = await recovery.listRecoveries();
    expect(after).toHaveLength(1);
    expect(after[0].workerId).toBe("worker-b");
  });

  it("别的 Worker 的欠款不串：各自的 outstanding 只算自己的科目", async () => {
    const { repo, recovery } = setup();
    await seedOutstanding(repo, "worker-1", 10_000);
    await seedOutstanding(repo, "worker-2", 2_500);

    await recovery.processRecovery({
      workerId: "worker-1",
      kind: "collection",
      amount: "100",
      reason: "Bank transfer received outside the platform",
      operatorId: "operator-1",
    });

    const list = await recovery.listRecoveries();
    expect(list).toEqual([{ workerId: "worker-2", outstanding: 2_500 }]);
  });
});
