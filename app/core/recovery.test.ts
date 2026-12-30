import { describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import type { LedgerEntry } from "./ledger";
import { createMarketplace, type Marketplace } from "./marketplace";
import {
  RECOVERY_STALE_MS,
  isRecoveryStale,
  outstandingRecovery,
  recoveryDeduction,
  recoveryStaleRule,
} from "./recovery";
import { InMemoryWarrantyClaimStore, type WarrantyClaimStore } from "./warranty-claim";

/**
 * Recovery 的扣减与 90 天滞留判定（#333）。扣减口径来自 #21 决定评论
 * 第 5 条：扣减额向下取整到分；90 天从 Recovery 产生或最近一次扣回
 * 起算（按 Worker 计，见 #333 的 decided 评论）。
 */
describe("recoveryDeduction", () => {
  it("扣减额 = min(未结余额, floor(应付 × 50%))：应付为奇数分时向下取整到分", () => {
    // floor(10_001 / 2) = 5_000，余额足够时按取整后的 50% 封顶
    expect(recoveryDeduction(10_001, 8_000)).toBe(5_000);
    expect(recoveryDeduction(10_001, 20_000)).toBe(5_000);
    expect(recoveryDeduction(1, 100)).toBe(0);
  });

  it("未结余额小于应付的 50% 时只扣到余额为止", () => {
    expect(recoveryDeduction(10_000, 3_000)).toBe(3_000);
    // 恰好等于 50% 时两者相等
    expect(recoveryDeduction(10_000, 5_000)).toBe(5_000);
  });

  it("未结余额 ≤ 0 或应付 ≤ 0 时返回 0", () => {
    expect(recoveryDeduction(10_000, 0)).toBe(0);
    expect(recoveryDeduction(10_000, -1)).toBe(0);
    expect(recoveryDeduction(0, 8_000)).toBe(0);
  });
});

/** outstandingRecovery 的用例直接构造账本条目（纯函数，不走 repo）。 */
let entrySeq = 0;
function recoveryEntry(from: string, to: string, amount: number): LedgerEntry {
  entrySeq += 1;
  return { id: `e-${entrySeq}`, at: NOW, from, to, amount, memo: "test" };
}

describe("outstandingRecovery", () => {
  it("无条目得 0", () => {
    expect(outstandingRecovery([], "w1")).toBe(0);
  });

  it("欠 8_000（RECOVERY 科目余额 -8_000）得 8_000", () => {
    const entries = [recoveryEntry("RECOVERY:w1", "GUARANTEE", 8_000)];
    expect(outstandingRecovery(entries, "w1")).toBe(8_000);
  });

  it("部分扣回后余额减少：欠 8_000、Payout 扣回 3_000 得 5_000", () => {
    const entries = [
      recoveryEntry("RECOVERY:w1", "GUARANTEE", 8_000),
      recoveryEntry("PAYABLE:w1", "RECOVERY:w1", 3_000),
    ];
    expect(outstandingRecovery(entries, "w1")).toBe(5_000);
  });

  it("只算传入 workerId 的科目：另一个 Worker 的欠款不计入", () => {
    const entries = [recoveryEntry("RECOVERY:w2", "GUARANTEE", 8_000)];
    expect(outstandingRecovery(entries, "w1")).toBe(0);
    expect(outstandingRecovery(entries, "w2")).toBe(8_000);
  });

  it("科目余额为正（理论上不该出现）时得 0", () => {
    const entries = [
      recoveryEntry("RECOVERY:w1", "GUARANTEE", 8_000),
      recoveryEntry("PAYABLE:w1", "RECOVERY:w1", 9_000),
    ];
    expect(outstandingRecovery(entries, "w1")).toBe(0);
  });
});

describe("isRecoveryStale", () => {
  const lastEventAt = new Date("2026-12-08T08:00:00.000Z");

  it("距最近一次账目刚好满 90 天就算 stale", () => {
    expect(
      isRecoveryStale(lastEventAt, new Date(lastEventAt.getTime() + RECOVERY_STALE_MS)),
    ).toBe(true);
    expect(
      isRecoveryStale(lastEventAt, new Date(lastEventAt.getTime() + RECOVERY_STALE_MS + 1)),
    ).toBe(true);
  });

  it("差 1ms 不算 stale", () => {
    expect(
      isRecoveryStale(lastEventAt, new Date(lastEventAt.getTime() + RECOVERY_STALE_MS - 1)),
    ).toBe(false);
  });
});

/** 与 warranty-claim.test.ts 的锚点一致（星期与 DST 见那边的注释）。 */
const NOW = new Date("2026-12-08T08:00:00.000Z");

async function setup() {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const store = new InMemoryWarrantyClaimStore(repo);
  const marketplace = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    // 只注入被测规则：滞留判定不依赖其他 dueRules
    dueRules: [recoveryStaleRule({ repo, store })],
  });
  return { clock, repo, store, marketplace };
}

/** 直接放一张 guaranteed 的 Claim（guarantee 命令的落地状态，#331）。 */
function guaranteedClaim(workerId: string, n: number) {
  return {
    assignmentId: `assignment-${n}`,
    jobId: `job-${n}`,
    requesterId: "r1",
    workerId,
    description: { text: "Tap is leaking.", lang: "en" },
    status: "guaranteed" as const,
    raisedAt: NOW,
    respondedAt: NOW,
  };
}

/** 记一条 guaranteed 流程会写的 Recovery 产生账（RECOVERY:<w> → GUARANTEE）。 */
async function oweRecovery(
  repo: InMemoryRepository,
  workerId: string,
  amount: number,
  at: Date = NOW,
) {
  await repo.appendLedgerEntry({
    at,
    from: `RECOVERY:${workerId}`,
    to: "GUARANTEE",
    amount,
    memo: "Recovery for warranty claim (test fixture)",
  });
}

/** 记一条 Payout 扣回账（PAYABLE:<w> → RECOVERY:<w>，#333）。 */
async function recoverSome(
  repo: InMemoryRepository,
  workerId: string,
  amount: number,
  at: Date,
) {
  await repo.appendLedgerEntry({
    at,
    from: `PAYABLE:${workerId}`,
    to: `RECOVERY:${workerId}`,
    amount,
    memo: "Recovery (test fixture)",
  });
}

/**
 * 落一张另派返修已完成的返修单（#459 流程的落地状态，#759 的第二类
 * 滞留对象）：Claim closed、返修单 completed，completeRepair 在同一事务
 * 写 RECOVERY:<原Worker> 的欠款账，不需要再 oweRecovery。
 */
async function completedRepair(
  store: InMemoryWarrantyClaimStore,
  originalWorkerId: string,
  n: number,
  fee: number,
) {
  const claim = await store.insert({
    ...guaranteedClaim(originalWorkerId, n),
    status: "refused" as const,
  });
  await store.assignRepair(
    claim.id,
    ["refused", "timedOut"],
    { status: "reassigned" },
    {
      claimId: claim.id,
      jobId: claim.jobId,
      workerId: "w-repair",
      fee,
      status: "assigned",
      assignedBy: "operator-1",
      assignedAt: NOW,
    },
    { jobId: claim.jobId, limit: 100_000 },
  );
  const repair = await store.getRepairByClaim(claim.id);
  await store.submitRepair(repair!.id, NOW);
  await store.completeRepair(
    claim.id,
    { status: "closed", closedAt: NOW },
    [
      {
        at: NOW,
        from: "GUARANTEE",
        to: "PAYABLE:w-repair",
        amount: fee,
        jobId: claim.jobId,
        memo: "Repair fee payout (test fixture)",
      },
      {
        at: NOW,
        from: `RECOVERY:${originalWorkerId}`,
        to: "GUARANTEE",
        amount: fee,
        jobId: claim.jobId,
        memo: "Recovery for reassigned repair (test fixture)",
      },
    ],
  );
  return { claim, repairId: repair!.id };
}

describe("recoveryStaleRule", () => {
  it("Recovery 产生后满 90 天没扣回：advanceToNow 把该 Worker 所有 guaranteed Claim 标为 recoveryEscalated（验收 3）", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const claim1 = await store.insert(guaranteedClaim("w1", 1));
    const claim2 = await store.insert(guaranteedClaim("w1", 2));
    await oweRecovery(repo, "w1", 8_000);

    clock.set(new Date(NOW.getTime() + RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    expect((await store.get(claim1.id))?.status).toBe("recoveryEscalated");
    expect((await store.get(claim2.id))?.status).toBe("recoveryEscalated");
  });

  it("差 1ms 不标", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const claim = await store.insert(guaranteedClaim("w1", 1));
    await oweRecovery(repo, "w1", 8_000);

    clock.set(new Date(NOW.getTime() + RECOVERY_STALE_MS - 1));
    await marketplace.advanceToNow();

    expect((await store.get(claim.id))?.status).toBe("guaranteed");
    // 仍有欠款：不能标已结清（#1023），否则满 90 天后再也不会升级
    expect((await store.get(claim.id))?.recoverySettledAt).toBeUndefined();
  });

  it("期间有过扣回（Payout）的不标：起点重置为最近一次扣回", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const claim = await store.insert(guaranteedClaim("w1", 1));
    await oweRecovery(repo, "w1", 8_000);
    // 30 天后的一次 Payout 扣回 3_000：未结仍剩 5_000，但起点重置
    await recoverSome(repo, "w1", 3_000, new Date(NOW.getTime() + 30 * 24 * 3600_000));

    clock.set(new Date(NOW.getTime() + RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    expect((await store.get(claim.id))?.status).toBe("guaranteed");
    // 部分扣回、仍欠 5_000：不能标已结清（#1023）
    expect((await store.get(claim.id))?.recoverySettledAt).toBeUndefined();
  });

  it("欠款已扣清（RECOVERY 余额 ≥ 0）的不标", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const claim = await store.insert(guaranteedClaim("w1", 1));
    await oweRecovery(repo, "w1", 8_000);
    await recoverSome(repo, "w1", 8_000, new Date(NOW.getTime() + 24 * 3600_000));

    clock.set(new Date(NOW.getTime() + 2 * RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    expect((await store.get(claim.id))?.status).toBe("guaranteed");
  });

  it("没有 guaranteed Claim 的 Worker 不受影响；规则不抛错", async () => {
    const { clock, repo, store, marketplace } = await setup();
    // 只有欠款、没有 Claim：规则空转
    await oweRecovery(repo, "w2", 8_000);
    const openClaim = await store.insert({
      ...guaranteedClaim("w1", 1),
      status: "open" as const,
    });
    await oweRecovery(repo, "w1", 8_000);

    clock.set(new Date(NOW.getTime() + RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    // open 不是本规则的目标（留给超时规则），listPending 口径不变
    expect((await store.get(openClaim.id))?.status).toBe("open");
  });

  it("另派返修产生的 Recovery 满 90 天没扣回：advanceToNow 把该原 Worker 名下所有 completed 返修单写上 recoveryEscalatedAt，Claim 仍是 closed（验收 1）", async () => {
    const { clock, store, marketplace } = await setup();
    // 该 Worker 没有 guaranteed Claim：只有返修欠款也要被检查（否则第二类
    // 滞留对象永远不会被标）
    const first = await completedRepair(store, "w1", 1, 8_000);
    const second = await completedRepair(store, "w1", 2, 6_000);

    clock.set(new Date(NOW.getTime() + RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    const staleAt = clock.now();
    expect(
      (await store.getRepairByClaim(first.claim.id))?.recoveryEscalatedAt,
    ).toEqual(staleAt);
    expect(
      (await store.getRepairByClaim(second.claim.id))?.recoveryEscalatedAt,
    ).toEqual(staleAt);
    // 标记只落在返修单上：Claim 仍是 closed，不新增状态流转（#460 决定 Q2 = A）
    expect((await store.get(first.claim.id))?.status).toBe("closed");
    expect((await store.get(second.claim.id))?.status).toBe("closed");
  });

  it("差 1ms 不标（返修单）", async () => {
    const { clock, store, marketplace } = await setup();
    const { claim } = await completedRepair(store, "w1", 1, 8_000);

    clock.set(new Date(NOW.getTime() + RECOVERY_STALE_MS - 1));
    await marketplace.advanceToNow();

    expect(
      (await store.getRepairByClaim(claim.id))?.recoveryEscalatedAt,
    ).toBeUndefined();
    // 仍有欠款：返修单也不能标已结清（#1023）
    expect(
      (await store.getRepairByClaim(claim.id))?.recoverySettledAt,
    ).toBeUndefined();
    expect((await store.get(claim.id))?.status).toBe("closed");
  });

  it("欠款已扣清（RECOVERY 余额 ≥ 0）的返修单不标", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const { claim } = await completedRepair(store, "w1", 1, 8_000);
    // Payout 全额扣回：科目余额回到 0，没有未结欠款
    await recoverSome(repo, "w1", 8_000, new Date(NOW.getTime() + 24 * 3600_000));

    clock.set(new Date(NOW.getTime() + 2 * RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    expect(
      (await store.getRepairByClaim(claim.id))?.recoveryEscalatedAt,
    ).toBeUndefined();
  });

  it("欠款已扣清：仍在扫描范围的 guaranteed Claim 写上结清时刻，第二次 advance 不再把它当候选（#1023 验收 1、2）", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const claim = await store.insert(guaranteedClaim("w1", 1));
    await oweRecovery(repo, "w1", 8_000);
    await recoverSome(repo, "w1", 8_000, new Date(NOW.getTime() + 24 * 3600_000));

    clock.set(new Date(NOW.getTime() + 2 * RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    const settledAt = clock.now();
    const settled = await store.get(claim.id);
    // 状态不动（仍 guaranteed），只是退出扫描范围
    expect(settled?.status).toBe("guaranteed");
    expect(settled?.recoverySettledAt).toEqual(settledAt);
    expect(await store.listEscalatableClaims()).toEqual([]);
  });

  it("欠款已扣清：仍在扫描范围的 completed 返修单写上结清时刻，之后不再进入升级候选（#1023 验收 1、2）", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const { claim } = await completedRepair(store, "w1", 1, 8_000);
    // Payout 全额扣回：科目余额回到 0，没有未结欠款
    await recoverSome(repo, "w1", 8_000, new Date(NOW.getTime() + 24 * 3600_000));

    clock.set(new Date(NOW.getTime() + 2 * RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    const settledAt = clock.now();
    const repair = await store.getRepairByClaim(claim.id);
    expect(repair?.recoveryEscalatedAt).toBeUndefined();
    expect(repair?.recoverySettledAt).toEqual(settledAt);
    expect(await store.listEscalatableRepairs()).toEqual([]);
  });

  it("结清之后又欠新款：只有新的 Claim 和返修单被扫描升级，旧单保持已结清（#1023 验收 3）", async () => {
    const { clock, repo, store, marketplace } = await setup();
    // 第一轮：两张单（Claim + 返修单）欠 12_000，扣清后结清
    const oldClaim = await store.insert(guaranteedClaim("w1", 1));
    await oweRecovery(repo, "w1", 4_000);
    const { claim: oldRepairClaim } = await completedRepair(store, "w1", 2, 8_000);
    const settledAt = new Date(NOW.getTime() + 10 * 24 * 3600_000);
    await recoverSome(repo, "w1", 12_000, settledAt);

    clock.set(settledAt);
    await marketplace.advanceToNow();

    expect((await store.get(oldClaim.id))?.recoverySettledAt).toEqual(settledAt);
    expect(
      (await store.getRepairByClaim(oldRepairClaim.id))?.recoverySettledAt,
    ).toEqual(settledAt);

    // 第二轮：结清之后又欠新款，且距最近一次账满 90 天
    const newDebtAt = new Date(NOW.getTime() + 20 * 24 * 3600_000);
    const newClaim = await store.insert(guaranteedClaim("w1", 3));
    await oweRecovery(repo, "w1", 5_000, newDebtAt);
    const { claim: newRepairClaim } = await completedRepair(store, "w1", 4, 6_000);

    clock.set(new Date(newDebtAt.getTime() + RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    // 只有新的单被升级
    expect((await store.get(newClaim.id))?.status).toBe("recoveryEscalated");
    expect(
      (await store.getRepairByClaim(newRepairClaim.id))?.recoveryEscalatedAt,
    ).toEqual(clock.now());
    // 旧单保持已结清、不被重复处理
    const oldClaimAfter = await store.get(oldClaim.id);
    expect(oldClaimAfter?.status).toBe("guaranteed");
    expect(oldClaimAfter?.recoverySettledAt).toEqual(settledAt);
    const oldRepairAfter = await store.getRepairByClaim(oldRepairClaim.id);
    expect(oldRepairAfter?.recoveryEscalatedAt).toBeUndefined();
    expect(oldRepairAfter?.recoverySettledAt).toEqual(settledAt);
  });

  it("部分扣回、未满 90 天时 advance 不标已结清；满 90 天再 advance 照常升级（#1023：还欠钱绝不退出扫描）", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const guaranteed = await store.insert(guaranteedClaim("w1", 1));
    await oweRecovery(repo, "w1", 4_000);
    const { claim: repairClaim } = await completedRepair(store, "w1", 2, 8_000);
    // 欠 12_000，扣回 5_000：仍欠 7_000
    const recoveredAt = new Date(NOW.getTime() + 10 * 24 * 3600_000);
    await recoverSome(repo, "w1", 5_000, recoveredAt);

    // 第一次 advance：距最近一次账未满 90 天
    clock.set(new Date(recoveredAt.getTime() + RECOVERY_STALE_MS - 1));
    await marketplace.advanceToNow();

    const claimMid = await store.get(guaranteed.id);
    expect(claimMid?.status).toBe("guaranteed");
    expect(claimMid?.recoverySettledAt).toBeUndefined();
    const repairMid = await store.getRepairByClaim(repairClaim.id);
    expect(repairMid?.recoverySettledAt).toBeUndefined();
    expect(repairMid?.recoveryEscalatedAt).toBeUndefined();

    // 第二次 advance：满 90 天，两类都照常升级
    clock.set(new Date(recoveredAt.getTime() + RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    const claimAfter = await store.get(guaranteed.id);
    expect(claimAfter?.status).toBe("recoveryEscalated");
    expect(claimAfter?.recoverySettledAt).toBeUndefined();
    const repairAfter = await store.getRepairByClaim(repairClaim.id);
    expect(repairAfter?.recoveryEscalatedAt).toEqual(clock.now());
    expect(repairAfter?.recoverySettledAt).toBeUndefined();
  });

  it("同一 Worker 同时有 guaranteed Claim 和另派返修单：满 90 天时 Claim 标 recoveryEscalated、返修单写 recoveryEscalatedAt（验收 1）", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const guaranteed = await store.insert(guaranteedClaim("w1", 1));
    await oweRecovery(repo, "w1", 4_000);
    const { claim } = await completedRepair(store, "w1", 2, 8_000);

    clock.set(new Date(NOW.getTime() + RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    // 欠款按 Worker 汇总（12_000 未结）：两类滞留对象在同一次判断里一起标
    expect((await store.get(guaranteed.id))?.status).toBe("recoveryEscalated");
    expect(
      (await store.getRepairByClaim(claim.id))?.recoveryEscalatedAt,
    ).toEqual(clock.now());
    expect((await store.get(claim.id))?.status).toBe("closed");
  });

  // #3560 拆 4：账本改按账户读。整表读 listLedgerEntries stub 成抛错
  // ——再调用就直接失败；ForAccounts 恰好 1 次、只传涉事 Worker 的
  // RECOVERY 账户；别的 Worker（有欠款但没有可升级对象）的账户不传，
  // 输出与改动前相同（该标的标、该结清的结清）。
  it("按账户读涉事 Worker 的 RECOVERY：别人的账户不传、有欠款但不欠账的单不受影响，listLedgerEntries 0 次", async () => {
    const { clock, repo, store, marketplace } = await setup();
    const stale1 = await store.insert(guaranteedClaim("w1", 1));
    const stale2 = await store.insert(guaranteedClaim("w2", 2));
    await oweRecovery(repo, "w1", 8_000);
    await oweRecovery(repo, "w2", 4_000);
    // w3 有欠款但没有可升级对象：不在 byWorker 里，账户不该被读。
    await oweRecovery(repo, "w3", 2_000);
    const fullReadSpy = vi.spyOn(repo, "listLedgerEntries").mockImplementation(
      async () => {
        throw new Error("recoveryStaleRule 不该整表读账本（#3560 拆 4）");
      },
    );
    const forAccountsSpy = vi.spyOn(repo, "listLedgerEntriesForAccounts");

    clock.set(new Date(NOW.getTime() + RECOVERY_STALE_MS));
    await marketplace.advanceToNow();

    // 输出与改动前相同：两名涉事 Worker 的 Claim 都升级；w3 没有单，
    // 不受影响；也没有人被误标已结清（都有欠款）。
    expect((await store.get(stale1.id))?.status).toBe("recoveryEscalated");
    expect((await store.get(stale2.id))?.status).toBe("recoveryEscalated");
    expect((await store.get(stale1.id))?.recoverySettledAt).toBeUndefined();
    expect((await store.get(stale2.id))?.recoverySettledAt).toBeUndefined();
    expect(forAccountsSpy).toHaveBeenCalledTimes(1);
    // 按账插入序，byWorker 的键序不保证——排序后比对账户集合。
    expect([...forAccountsSpy.mock.calls[0]![0]].sort()).toEqual([
      "RECOVERY:w1",
      "RECOVERY:w2",
    ]);
    fullReadSpy.mockRestore();
  });
});
