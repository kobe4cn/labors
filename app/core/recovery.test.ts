import { describe, expect, it } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  FakeTranslator,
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
    translator: new FakeTranslator(),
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
});
