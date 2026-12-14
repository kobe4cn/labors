// 转账结果登记（#1311，ADR 0015）的核心层测试：财务把一行「待转账」的
// 批次行登记为已转账 / 失败。校验（原因必填、流水号选填、行 id 形状）
// 与失败时不写任何东西在这里测；余额、行状态、登记内容逐项断言。
// 存储层的同一事务语义与两个实现的一致性在契约与两侧失败回滚用例里测
//（app/core/repository-contract.ts、fakes.test.ts、
// app/db/postgres-repository.test.ts）。失败后重新入批的端到端用例在
// marketplace.test.ts 的 runPayout 一节（夹具在那里）。

import { describe, expect, it, vi } from "vitest";

import { balances } from "./ledger";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { createMarketplaceContext } from "./marketplace/context";
import { createPayoutCommands } from "./marketplace/payouts";
import {
  outstandingRecovery,
  recoveryDeduction,
} from "./recovery";
import {
  MAX_BANK_REFERENCE_LENGTH,
  PayoutLineAlreadySettledError,
  PayoutLineNotFoundError,
  PayoutResultInputError,
  isPayoutLineAlreadySettledError,
  isPayoutLineNotFoundError,
  isPayoutResultInputError,
  parseBankReference,
  parsePayoutFailureReason,
  recordPayoutResult,
} from "./payout-result";
import { saveWorkerBankAccountFixture } from "../test/worker-routes";

const NOW = new Date("2026-12-14T08:00:00.000Z");
const WORKER = "worker-1";
const OPERATOR = "operator-1";
const REASON = "Account name does not match";
/** 时钟先走一段，证明登记的 at 取的是登记当下而不是建批时刻。 */
const REGISTERED_OFFSET_MS = 5 * 60_000;

function deps(clock: FakeClock, repo: InMemoryRepository) {
  return { repo, now: () => clock.now() };
}

/**
 * 造一个只有一行「待转账」的批次：Worker 有银行账户，验收已把 payable
 * 记进 PAYABLE:<w>，recovery > 0 时另有一笔未结 Recovery（夹具同
 * marketplace.test.ts 的 oweRecovery：直接记 RECOVERY:<w> → GUARANTEE）。
 * 走真实的 runPayout 建批，行金额与扣回额由 planPayout 算出。
 */
async function pendingBatch(options: { payable: number; recovery?: number }) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const payouts = createPayoutCommands(
    createMarketplaceContext({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    }),
  );
  await repo.createUser({
    id: WORKER,
    phone: "+64219990111",
    role: "worker",
  });
  await saveWorkerBankAccountFixture(repo, WORKER, NOW);
  await repo.appendLedgerEntry({
    at: NOW,
    from: "SECURED:job-1",
    to: `PAYABLE:${WORKER}`,
    amount: options.payable,
    memo: "Acceptance",
  });
  const recovery = options.recovery ?? 0;
  if (recovery > 0) {
    await repo.appendLedgerEntry({
      at: NOW,
      from: `RECOVERY:${WORKER}`,
      to: "GUARANTEE",
      amount: recovery,
      memo: "Guarantee refund recovery",
    });
  }
  const payout = await payouts.runPayout("op-1");
  const lines = (await repo.getPayoutBatch(payout.id))!.lines;
  // 只有一行、待转账：后面的用例直接拿它登记
  expect(lines.map((line) => line.status)).toEqual(["pending"]);
  const recovered = recoveryDeduction(options.payable, recovery);
  expect(lines[0]).toMatchObject({
    workerId: WORKER,
    amount: options.payable - recovered,
    recovered,
  });
  return { clock, repo, line: lines[0]! };
}

/** 登记前后逐项比对的三样：账本、登记表、批次行状态。 */
async function storedState(repo: InMemoryRepository) {
  return {
    ledger: await repo.listLedgerEntries(),
    results: await repo.listPayoutLineResults(),
    lineStatuses: (await repo.listPayoutLines()).map((line) => line.status),
  };
}

describe("recordPayoutResult：登记「已转账」（验收 1）", () => {
  it("批次行变 paid，账本记 PAYOUT_PENDING:<w> → PAIDOUT:<w>（金额 = 行金额），登记带操作人、时间、流水号", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 12_345 });
    const ledgerBefore = await repo.listLedgerEntries();
    expect(await repo.listPayoutLineResults()).toEqual([]);
    clock.advance(REGISTERED_OFFSET_MS);
    const registeredAt = clock.now();

    const result = await recordPayoutResult(deps(clock, repo), {
      lineId: line.id,
      outcome: "paid",
      bankReference: " TRF-2026-000123 ",
      operatorId: OPERATOR,
    });

    // 登记记录：id 由仓库分配；流水号去掉首尾空白；已转账没有原因
    expect(typeof result.id).toBe("string");
    expect(result).toEqual({
      id: result.id,
      payoutLineId: line.id,
      outcome: "paid",
      bankReference: "TRF-2026-000123",
      operatorId: OPERATOR,
      at: registeredAt,
    });
    expect(await repo.listPayoutLineResults()).toEqual([result]);

    // 批次行离开待转账
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "paid",
    ]);

    // 账本只多一条：金额等于该行金额，不带 jobId
    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + 1);
    expect(ledgerAfter.at(-1)).toMatchObject({
      at: registeredAt,
      from: `PAYOUT_PENDING:${WORKER}`,
      to: `PAIDOUT:${WORKER}`,
      amount: line.amount,
    });
    expect(ledgerAfter.at(-1)!.jobId).toBeUndefined();
    // 前面的账目原样保留
    expect(ledgerAfter.slice(0, -1)).toEqual(ledgerBefore);

    // 余额：待转账清空，已转账 = 行金额，应付不受影响
    const after = balances(ledgerAfter);
    expect(after.get(`PAYOUT_PENDING:${WORKER}`)).toBe(0);
    expect(after.get(`PAIDOUT:${WORKER}`)).toBe(line.amount);
    expect(after.get(`PAYABLE:${WORKER}`)).toBe(0);
  });

  it("流水号选填：没填或只有空白时不带 bankReference 键；首尾空白去掉", async () => {
    const first = await pendingBatch({ payable: 1_000 });
    const withoutField = await recordPayoutResult(deps(first.clock, first.repo), {
      lineId: first.line.id,
      outcome: "paid",
      operatorId: OPERATOR,
    });
    expect("bankReference" in withoutField).toBe(false);
    expect(await first.repo.listPayoutLineResults()).toEqual([withoutField]);

    const blank = await pendingBatch({ payable: 1_000 });
    const blankField = await recordPayoutResult(deps(blank.clock, blank.repo), {
      lineId: blank.line.id,
      outcome: "paid",
      bankReference: "   ",
      operatorId: OPERATOR,
    });
    expect("bankReference" in blankField).toBe(false);
    expect(await blank.repo.listPayoutLineResults()).toEqual([blankField]);
  });
});
