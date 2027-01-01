// 转账结果登记（#1311，ADR 0015）的核心层测试：财务把一行「待转账」的
// 批次行登记为已转账 / 失败。校验（原因必填、流水号选填、行 id 形状）
// 与失败时不写任何东西在这里测；余额、行状态、登记内容逐项断言。
// 存储层的同一事务语义与两个实现的一致性在契约与两侧失败回滚用例里测
//（app/core/repository-contract.ts、fakes.test.ts、
// app/db/postgres-repository.test.ts）。失败后重新入批的端到端用例在
// marketplace.test.ts 的 runPayout 一节（夹具在那里）。

import { describe, expect, it, vi } from "vitest";

import { withoutIds } from "../test/without-ids";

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
import {
  createPayoutCommands,
  type PayoutCommands,
} from "./marketplace/payouts";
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
  recordPayoutBatchResult,
  recordPayoutBatchResultDetailed,
  recordPayoutResult,
  type PayoutResultDeps,
  type PayoutResultErrorCode,
  type RecordPayoutBatchResultInput,
  type RecordPayoutResultInput,
} from "./payout-result";
import { recoveryActionLedgerEntry } from "./recovery-actions";
import { allMaliciousStrings, nonStrings } from "../test/malicious-inputs";
import { saveWorkerBankAccountFixture } from "../test/worker-routes";

const NOW = new Date("2026-12-14T08:00:00.000Z");
const WORKER = "worker-1";
const OPERATOR = "operator-1";
const REASON = "Account name does not match";
/** 时钟先走一段，证明登记的 at 取的是登记当下而不是建批时刻。 */
const REGISTERED_OFFSET_MS = 5 * 60_000;

function deps(
  clock: FakeClock,
  repo: InMemoryRepository,
  extra?: Partial<PayoutResultDeps>,
) {
  return { repo, now: () => clock.now(), ...extra };
}

/** 一套走真实 runPayout 建批的夹具：内存仓库 + 可拨动的假时钟。 */
function payoutFixture() {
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
  return { clock, repo, payouts };
}

/**
 * 建一位有银行账户、有一笔验收应付的 Worker：验收已把 payable 记进
 * PAYABLE:<w>，recovery > 0 时另有一笔未结 Recovery（夹具同
 * marketplace.test.ts 的 oweRecovery：直接记 RECOVERY:<w> → GUARANTEE）。
 */
async function workerWithPayable(
  repo: InMemoryRepository,
  workerId: string,
  options: { phone: string; job: string; payable: number; recovery?: number },
) {
  await repo.createUser({ id: workerId, phone: options.phone, role: "worker" });
  await saveWorkerBankAccountFixture(repo, workerId, NOW);
  await repo.appendLedgerEntry({
    at: NOW,
    from: `SECURED:${options.job}`,
    to: `PAYABLE:${workerId}`,
    amount: options.payable,
    memo: "Acceptance",
  });
  const recovery = options.recovery ?? 0;
  if (recovery > 0) {
    await repo.appendLedgerEntry({
      at: NOW,
      from: `RECOVERY:${workerId}`,
      to: "GUARANTEE",
      amount: recovery,
      memo: "Guarantee refund recovery",
    });
  }
}

/**
 * 造一个只有一行「待转账」的批次：Worker 有银行账户，验收已把 payable
 * 记进 PAYABLE:<w>，recovery > 0 时另有一笔未结 Recovery。走真实的
 * runPayout 建批，行金额与扣回额由 planPayout 算出。
 */
async function pendingBatch(options: { payable: number; recovery?: number }) {
  const { clock, repo, payouts } = payoutFixture();
  await workerWithPayable(repo, WORKER, {
    phone: "+64219990111",
    job: "job-1",
    ...options,
  });
  const payout = await payouts.runPayout("op-1");
  const lines = (await repo.getPayoutBatch(payout.id))!.lines;
  // 只有一行、待转账：后面的用例直接拿它登记
  expect(lines.map((line) => line.status)).toEqual(["pending"]);
  const recovered = recoveryDeduction(
    options.payable,
    options.recovery ?? 0,
  );
  expect(lines[0]).toMatchObject({
    workerId: WORKER,
    amount: options.payable - recovered,
    recovered,
  });
  return { clock, repo, payouts, line: lines[0]! };
}

/**
 * 三行批次里的三位 Worker（全批登记用，#1440）：各有 10 000 应付，
 * worker-3 另有 5 000 未结 Recovery（建批时全额扣回），行金额是扣回后
 * 的 5 000（扣回额由 planPayout 算，下面断言）。
 */
const BATCH_WORKERS = [
  { workerId: "worker-1", phone: "+64219990201", amount: 10_000, recovered: 0 },
  { workerId: "worker-2", phone: "+64219990202", amount: 10_000, recovered: 0 },
  { workerId: "worker-3", phone: "+64219990203", amount: 5_000, recovered: 5_000 },
] as const;

/** 造一个三行全是「待转账」的批次（全批登记用），行按行号排序。 */
async function threeLineBatch() {
  const { clock, repo, payouts } = payoutFixture();
  for (const [index, worker] of BATCH_WORKERS.entries()) {
    await workerWithPayable(repo, worker.workerId, {
      phone: worker.phone,
      job: `job-${index + 1}`,
      payable: 10_000,
      recovery: worker.recovered,
    });
  }
  const payout = await payouts.runPayout("op-1");
  const lines = (await repo.getPayoutBatch(payout.id))!.lines;
  expect(
    lines.map((line) => [
      line.workerId,
      line.amount,
      line.recovered,
      line.status,
    ]),
  ).toEqual(
    BATCH_WORKERS.map((worker) => [
      worker.workerId,
      worker.amount,
      worker.recovered,
      "pending",
    ]),
  );
  return { clock, repo, payouts, payoutId: payout.id, lines };
}

/**
 * 同一位 Worker 又有一笔验收应付，再走一次真实的 runPayout 建第二个
 * 批次（给「行不属于这个 payoutId」的用例当别的批次的行）。
 */
async function anotherBatch(
  payouts: PayoutCommands,
  repo: InMemoryRepository,
  options: { payable: number },
) {
  await repo.appendLedgerEntry({
    at: NOW,
    from: "SECURED:job-2",
    to: `PAYABLE:${WORKER}`,
    amount: options.payable,
    memo: "Acceptance",
  });
  const payout = await payouts.runPayout("op-1");
  const lines = (await repo.getPayoutBatch(payout.id))!.lines;
  expect(lines.map((line) => line.status)).toEqual(["pending"]);
  return { payoutId: payout.id, line: lines[0]! };
}

/** 登记前后逐项比对的三样：账本、登记表、批次行状态。 */
async function storedState(repo: InMemoryRepository) {
  return {
    ledger: await repo.listLedgerEntries(),
    results: await repo.listPayoutLineResults(),
    lineStatuses: (await repo.listPayoutLines()).map((line) => line.status),
  };
}

/**
 * 命令返回的完整结果去掉 workerId，得到仓库落库的登记记录（#3281 起命令
 * 多带 workerId 给审计条目，仓库的记录上没有这个键）。
 */
function storedOf<T extends { workerId: string }>(result: T) {
  const { workerId: _workerId, ...stored } = result;
  return stored;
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

    // 登记记录：id 由仓库分配；流水号去掉首尾空白；已转账没有原因；
    // workerId 是命令多带的（审计条目的主体），不是仓库记录的字段
    expect(typeof result.id).toBe("string");
    expect(result).toEqual({
      id: result.id,
      payoutLineId: line.id,
      outcome: "paid",
      bankReference: "TRF-2026-000123",
      operatorId: OPERATOR,
      at: registeredAt,
      workerId: WORKER,
    });
    expect(await repo.listPayoutLineResults()).toEqual([storedOf(result)]);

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

  it("行上带 Recovery 扣回时，已转账只转行金额（扣回后的净额），RECOVERY 不动（审查补）", async () => {
    const { clock, repo, line } = await pendingBatch({
      payable: 10_000,
      recovery: 8_000,
    });
    expect(line.recovered).toBeGreaterThan(0);
    const before = balances(await repo.listLedgerEntries());
    clock.advance(REGISTERED_OFFSET_MS);

    await recordPayoutResult(deps(clock, repo), {
      lineId: line.id,
      outcome: "paid",
      operatorId: OPERATOR,
    });

    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter.at(-1)).toMatchObject({
      from: `PAYOUT_PENDING:${WORKER}`,
      to: `PAIDOUT:${WORKER}`,
      amount: 10_000 - line.recovered,
    });
    const after = balances(ledgerAfter);
    expect(after.get(`PAYOUT_PENDING:${WORKER}`)).toBe(0);
    expect(after.get(`PAIDOUT:${WORKER}`)).toBe(10_000 - line.recovered);
    expect(after.get(`RECOVERY:${WORKER}`) ?? 0).toBe(
      before.get(`RECOVERY:${WORKER}`) ?? 0,
    );
  });

  it("流水号选填：没填或只有空白时不带 bankReference 键；首尾空白去掉", async () => {
    const first = await pendingBatch({ payable: 1_000 });
    const withoutField = await recordPayoutResult(deps(first.clock, first.repo), {
      lineId: first.line.id,
      outcome: "paid",
      operatorId: OPERATOR,
    });
    expect("bankReference" in withoutField).toBe(false);
    expect(await first.repo.listPayoutLineResults()).toEqual([
      storedOf(withoutField),
    ]);

    const blank = await pendingBatch({ payable: 1_000 });
    const blankField = await recordPayoutResult(deps(blank.clock, blank.repo), {
      lineId: blank.line.id,
      outcome: "paid",
      bankReference: "   ",
      operatorId: OPERATOR,
    });
    expect("bankReference" in blankField).toBe(false);
    expect(await blank.repo.listPayoutLineResults()).toEqual([
      storedOf(blankField),
    ]);
  });
});

/**
 * 包一层仓库，记下进锁、读行、写库各发生过几次、是不是在锁里（锁的
 * key 与「锁里不要再嵌套拿锁」靠 lockKeys 断言）。
 */
function trackedDeps(clock: FakeClock, repo: InMemoryRepository) {
  const lockKeys: string[] = [];
  const readsInLock: boolean[] = [];
  const batchReadsInLock: boolean[] = [];
  const writesInLock: boolean[] = [];
  let inLock = false;
  const listLines = repo.listPayoutLines.bind(repo);
  const getBatch = repo.getPayoutBatchMasked.bind(repo);
  const record = repo.recordPayoutLineResult.bind(repo);
  const tracked: PayoutResultDeps["repo"] = {
    exclusive: async (key, fn) => {
      lockKeys.push(key);
      inLock = true;
      try {
        return await repo.exclusive(key, fn);
      } finally {
        inLock = false;
      }
    },
    listPayoutLines: async () => {
      readsInLock.push(inLock);
      return listLines();
    },
    getPayoutBatchMasked: (id) => {
      batchReadsInLock.push(inLock);
      return getBatch(id);
    },
    recordPayoutLineResult: (result, entries) => {
      writesInLock.push(inLock);
      return record(result, entries);
    },
  };
  return {
    deps: { repo: tracked, now: () => clock.now() },
    lockKeys,
    readsInLock,
    batchReadsInLock,
    writesInLock,
  };
}

/** 逐项被拒的输入：每条只让一个字段不合法，其余字段都用真实值。 */
const INVALID_INPUTS: Array<{
  name: string;
  input: (lineId: string) => RecordPayoutResultInput;
  code: PayoutResultErrorCode;
}> = [
  // outcome
  { name: "outcome 不是 paid / failed", code: "invalid_outcome", input: (lineId) => ({ lineId, outcome: "settled", operatorId: OPERATOR }) },
  { name: "outcome 大小写不同（PAID）", code: "invalid_outcome", input: (lineId) => ({ lineId, outcome: "PAID", operatorId: OPERATOR }) },
  { name: "outcome 带空格", code: "invalid_outcome", input: (lineId) => ({ lineId, outcome: " failed", operatorId: OPERATOR }) },
  { name: "outcome 没传", code: "invalid_outcome", input: (lineId) => ({ lineId, outcome: undefined, operatorId: OPERATOR }) },
  { name: "outcome 是数组", code: "invalid_outcome", input: (lineId) => ({ lineId, outcome: ["paid"], operatorId: OPERATOR }) },
  { name: "outcome 是 Symbol（隐式转字符串会抛 TypeError）", code: "invalid_outcome", input: (lineId) => ({ lineId, outcome: Symbol("paid"), operatorId: OPERATOR }) },
  // lineId
  { name: "lineId 空串", code: "invalid_line", input: () => ({ lineId: "", outcome: "paid", operatorId: OPERATOR }) },
  { name: "lineId 带路径", code: "invalid_line", input: () => ({ lineId: "../payout-lines/1", outcome: "paid", operatorId: OPERATOR }) },
  { name: "lineId 带控制字符", code: "invalid_line", input: () => ({ lineId: "line\n1", outcome: "paid", operatorId: OPERATOR }) },
  { name: "lineId 是非 ASCII 近形字符", code: "invalid_line", input: () => ({ lineId: "ｌｉｎｅ", outcome: "paid", operatorId: OPERATOR }) },
  { name: "lineId 超长（129 字符）", code: "invalid_line", input: () => ({ lineId: "x".repeat(129), outcome: "paid", operatorId: OPERATOR }) },
  { name: "lineId 非字符串", code: "invalid_line", input: () => ({ lineId: 42, outcome: "paid", operatorId: OPERATOR }) },
  { name: "lineId 是只有一个合法值的数组", code: "invalid_line", input: () => ({ lineId: [crypto.randomUUID()], outcome: "paid", operatorId: OPERATOR }) },
  // bankReference
  { name: "流水号 51 字符", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: "a".repeat(MAX_BANK_REFERENCE_LENGTH + 1), operatorId: OPERATOR }) },
  { name: "流水号带 TAB", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: "TRF\t123", operatorId: OPERATOR }) },
  { name: "流水号带 NUL", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: "TRF\u0000123", operatorId: OPERATOR }) },
  { name: "流水号带 DEL", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: "TRF\u007f123", operatorId: OPERATOR }) },
  // 不可见字符与单独代理字符（#1393）：流水号是审计字段，trim 之前拦
  { name: "流水号带双向控制符 RLO", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: "TRF\u202e123", operatorId: OPERATOR }) },
  { name: "流水号带零宽空格", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: "TRF\u200b123", operatorId: OPERATOR }) },
  { name: "流水号开头是 BOM", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: "\ufeffTRF-123", operatorId: OPERATOR }) },
  { name: "流水号带替换字符 U+FFFD（编码损坏的痕迹）", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: "TRF\ufffd123", operatorId: OPERATOR }) },
  { name: "流水号带单独代理字符", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: "TRF-\ud800123", operatorId: OPERATOR }) },
  { name: "流水号 null", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: null, operatorId: OPERATOR }) },
  { name: "流水号是数字", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: 42, operatorId: OPERATOR }) },
  { name: "流水号是只有一个合法值的数组", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: ["TRF-1"], operatorId: OPERATOR }) },
  { name: "流水号是 Symbol（隐式转字符串会抛 TypeError）", code: "invalid_bank_reference", input: (lineId) => ({ lineId, outcome: "paid", bankReference: Symbol("TRF"), operatorId: OPERATOR }) },
  // 已转账不能带原因（表的 CHECK：paid 时 reason 为空）
  { name: "已转账却带原因", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "paid", reason: REASON, operatorId: OPERATOR }) },
  { name: "已转账带的原因是数字", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "paid", reason: 42, operatorId: OPERATOR }) },
  { name: "已转账带的原因是 null", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "paid", reason: null, operatorId: OPERATOR }) },
  // 失败原因必填
  { name: "失败原因是空串", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "", operatorId: OPERATOR }) },
  { name: "失败原因只有空白", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "   ", operatorId: OPERATOR }) },
  { name: "失败原因只有 TAB", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "\t", operatorId: OPERATOR }) },
  { name: "失败原因带 LF", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "Account closed\n", operatorId: OPERATOR }) },
  { name: "失败原因带 CR", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "Account\r closed", operatorId: OPERATOR }) },
  { name: "失败原因带 NUL", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "Account\u0000closed", operatorId: OPERATOR }) },
  { name: "失败原因带 DEL", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "Account\u007fclosed", operatorId: OPERATOR }) },
  // 只含零宽等不可见字符（G4 POUT-012）：trim 后看似空白、原因列显示空白，一律拒绝
  { name: "失败原因是纯零宽空格（U+200B×2）", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "\u200B\u200B", operatorId: OPERATOR }) },
  { name: "失败原因是 BOM（U+FEFF）", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "\uFEFF", operatorId: OPERATOR }) },
  { name: "失败原因是 ZWNJ + ZWJ（U+200C U+200D）", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "\u200C\u200D", operatorId: OPERATOR }) },
  { name: "失败原因是零宽夹空格", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "\u200B \u200B", operatorId: OPERATOR }) },
  { name: "失败原因夹带双向覆盖符", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "账号\u202E已注销", operatorId: OPERATOR }) },
  { name: "失败原因夹带 isolate 控制符", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "Account\u2066closed", operatorId: OPERATOR }) },
  { name: "失败原因超长（501 字符）", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: "あ".repeat(501), operatorId: OPERATOR }) },
  { name: "失败原因没传", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", operatorId: OPERATOR }) },
  { name: "失败原因是 null", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: null, operatorId: OPERATOR }) },
  { name: "失败原因是数字", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: 42, operatorId: OPERATOR }) },
  { name: "失败原因是数组", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: [REASON], operatorId: OPERATOR }) },
  { name: "失败原因是 Symbol（隐式转字符串会抛 TypeError）", code: "invalid_reason", input: (lineId) => ({ lineId, outcome: "failed", reason: Symbol("x"), operatorId: OPERATOR }) },
];

describe("recordPayoutResult 校验失败：抛 PayoutResultInputError，不进锁、不读行、什么都不写", () => {
  it.each(INVALID_INPUTS)("$name：code = $code", async ({ input, code }) => {
    const { clock, repo, line } = await pendingBatch({ payable: 1_000 });
    const before = await storedState(repo);
    const tracked = trackedDeps(clock, repo);

    const promise = recordPayoutResult(tracked.deps, input(line.id));
    await expect(promise).rejects.toBeInstanceOf(PayoutResultInputError);
    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toMatchObject({ name: "PayoutResultInputError", code });
    expect(isPayoutResultInputError(error)).toBe(true);
    expect(tracked.lockKeys).toEqual([]);
    expect(tracked.readsInLock).toEqual([]);
    expect(tracked.writesInLock).toEqual([]);
    expect(await storedState(repo)).toEqual(before);
  });

  it("错误信息不带原因、流水号原文", async () => {
    const secretReason = "Account 12-3456-0000001-000 closed";
    let caught: unknown;
    try {
      parsePayoutFailureReason("x".repeat(501) + secretReason);
    } catch (error) {
      caught = error;
    }
    expect(isPayoutResultInputError(caught)).toBe(true);
    expect(String(caught)).not.toContain(secretReason);

    let bankCaught: unknown;
    try {
      parseBankReference(`TRF-${"x".repeat(47)}${secretReason}`);
    } catch (error) {
      bankCaught = error;
    }
    expect(isPayoutResultInputError(bankCaught)).toBe(true);
    expect(String(bankCaught)).not.toContain("TRF-");
  });

  it("operatorId 为空串：拒绝（同 runPayout、processRecovery），不进锁、什么都不写", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 1_000 });
    const before = await storedState(repo);
    const tracked = trackedDeps(clock, repo);

    await expect(
      recordPayoutResult(tracked.deps, {
        lineId: line.id,
        outcome: "paid",
        operatorId: "",
      }),
    ).rejects.toThrow(/operator id must not be empty/);

    expect(tracked.lockKeys).toEqual([]);
    expect(tracked.readsInLock).toEqual([]);
    expect(tracked.writesInLock).toEqual([]);
    expect(await storedState(repo)).toEqual(before);
  });
});

describe("recordPayoutResult：登记「失败」（验收 2）", () => {
  it("行上有扣回：行变 failed，账本记 PAYOUT_PENDING → PAYABLE（行金额）与 RECOVERY → PAYABLE（recovered），PAYABLE 与未结 Recovery 回到建批前，登记带原因", async () => {
    // 应付 10_000、欠 Recovery 8_000：建批扣回 min(8_000, 10_000 × 50%) = 5_000，行金额 5_000
    const { clock, repo, line } = await pendingBatch({
      payable: 10_000,
      recovery: 8_000,
    });
    const ledgerBefore = await repo.listLedgerEntries();
    // 登记前：应付已全部转进待转账与扣回，剩 3_000 未结 Recovery
    const payableBefore = balances(ledgerBefore).get(`PAYABLE:${WORKER}`);
    const recoveryBefore = outstandingRecovery(ledgerBefore, WORKER);
    expect(payableBefore).toBe(0);
    expect(recoveryBefore).toBe(3_000);
    clock.advance(REGISTERED_OFFSET_MS);
    const registeredAt = clock.now();

    const result = await recordPayoutResult(deps(clock, repo), {
      lineId: line.id,
      outcome: "failed",
      reason: ` ${REASON} `,
      operatorId: OPERATOR,
    });

    // 登记记录：原因去掉首尾空白；失败没有流水号键；workerId 是命令多带的
    expect(typeof result.id).toBe("string");
    expect(result).toEqual({
      id: result.id,
      payoutLineId: line.id,
      outcome: "failed",
      reason: REASON,
      operatorId: OPERATOR,
      at: registeredAt,
      workerId: WORKER,
    });
    expect("bankReference" in result).toBe(false);
    expect(await repo.listPayoutLineResults()).toEqual([storedOf(result)]);

    // 批次行离开待转账，变成失败
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "failed",
    ]);

    // 账本多两条：行金额退回应付，扣回的 Recovery 反记回去
    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + 2);
    expect(ledgerAfter.slice(0, -2)).toEqual(ledgerBefore);
    expect(ledgerAfter.slice(-2)).toEqual([
      expect.objectContaining({
        at: registeredAt,
        from: `PAYOUT_PENDING:${WORKER}`,
        to: `PAYABLE:${WORKER}`,
        amount: 5_000,
      }),
      expect.objectContaining({
        at: registeredAt,
        from: `RECOVERY:${WORKER}`,
        to: `PAYABLE:${WORKER}`,
        amount: 5_000,
      }),
    ]);
    for (const entry of ledgerAfter.slice(-2)) {
      expect(entry.jobId).toBeUndefined();
    }

    // 余额回到建批前：PAYABLE 回升、待转账清空、未结 Recovery 回升
    const after = balances(ledgerAfter);
    expect(after.get(`PAYOUT_PENDING:${WORKER}`)).toBe(0);
    expect(after.get(`PAIDOUT:${WORKER}`)).toBeUndefined();
    expect(after.get(`PAYABLE:${WORKER}`)).toBe(10_000);
    expect(outstandingRecovery(ledgerAfter, WORKER)).toBe(8_000);
  });

  it("行上没有扣回（recovered = 0）：只多一条 PAYOUT_PENDING → PAYABLE，不记 RECOVERY", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 7_500 });
    expect(line.recovered).toBe(0);
    const ledgerBefore = await repo.listLedgerEntries();

    await recordPayoutResult(deps(clock, repo), {
      lineId: line.id,
      outcome: "failed",
      reason: REASON,
      operatorId: OPERATOR,
    });

    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "failed",
    ]);
    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + 1);
    expect(ledgerAfter.at(-1)).toMatchObject({
      from: `PAYOUT_PENDING:${WORKER}`,
      to: `PAYABLE:${WORKER}`,
      amount: 7_500,
    });
    expect(balances(ledgerAfter).get(`PAYABLE:${WORKER}`)).toBe(7_500);
    expect(
      ledgerAfter.filter((entry) => entry.from.startsWith("RECOVERY:")),
    ).toHaveLength(0);
  });

  it("建批后 Recovery 被核销：失败时仍按行上的 recovered 反记（恢复到建批前），不按核销后的余额重算", async () => {
    const { clock, repo, line } = await pendingBatch({
      payable: 10_000,
      recovery: 8_000,
    });
    // 建批后剩下的 3_000 未结 Recovery 被核销（处理与扣回同锁，这里直接走仓库）
    const remaining = outstandingRecovery(await repo.listLedgerEntries(), WORKER);
    expect(remaining).toBe(3_000);
    const action = {
      workerId: WORKER,
      kind: "write_off",
      amount: remaining,
      reason: "Debt uncollectable",
      operatorId: OPERATOR,
      at: clock.now(),
    } as const;
    await repo.recordRecoveryAction(action, recoveryActionLedgerEntry(action));
    expect(outstandingRecovery(await repo.listLedgerEntries(), WORKER)).toBe(0);
    const ledgerBefore = await repo.listLedgerEntries();

    await recordPayoutResult(deps(clock, repo), {
      lineId: line.id,
      outcome: "failed",
      reason: REASON,
      operatorId: OPERATOR,
    });

    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + 2);
    expect(ledgerAfter.at(-1)).toMatchObject({
      from: `RECOVERY:${WORKER}`,
      to: `PAYABLE:${WORKER}`,
      amount: line.recovered,
    });
    // PAYABLE 回到建批前；反记的那 5_000 重新成为未结 Recovery（核销掉的 3_000 不回来）
    expect(balances(ledgerAfter).get(`PAYABLE:${WORKER}`)).toBe(10_000);
    expect(outstandingRecovery(ledgerAfter, WORKER)).toBe(5_000);
  });
});

describe("recordPayoutResult：已经登记过的行再登记（验收 3）", () => {
  // 先登记 first、再登记 second：两个方向都只成功第一次
  it.each([
    ["paid", "failed"],
    ["failed", "paid"],
  ] as const)("先登记 %s 再登记 %s：第二次抛 PayoutLineAlreadySettledError，账本和登记表不变，写库只发生一次", async (first, second) => {
    const { clock, repo, line } = await pendingBatch({
      payable: 10_000,
      recovery: 8_000,
    });
    const tracked = trackedDeps(clock, repo);
    const inputOf = (outcome: "paid" | "failed"): RecordPayoutResultInput => ({
      lineId: line.id,
      outcome,
      bankReference: `TRF-${outcome}`,
      reason: outcome === "failed" ? REASON : undefined,
      operatorId: OPERATOR,
    });

    const firstResult = await recordPayoutResult(tracked.deps, inputOf(first));
    const ledgerAfterFirst = await repo.listLedgerEntries();

    await expect(
      recordPayoutResult(tracked.deps, inputOf(second)),
    ).rejects.toBeInstanceOf(PayoutLineAlreadySettledError);

    // 行停在第一次的结果；账本和登记表都只有第一次的；仓库的写库只被调了一次
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([first]);
    expect(await repo.listLedgerEntries()).toEqual(ledgerAfterFirst);
    expect(await repo.listPayoutLineResults()).toEqual([storedOf(firstResult)]);
    expect(tracked.writesInLock).toEqual([true]);
  });

  it("两次并发登记同一行：只成功一次，另一次抛冲突，账本和登记表只多成功那一次的", async () => {
    // 已转账多 1 条账目，失败多 2 条：账本条数能区分出是谁成功了
    const { clock, repo, line } = await pendingBatch({
      payable: 10_000,
      recovery: 8_000,
    });
    const ledgerBefore = await repo.listLedgerEntries();

    const results = await Promise.allSettled([
      recordPayoutResult(deps(clock, repo), {
        lineId: line.id,
        outcome: "paid",
        bankReference: "TRF-1",
        operatorId: OPERATOR,
      }),
      recordPayoutResult(deps(clock, repo), {
        lineId: line.id,
        outcome: "failed",
        reason: REASON,
        operatorId: OPERATOR,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      PayoutLineAlreadySettledError,
    );
    const won = (
      fulfilled[0] as PromiseFulfilledResult<{
        outcome: "paid" | "failed";
        workerId: string;
      }>
    ).value;
    const expectedTo = won.outcome === "paid" ? "PAIDOUT" : "PAYABLE";
    const expectedCount = won.outcome === "paid" ? 1 : 2;

    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + expectedCount);
    expect(ledgerAfter.slice(0, -expectedCount)).toEqual(ledgerBefore);
    for (const entry of ledgerAfter.slice(-expectedCount)) {
      expect(entry).toMatchObject({ to: `${expectedTo}:${WORKER}` });
    }
    expect(await repo.listPayoutLineResults()).toEqual([storedOf(won)]);
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      won.outcome,
    ]);
  });

  it("行不存在：抛 PayoutLineNotFoundError，账本、登记表、批次行都不变", async () => {
    const { clock, repo } = await pendingBatch({ payable: 1_000 });
    const before = await storedState(repo);

    const promise = recordPayoutResult(deps(clock, repo), {
      lineId: crypto.randomUUID(),
      outcome: "paid",
      operatorId: OPERATOR,
    });
    await expect(promise).rejects.toBeInstanceOf(PayoutLineNotFoundError);
    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(isPayoutLineNotFoundError(error)).toBe(true);
    expect(await storedState(repo)).toEqual(before);
  });

  it("登记在 exclusive(\"payout\") 里执行：读行、写库都发生在锁里，只拿一次锁、不嵌套", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 1_000 });
    const tracked = trackedDeps(clock, repo);

    await recordPayoutResult(tracked.deps, {
      lineId: line.id,
      outcome: "paid",
      operatorId: OPERATOR,
    });

    expect(tracked.lockKeys).toEqual(["payout"]);
    expect(tracked.readsInLock).toEqual([true]);
    expect(tracked.writesInLock).toEqual([true]);
  });
});

describe("recordPayoutResult 带 payoutId：核对行属于这个批次（#1440）", () => {
  it("行属于这个 payoutId：照常登记，登记记录的操作人是入参的 operatorId", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 1_000 });

    const result = await recordPayoutResult(deps(clock, repo), {
      payoutId: line.payoutId,
      lineId: line.id,
      outcome: "paid",
      bankReference: "TRF-1",
      operatorId: OPERATOR,
    });

    expect(result).toMatchObject({
      payoutLineId: line.id,
      outcome: "paid",
      bankReference: "TRF-1",
      operatorId: OPERATOR,
      at: NOW,
      workerId: WORKER,
    });
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "paid",
    ]);
    expect(await repo.listPayoutLineResults()).toEqual([storedOf(result)]);
  });

  it.each([["paid"], ["failed"]] as const)(
    "行属于别的批次、登记 %s：抛 PayoutLineNotFoundError，账本、登记表、批次行都不变，不写库",
    async (outcome) => {
      const { clock, repo, payouts, line } = await pendingBatch({
        payable: 1_000,
      });
      const other = await anotherBatch(payouts, repo, { payable: 2_000 });
      expect(other.payoutId).not.toBe(line.payoutId);
      const before = await storedState(repo);
      const tracked = trackedDeps(clock, repo);

      const promise = recordPayoutResult(tracked.deps, {
        payoutId: line.payoutId,
        lineId: other.line.id,
        outcome,
        reason: outcome === "failed" ? REASON : undefined,
        operatorId: OPERATOR,
      });
      await expect(promise).rejects.toBeInstanceOf(PayoutLineNotFoundError);
      expect(isPayoutLineNotFoundError(await promise.then(
        () => undefined,
        (reason: unknown) => reason,
      ))).toBe(true);

      expect(await storedState(repo)).toEqual(before);
      expect(tracked.writesInLock).toEqual([]);
    },
  );

  it("行属于别的批次且已经登记过：仍抛 PayoutLineNotFoundError（不暴露别的批次行的状态），什么都不写", async () => {
    const { clock, repo, payouts, line } = await pendingBatch({
      payable: 1_000,
    });
    const other = await anotherBatch(payouts, repo, { payable: 2_000 });
    await recordPayoutResult(deps(clock, repo), {
      lineId: other.line.id,
      outcome: "paid",
      operatorId: OPERATOR,
    });
    const before = await storedState(repo);
    const tracked = trackedDeps(clock, repo);

    await expect(
      recordPayoutResult(tracked.deps, {
        payoutId: line.payoutId,
        lineId: other.line.id,
        outcome: "failed",
        reason: REASON,
        operatorId: OPERATOR,
      }),
    ).rejects.toBeInstanceOf(PayoutLineNotFoundError);

    expect(await storedState(repo)).toEqual(before);
    expect(tracked.writesInLock).toEqual([]);
  });
});

/**
 * 断言 promise 以 PayoutResultInputError（指定 code）拒绝，is* 判断也认
 * （全批登记的校验用例共用）。
 */
async function expectInputError(
  promise: Promise<unknown>,
  code: PayoutResultErrorCode,
) {
  await expect(promise).rejects.toBeInstanceOf(PayoutResultInputError);
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toMatchObject({ name: "PayoutResultInputError", code });
  expect(isPayoutResultInputError(error)).toBe(true);
}

/** 全批登记逐项被拒的输入：批次真实存在，被拒时不进锁、不读、一行都不写。 */
const INVALID_BATCH_INPUTS: Array<{
  name: string;
  input: (payoutId: string) => RecordPayoutBatchResultInput;
  code: PayoutResultErrorCode;
}> = [
  // outcome
  { name: "outcome 不是 paid / failed", code: "invalid_outcome", input: (payoutId) => ({ payoutId, outcome: "settled", operatorId: OPERATOR }) },
  { name: "outcome 大小写不同（PAID）", code: "invalid_outcome", input: (payoutId) => ({ payoutId, outcome: "PAID", operatorId: OPERATOR }) },
  { name: "outcome 带空格", code: "invalid_outcome", input: (payoutId) => ({ payoutId, outcome: " failed", operatorId: OPERATOR }) },
  { name: "outcome 没传", code: "invalid_outcome", input: (payoutId) => ({ payoutId, outcome: undefined, operatorId: OPERATOR }) },
  { name: "outcome 是数组", code: "invalid_outcome", input: (payoutId) => ({ payoutId, outcome: ["paid"], operatorId: OPERATOR }) },
  { name: "outcome 是 Symbol（隐式转字符串会抛 TypeError）", code: "invalid_outcome", input: (payoutId) => ({ payoutId, outcome: Symbol("paid"), operatorId: OPERATOR }) },
  // bankReference
  { name: "流水号 51 字符", code: "invalid_bank_reference", input: (payoutId) => ({ payoutId, outcome: "paid", bankReference: "a".repeat(MAX_BANK_REFERENCE_LENGTH + 1), operatorId: OPERATOR }) },
  { name: "流水号带 TAB", code: "invalid_bank_reference", input: (payoutId) => ({ payoutId, outcome: "paid", bankReference: "TRF\t123", operatorId: OPERATOR }) },
  { name: "流水号带 NUL", code: "invalid_bank_reference", input: (payoutId) => ({ payoutId, outcome: "paid", bankReference: "TRF\u0000123", operatorId: OPERATOR }) },
  { name: "流水号带零宽空格", code: "invalid_bank_reference", input: (payoutId) => ({ payoutId, outcome: "paid", bankReference: "TRF​123", operatorId: OPERATOR }) },
  { name: "流水号带单独代理字符", code: "invalid_bank_reference", input: (payoutId) => ({ payoutId, outcome: "paid", bankReference: "TRF-\ud800123", operatorId: OPERATOR }) },
  { name: "流水号 null", code: "invalid_bank_reference", input: (payoutId) => ({ payoutId, outcome: "paid", bankReference: null, operatorId: OPERATOR }) },
  { name: "流水号是数字", code: "invalid_bank_reference", input: (payoutId) => ({ payoutId, outcome: "paid", bankReference: 42, operatorId: OPERATOR }) },
  // 已转账不能带原因（表的 CHECK：paid 时 reason 为空）
  { name: "已转账却带原因", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "paid", reason: REASON, operatorId: OPERATOR }) },
  { name: "已转账带的原因是 null", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "paid", reason: null, operatorId: OPERATOR }) },
  // 失败原因必填
  { name: "失败原因是空串", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "failed", reason: "", operatorId: OPERATOR }) },
  { name: "失败原因只有空白", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "failed", reason: "   ", operatorId: OPERATOR }) },
  { name: "失败原因带 LF", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "failed", reason: "Account closed\n", operatorId: OPERATOR }) },
  { name: "失败原因带 NUL", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "failed", reason: "Account\u0000closed", operatorId: OPERATOR }) },
  { name: "失败原因超长（501 字符）", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "failed", reason: "あ".repeat(501), operatorId: OPERATOR }) },
  { name: "失败原因没传", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "failed", operatorId: OPERATOR }) },
  { name: "失败原因是 null", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "failed", reason: null, operatorId: OPERATOR }) },
  { name: "失败原因是数组", code: "invalid_reason", input: (payoutId) => ({ payoutId, outcome: "failed", reason: [REASON], operatorId: OPERATOR }) },
];

describe("recordPayoutBatchResult：全批登记（验收 2，#1440）", () => {
  it("混合 pending / paid / failed：只登记仍是 pending 的行，{ recorded: 1, skipped: 2 }；账本只多那一行的条目，已登记行的登记记录和账目不变", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const [first, second, third] = lines;
    // 先逐行登记第 2 行「已转账」、第 3 行「失败」，操作人是别人
    const settled = [
      await recordPayoutResult(deps(clock, repo), {
        payoutId,
        lineId: second.id,
        outcome: "paid",
        bankReference: "TRF-SETTLED",
        operatorId: "operator-9",
      }),
      await recordPayoutResult(deps(clock, repo), {
        payoutId,
        lineId: third.id,
        outcome: "failed",
        reason: REASON,
        operatorId: "operator-9",
      }),
    ];
    const settledLineIds = new Set(settled.map((result) => result.payoutLineId));
    clock.advance(REGISTERED_OFFSET_MS);
    const registeredAt = clock.now();
    const ledgerBefore = await repo.listLedgerEntries();
    const tracked = trackedDeps(clock, repo);

    await expect(
      recordPayoutBatchResult(tracked.deps, {
        payoutId,
        outcome: "paid",
        bankReference: " TRF-BATCH-1 ",
        operatorId: OPERATOR,
      }),
    ).resolves.toEqual({ recorded: 1, skipped: 2 });

    // 第 1 行已转账；已登记的两行停在原来的结果
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "paid",
      "paid",
      "failed",
    ]);
    const results = await repo.listPayoutLineResults();
    expect(results).toHaveLength(3);
    // 已登记行的登记记录原样不动
    expect(results.filter((r) => settledLineIds.has(r.payoutLineId))).toEqual(
      settled.map(storedOf),
    );
    // 新登记的只有第 1 行：操作人是入参的 operatorId，流水号去掉首尾空白
    expect(results.filter((r) => !settledLineIds.has(r.payoutLineId))).toEqual([
      {
        id: expect.any(String),
        payoutLineId: first.id,
        outcome: "paid",
        bankReference: "TRF-BATCH-1",
        operatorId: OPERATOR,
        at: registeredAt,
      },
    ]);

    // 账本只多第 1 行的一条，不带 jobId；前面的账目原样保留
    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + 1);
    expect(ledgerAfter.slice(0, -1)).toEqual(ledgerBefore);
    expect(ledgerAfter.at(-1)).toMatchObject({
      at: registeredAt,
      from: "PAYOUT_PENDING:worker-1",
      to: "PAIDOUT:worker-1",
      amount: first.amount,
    });
    expect(ledgerAfter.at(-1)!.jobId).toBeUndefined();
    // 仓库的写库只被调了一次（已登记的两行跳过、不写）
    expect(tracked.writesInLock).toEqual([true]);
  });

  it("recordPayoutBatchResultDetailed：recordedLines 只含本次实际登记的行（已登记、跳过的都不在），行号顺序、只带 lineId 与 workerId（#3281）", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const [first, second, third] = lines;
    // 先逐行登记第 1 行：全批时它被跳过，recordedLines 里不能有它
    await recordPayoutResult(deps(clock, repo), {
      payoutId,
      lineId: first.id,
      outcome: "paid",
      bankReference: "TRF-SETTLED",
      operatorId: "operator-9",
    });

    const detailed = await recordPayoutBatchResultDetailed(deps(clock, repo), {
      payoutId,
      outcome: "failed",
      reason: REASON,
      operatorId: OPERATOR,
    });

    expect(detailed.recorded).toBe(2);
    expect(detailed.skipped).toBe(1);
    expect(detailed.recordedLines).toEqual([
      { lineId: second.id, workerId: second.workerId },
      { lineId: third.id, workerId: third.workerId },
    ]);
    // 只放 id：金额、流水号、原因不进明细（审计只放 ID，#27 红线）。
    // 明细里的 lineId 是随机 id，先去掉再查，否则 id 碰巧含同样数字会
    // 误报（#3853）。
    const dumped = withoutIds(
      JSON.stringify(detailed.recordedLines),
      second.id,
      third.id,
    );
    expect(dumped).not.toContain("10000");
    expect(dumped).not.toContain("5000");
    expect(dumped).not.toContain("TRF");
    expect(dumped).not.toContain(REASON);
  });

  it("全部待转账、登记「已转账」：{ recorded: 3, skipped: 0 }；三行的登记记录是同一个操作人、同一时刻、同一个流水号，账本每行一条 PAYOUT_PENDING:<w> → PAIDOUT:<w>（金额 = 行金额）", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const ledgerBefore = await repo.listLedgerEntries();
    clock.advance(REGISTERED_OFFSET_MS);
    const registeredAt = clock.now();

    await expect(
      recordPayoutBatchResult(deps(clock, repo), {
        payoutId,
        outcome: "paid",
        bankReference: " TRF-BATCH-1 ",
        operatorId: OPERATOR,
      }),
    ).resolves.toEqual({ recorded: 3, skipped: 0 });

    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "paid",
      "paid",
      "paid",
    ]);
    expect(await repo.listPayoutLineResults()).toEqual(
      lines.map((line) => ({
        id: expect.any(String),
        payoutLineId: line.id,
        outcome: "paid",
        bankReference: "TRF-BATCH-1",
        operatorId: OPERATOR,
        at: registeredAt,
      })),
    );
    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + 3);
    expect(ledgerAfter.slice(0, -3)).toEqual(ledgerBefore);
    expect(ledgerAfter.slice(-3)).toEqual(
      lines.map((line) =>
        expect.objectContaining({
          at: registeredAt,
          from: `PAYOUT_PENDING:${line.workerId}`,
          to: `PAIDOUT:${line.workerId}`,
          amount: line.amount,
        }),
      ),
    );
    for (const entry of ledgerAfter.slice(-3)) {
      expect(entry.jobId).toBeUndefined();
    }
  });

  it("登记「失败」：{ recorded: 3, skipped: 0 }，每行带同一个原因、没有流水号；账本按行记 PAYOUT_PENDING → PAYABLE（行金额），行上有扣回的再记一条 RECOVERY → PAYABLE 反记", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const ledgerBefore = await repo.listLedgerEntries();
    clock.advance(REGISTERED_OFFSET_MS);
    const registeredAt = clock.now();

    await expect(
      recordPayoutBatchResult(deps(clock, repo), {
        payoutId,
        outcome: "failed",
        reason: ` ${REASON} `,
        operatorId: OPERATOR,
      }),
    ).resolves.toEqual({ recorded: 3, skipped: 0 });

    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    const results = await repo.listPayoutLineResults();
    expect(results).toEqual(
      lines.map((line) => ({
        id: expect.any(String),
        payoutLineId: line.id,
        outcome: "failed",
        reason: REASON,
        operatorId: OPERATOR,
        at: registeredAt,
      })),
    );
    for (const result of results) {
      expect("bankReference" in result).toBe(false);
    }

    // 账本多 4 条：三行各一条退回应付，worker-3 行上的扣回再反记一条
    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + 4);
    expect(ledgerAfter.slice(0, -4)).toEqual(ledgerBefore);
    expect(
      ledgerAfter.slice(-4).map((entry) => [
        entry.from,
        entry.to,
        entry.amount,
        entry.at,
      ]),
    ).toEqual([
      ["PAYOUT_PENDING:worker-1", "PAYABLE:worker-1", 10_000, registeredAt],
      ["PAYOUT_PENDING:worker-2", "PAYABLE:worker-2", 10_000, registeredAt],
      ["PAYOUT_PENDING:worker-3", "PAYABLE:worker-3", 5_000, registeredAt],
      ["RECOVERY:worker-3", "PAYABLE:worker-3", 5_000, registeredAt],
    ]);
    // 余额：待转账清空，三人的应付回到建批前，worker-3 的未结 Recovery 恢复
    const after = balances(ledgerAfter);
    for (const worker of BATCH_WORKERS) {
      expect(after.get(`PAYOUT_PENDING:${worker.workerId}`)).toBe(0);
      expect(after.get(`PAIDOUT:${worker.workerId}`) ?? 0).toBe(0);
      expect(after.get(`PAYABLE:${worker.workerId}`)).toBe(10_000);
    }
    expect(outstandingRecovery(ledgerAfter, "worker-1")).toBe(0);
    expect(outstandingRecovery(ledgerAfter, "worker-3")).toBe(5_000);
  });

  it("没有待转账的行：{ recorded: 0, skipped: 3 }，账本、登记表、批次行都不变，不写库", async () => {
    const { clock, repo, payoutId } = await threeLineBatch();
    await recordPayoutBatchResult(deps(clock, repo), {
      payoutId,
      outcome: "failed",
      reason: REASON,
      operatorId: OPERATOR,
    });
    const before = await storedState(repo);
    const tracked = trackedDeps(clock, repo);

    await expect(
      recordPayoutBatchResult(tracked.deps, {
        payoutId,
        outcome: "paid",
        operatorId: OPERATOR,
      }),
    ).resolves.toEqual({ recorded: 0, skipped: 3 });

    expect(await storedState(repo)).toEqual(before);
    // 进锁读了批次，但一行都没写
    expect(tracked.lockKeys).toEqual(["payout"]);
    expect(tracked.batchReadsInLock).toEqual([true]);
    expect(tracked.writesInLock).toEqual([]);
  });

  it("批次不存在：抛 PayoutLineNotFoundError，账本、登记表、批次行都不变，不写库", async () => {
    const { clock, repo } = await threeLineBatch();
    const before = await storedState(repo);
    const tracked = trackedDeps(clock, repo);

    const promise = recordPayoutBatchResult(tracked.deps, {
      payoutId: crypto.randomUUID(),
      outcome: "paid",
      operatorId: OPERATOR,
    });
    await expect(promise).rejects.toBeInstanceOf(PayoutLineNotFoundError);
    expect(
      isPayoutLineNotFoundError(
        await promise.then(
          () => undefined,
          (reason: unknown) => reason,
        ),
      ),
    ).toBe(true);

    expect(await storedState(repo)).toEqual(before);
    expect(tracked.writesInLock).toEqual([]);
  });

  it("整批在一把 exclusive(\"payout\") 锁里完成：批次只读一次（getPayoutBatchMasked，不碰带完整账号的 getPayoutBatch），不逐行全表读 listPayoutLines，读和写都在锁里", async () => {
    const { clock, repo, payoutId } = await threeLineBatch();
    // spy 要装在 trackedDeps 之前：trackedDeps 用 bind 固定方法引用，
    // 之后装 spy 就绕过去了。
    const getBatchMasked = vi.spyOn(repo, "getPayoutBatchMasked");
    const getBatchExport = vi.spyOn(repo, "getPayoutBatch");
    const tracked = trackedDeps(clock, repo);

    await recordPayoutBatchResult(tracked.deps, {
      payoutId,
      outcome: "paid",
      operatorId: OPERATOR,
    });

    // 只拿一次锁（不嵌套）；listPayoutLines 一次都没调，getPayoutBatchMasked 只调一次
    expect(tracked.lockKeys).toEqual(["payout"]);
    expect(tracked.readsInLock).toEqual([]);
    expect(tracked.batchReadsInLock).toEqual([true]);
    expect(getBatchMasked).toHaveBeenCalledTimes(1);
    // 登记只要行 id 和状态，不读完整账号（#1723，ADR 0015）。
    expect(getBatchExport).toHaveBeenCalledTimes(0);
    expect(tracked.writesInLock).toEqual([true, true, true]);
  });

  it("读批次之后、写之前这一行被别处登记了（Repo 条件更新抛 PayoutLineAlreadySettledError）：算进 skipped、不报错，后面的行照常登记", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const [first, second, third] = lines;
    const record = repo.recordPayoutLineResult.bind(repo);
    const racing: PayoutResultDeps["repo"] = {
      exclusive: (key, fn) => repo.exclusive(key, fn),
      listPayoutLines: () => repo.listPayoutLines(),
      getPayoutBatchMasked: (id) => repo.getPayoutBatchMasked(id),
      recordPayoutLineResult: (result, entries) => {
        if (result.payoutLineId === second.id) {
          return Promise.reject(new PayoutLineAlreadySettledError());
        }
        return record(result, entries);
      },
    };

    await expect(
      recordPayoutBatchResult(
        { repo: racing, now: () => clock.now() },
        { payoutId, outcome: "paid", operatorId: OPERATOR },
      ),
    ).resolves.toEqual({ recorded: 2, skipped: 1 });

    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "paid",
      "pending",
      "paid",
    ]);
    expect(
      (await repo.listPayoutLineResults()).map((r) => r.payoutLineId),
    ).toEqual([first.id, third.id]);
  });

  it("中途一行写库失败：错误原样抛出，那一行什么都不留，前面已登记的行留下（每行是自己的事务）", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const ledgerBefore = await repo.listLedgerEntries();
    // 第 2 行的那条账目写失败（先放行第 1 行的一条）
    repo.failNextLedgerAppend(1);

    await expect(
      recordPayoutBatchResult(deps(clock, repo), {
        payoutId,
        outcome: "paid",
        operatorId: OPERATOR,
      }),
    ).rejects.toThrow(/ledger append failed/);

    // 第 1 行已登记；第 2 行整行回滚（状态、账目、登记记录都不留），第 3 行没轮到
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "paid",
      "pending",
      "pending",
    ]);
    const results = await repo.listPayoutLineResults();
    expect(results.map((r) => r.payoutLineId)).toEqual([lines[0].id]);
    const ledgerAfter = await repo.listLedgerEntries();
    expect(ledgerAfter).toHaveLength(ledgerBefore.length + 1);
    expect(ledgerAfter.at(-1)).toMatchObject({
      from: "PAYOUT_PENDING:worker-1",
      to: "PAIDOUT:worker-1",
    });
  });
});

describe("登记结果的 payoutTransferred / payoutFailed 通知（#2829 2/2、#2831 2/2，验收 1）", () => {
  /** 通知条目精简成断言用的两样：收件人与事件。 */
  function noticesOf(notifier: FakeNotifier) {
    return notifier.items.map((item) => ({
      userId: item.userId,
      event: item.event,
    }));
  }

  it("逐行登记「已转账」给该行 Worker 发恰好一条通知：userId 与事件完整相等（只有 payoutLineId）", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 12_345 });
    const notifier = new FakeNotifier();

    const result = await recordPayoutResult(deps(clock, repo, { notifier }), {
      lineId: line.id,
      outcome: "paid",
      bankReference: "TRF-2026-000123",
      operatorId: OPERATOR,
    });

    expect(noticesOf(notifier)).toEqual([
      {
        userId: WORKER,
        event: { kind: "payoutTransferred", payoutLineId: result.payoutLineId },
      },
    ]);
    // 重复登记（already settled）不再发：仍是最初的一条
    await expect(
      recordPayoutResult(deps(clock, repo, { notifier }), {
        lineId: line.id,
        outcome: "paid",
        operatorId: OPERATOR,
      }),
    ).rejects.toThrow(PayoutLineAlreadySettledError);
    expect(notifier.items).toHaveLength(1);
  });

  it("逐行登记「转账失败」给该行 Worker 发恰好一条 payoutFailed：事件完整相等（payoutLineId 与行金额），且不发 payoutTransferred；重复登记抛 PayoutLineAlreadySettledError 且不多发", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 12_345 });
    const notifier = new FakeNotifier();

    await recordPayoutResult(deps(clock, repo, { notifier }), {
      lineId: line.id,
      outcome: "failed",
      reason: REASON,
      operatorId: OPERATOR,
    });

    expect(noticesOf(notifier)).toEqual([
      {
        userId: WORKER,
        event: {
          kind: "payoutFailed",
          payoutLineId: line.id,
          amount: 12_345,
        },
      },
    ]);
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "failed",
    ]);
    // 重复登记（already settled）不再发：仍是最初的一条
    await expect(
      recordPayoutResult(deps(clock, repo, { notifier }), {
        lineId: line.id,
        outcome: "failed",
        reason: REASON,
        operatorId: OPERATOR,
      }),
    ).rejects.toThrow(PayoutLineAlreadySettledError);
    expect(notifier.items).toHaveLength(1);
  });

  it("失败原因是纯零宽字符（G4 POUT-012）：invalid_reason 拒绝，不发 payoutFailed、行仍是待转账", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 12_345 });
    const notifier = new FakeNotifier();

    await expect(
      recordPayoutResult(deps(clock, repo, { notifier }), {
        lineId: line.id,
        outcome: "failed",
        reason: "\u200B\u200B",
        operatorId: OPERATOR,
      }),
    ).rejects.toMatchObject({ code: "invalid_reason" });

    expect(notifier.items).toHaveLength(0);
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "pending",
    ]);
  });

  it("正常原因（中文 + ZWJ 组合 emoji）照旧通过：入库值是 trim 后的原文", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 12_345 });

    const result = await recordPayoutResult(deps(clock, repo), {
      lineId: line.id,
      outcome: "failed",
      reason: "  账号已注销 👨‍👩‍👧  ",
      operatorId: OPERATOR,
    });

    expect(result.reason).toBe("账号已注销 👨‍👩‍👧");
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "failed",
    ]);
  });

  it("整批登记「转账失败」本次实际登记的每一行各发一条 payoutFailed：事件带各自的行金额", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const notifier = new FakeNotifier();

    await expect(
      recordPayoutBatchResult(deps(clock, repo, { notifier }), {
        payoutId,
        outcome: "failed",
        reason: REASON,
        operatorId: OPERATOR,
      }),
    ).resolves.toEqual({ recorded: 3, skipped: 0 });

    expect(noticesOf(notifier)).toEqual([
      {
        userId: "worker-1",
        event: { kind: "payoutFailed", payoutLineId: lines[0].id, amount: 10_000 },
      },
      {
        userId: "worker-2",
        event: { kind: "payoutFailed", payoutLineId: lines[1].id, amount: 10_000 },
      },
      {
        userId: "worker-3",
        event: { kind: "payoutFailed", payoutLineId: lines[2].id, amount: 5_000 },
      },
    ]);
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
  });

  it("整批登记只给本次登记为已转账的行发通知：已登记过的行（paid / failed）被跳过、不发", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const [, second, third] = lines;
    const notifier = new FakeNotifier();
    // 先逐行登记第 2 行「已转账」（发 payoutTransferred）、第 3 行「失败」
    // （发 payoutFailed）
    await recordPayoutResult(deps(clock, repo, { notifier }), {
      payoutId,
      lineId: second.id,
      outcome: "paid",
      operatorId: OPERATOR,
    });
    await recordPayoutResult(deps(clock, repo, { notifier }), {
      payoutId,
      lineId: third.id,
      outcome: "failed",
      reason: REASON,
      operatorId: OPERATOR,
    });
    expect(notifier.items).toHaveLength(2);

    await expect(
      recordPayoutBatchResult(deps(clock, repo, { notifier }), {
        payoutId,
        outcome: "paid",
        operatorId: OPERATOR,
      }),
    ).resolves.toEqual({ recorded: 1, skipped: 2 });

    // 只有本次登记的第 1 行多一条 payoutTransferred；第 2、3 行停在逐行
    // 登记的那两条，全批登记不再补发
    expect(noticesOf(notifier)).toEqual([
      {
        userId: "worker-2",
        event: { kind: "payoutTransferred", payoutLineId: second.id },
      },
      {
        userId: "worker-3",
        event: { kind: "payoutFailed", payoutLineId: third.id, amount: 5_000 },
      },
      {
        userId: "worker-1",
        event: { kind: "payoutTransferred", payoutLineId: lines[0].id },
      },
    ]);
  });

  it("整批登记「转账失败」只给本次登记的行发 payoutFailed：已登记过的行（paid / failed）被跳过、不发", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const [, second, third] = lines;
    const notifier = new FakeNotifier();
    // 先逐行登记第 2 行「已转账」（发 payoutTransferred）、第 3 行「失败」
    // （发 payoutFailed）
    await recordPayoutResult(deps(clock, repo, { notifier }), {
      payoutId,
      lineId: second.id,
      outcome: "paid",
      operatorId: OPERATOR,
    });
    await recordPayoutResult(deps(clock, repo, { notifier }), {
      payoutId,
      lineId: third.id,
      outcome: "failed",
      reason: REASON,
      operatorId: OPERATOR,
    });
    expect(notifier.items).toHaveLength(2);

    await expect(
      recordPayoutBatchResult(deps(clock, repo, { notifier }), {
        payoutId,
        outcome: "failed",
        reason: REASON,
        operatorId: OPERATOR,
      }),
    ).resolves.toEqual({ recorded: 1, skipped: 2 });

    // 只有本次登记的第 1 行多一条 payoutFailed；第 2、3 行停在逐行登记的
    // 那两条，全批登记不再补发
    expect(noticesOf(notifier)).toEqual([
      {
        userId: "worker-2",
        event: { kind: "payoutTransferred", payoutLineId: second.id },
      },
      {
        userId: "worker-3",
        event: { kind: "payoutFailed", payoutLineId: third.id, amount: 5_000 },
      },
      {
        userId: "worker-1",
        event: { kind: "payoutFailed", payoutLineId: lines[0].id, amount: 10_000 },
      },
    ]);
  });

  it("整批登记时读批次之后写之前被别处登记的行：算 skipped、不发通知", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const [, second] = lines;
    const notifier = new FakeNotifier();
    const record = repo.recordPayoutLineResult.bind(repo);
    const racing: PayoutResultDeps["repo"] = {
      exclusive: (key, fn) => repo.exclusive(key, fn),
      listPayoutLines: () => repo.listPayoutLines(),
      getPayoutBatchMasked: (id) => repo.getPayoutBatchMasked(id),
      recordPayoutLineResult: (result, entries) => {
        if (result.payoutLineId === second.id) {
          return Promise.reject(new PayoutLineAlreadySettledError());
        }
        return record(result, entries);
      },
    };

    await expect(
      recordPayoutBatchResult(
        { repo: racing, now: () => clock.now(), notifier },
        { payoutId, outcome: "paid", operatorId: OPERATOR },
      ),
    ).resolves.toEqual({ recorded: 2, skipped: 1 });

    // 第 1、3 行各一条；被别处抢登的第 2 行没有
    expect(noticesOf(notifier)).toEqual([
      {
        userId: "worker-1",
        event: { kind: "payoutTransferred", payoutLineId: lines[0].id },
      },
      {
        userId: "worker-3",
        event: { kind: "payoutTransferred", payoutLineId: lines[2].id },
      },
    ]);
  });

  it("整批登记「转账失败」时读批次之后写之前被别处登记的行：算 skipped、不发通知", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const [, second] = lines;
    const notifier = new FakeNotifier();
    const record = repo.recordPayoutLineResult.bind(repo);
    const racing: PayoutResultDeps["repo"] = {
      exclusive: (key, fn) => repo.exclusive(key, fn),
      listPayoutLines: () => repo.listPayoutLines(),
      getPayoutBatchMasked: (id) => repo.getPayoutBatchMasked(id),
      recordPayoutLineResult: (result, entries) => {
        if (result.payoutLineId === second.id) {
          return Promise.reject(new PayoutLineAlreadySettledError());
        }
        return record(result, entries);
      },
    };

    await expect(
      recordPayoutBatchResult(
        { repo: racing, now: () => clock.now(), notifier },
        { payoutId, outcome: "failed", reason: REASON, operatorId: OPERATOR },
      ),
    ).resolves.toEqual({ recorded: 2, skipped: 1 });

    // 第 1、3 行各一条 payoutFailed；被别处抢登的第 2 行没有
    expect(noticesOf(notifier)).toEqual([
      {
        userId: "worker-1",
        event: { kind: "payoutFailed", payoutLineId: lines[0].id, amount: 10_000 },
      },
      {
        userId: "worker-3",
        event: { kind: "payoutFailed", payoutLineId: lines[2].id, amount: 5_000 },
      },
    ]);
  });

  it("整批登记中途一行写库失败：错误照抛，已落库的前面的行也发通知（重试时它们算跳过，不发就永远收不到）", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const notifier = new FakeNotifier();
    // 第 2 行的那条账目写失败（第 1 行已落库）
    repo.failNextLedgerAppend(1);

    await expect(
      recordPayoutBatchResult(deps(clock, repo, { notifier }), {
        payoutId,
        outcome: "paid",
        operatorId: OPERATOR,
      }),
    ).rejects.toThrow(/ledger append failed/);

    expect(noticesOf(notifier)).toEqual([
      {
        userId: "worker-1",
        event: { kind: "payoutTransferred", payoutLineId: lines[0].id },
      },
    ]);
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "paid",
      "pending",
      "pending",
    ]);
  });

  it("整批登记「转账失败」中途一行写库失败：错误照抛，已落库的前面的行也发 payoutFailed（重试时它们算跳过，不发就永远收不到）", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const notifier = new FakeNotifier();
    // 第 2 行的那条账目写失败（第 1 行已落库）
    repo.failNextLedgerAppend(1);

    await expect(
      recordPayoutBatchResult(deps(clock, repo, { notifier }), {
        payoutId,
        outcome: "failed",
        reason: REASON,
        operatorId: OPERATOR,
      }),
    ).rejects.toThrow(/ledger append failed/);

    expect(noticesOf(notifier)).toEqual([
      {
        userId: "worker-1",
        event: { kind: "payoutFailed", payoutLineId: lines[0].id, amount: 10_000 },
      },
    ]);
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "failed",
      "pending",
      "pending",
    ]);
  });

  it("逐行登记 publish 失败：登记照常返回、行状态与账本照常落库，只记一条固定文案日志（kind 与行 id，错误文本不进日志）", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 12_345 });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const notifier = new FakeNotifier();
    vi.spyOn(notifier, "publish").mockRejectedValue(
      new Error("notification channel down"),
    );

    const result = await recordPayoutResult(deps(clock, repo, { notifier }), {
      lineId: line.id,
      outcome: "paid",
      bankReference: "TRF-2026-000123",
      operatorId: OPERATOR,
    });

    expect(result.outcome).toBe("paid");
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "paid",
    ]);
    expect(
      (await repo.listLedgerEntries()).at(-1),
    ).toMatchObject({
      from: `PAYOUT_PENDING:${WORKER}`,
      to: `PAIDOUT:${WORKER}`,
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      `notification payoutTransferred ${line.id}: Error`,
    );
    // workerId、金额、流水号与错误文本一概不进日志
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("worker-");
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("TRF-2026");
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(
      "notification channel down",
    );
  });

  it("整批登记 publish 失败：每行单独 try/catch，三行各记一条日志、登记结果不受影响（logger 注入，identity-review 同款）", async () => {
    const { clock, repo, payoutId, lines } = await threeLineBatch();
    const logger = vi.fn();
    const notifier = new FakeNotifier();
    vi.spyOn(notifier, "publish").mockRejectedValue(
      new Error("notification channel down"),
    );

    await expect(
      recordPayoutBatchResult(
        deps(clock, repo, { notifier, logger: { error: logger } }),
        {
          payoutId,
          outcome: "paid",
          operatorId: OPERATOR,
        },
      ),
    ).resolves.toEqual({ recorded: 3, skipped: 0 });

    expect(logger).toHaveBeenCalledTimes(3);
    expect(logger).toHaveBeenCalledWith(
      `notification payoutTransferred ${lines[0].id}: Error`,
    );
    expect(logger).toHaveBeenCalledWith(
      `notification payoutTransferred ${lines[1].id}: Error`,
    );
    expect(logger).toHaveBeenCalledWith(
      `notification payoutTransferred ${lines[2].id}: Error`,
    );
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "paid",
      "paid",
      "paid",
    ]);
    expect(JSON.stringify(logger.mock.calls)).not.toContain("worker-");
    expect(JSON.stringify(logger.mock.calls)).not.toContain(
      "notification channel down",
    );
  });

  it("逐行登记「转账失败」publish 失败：登记照常返回、行状态与账本照常落库，只记一条固定文案日志（workerId 与错误类型，行 id、金额、原因、错误文本不进日志）", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 12_345 });
    const logger = vi.fn();
    const notifier = new FakeNotifier();
    vi.spyOn(notifier, "publish").mockRejectedValue(
      new Error("notification channel down"),
    );

    const result = await recordPayoutResult(
      deps(clock, repo, { notifier, logger: { error: logger } }),
      {
        lineId: line.id,
        outcome: "failed",
        reason: REASON,
        operatorId: OPERATOR,
      },
    );

    expect(result.outcome).toBe("failed");
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "failed",
    ]);
    expect(
      (await repo.listLedgerEntries()).at(-1),
    ).toMatchObject({
      from: `PAYOUT_PENDING:${WORKER}`,
      to: `PAYABLE:${WORKER}`,
    });
    expect(logger).toHaveBeenCalledTimes(1);
    expect(logger).toHaveBeenCalledWith(
      `notification payoutFailed ${WORKER}: Error`,
    );
    // 行 id、金额、原因与错误文本一概不进日志（failed 记 workerId，与
    // payoutTransferred 记行 id 的写法不同，票面要求）
    expect(JSON.stringify(logger.mock.calls)).not.toContain(line.id);
    expect(JSON.stringify(logger.mock.calls)).not.toContain("12345");
    expect(JSON.stringify(logger.mock.calls)).not.toContain(REASON);
    expect(JSON.stringify(logger.mock.calls)).not.toContain(
      "notification channel down",
    );
  });

  it("整批登记「转账失败」publish 失败：每行单独 try/catch，三行各记一条 workerId 日志、登记结果不受影响（logger 注入，identity-review 同款）", async () => {
    const { clock, repo, payoutId } = await threeLineBatch();
    const logger = vi.fn();
    const notifier = new FakeNotifier();
    vi.spyOn(notifier, "publish").mockRejectedValue(
      new Error("notification channel down"),
    );

    await expect(
      recordPayoutBatchResult(
        deps(clock, repo, { notifier, logger: { error: logger } }),
        {
          payoutId,
          outcome: "failed",
          reason: REASON,
          operatorId: OPERATOR,
        },
      ),
    ).resolves.toEqual({ recorded: 3, skipped: 0 });

    expect(logger).toHaveBeenCalledTimes(3);
    expect(logger).toHaveBeenCalledWith(
      `notification payoutFailed ${BATCH_WORKERS[0].workerId}: Error`,
    );
    expect(logger).toHaveBeenCalledWith(
      `notification payoutFailed ${BATCH_WORKERS[1].workerId}: Error`,
    );
    expect(logger).toHaveBeenCalledWith(
      `notification payoutFailed ${BATCH_WORKERS[2].workerId}: Error`,
    );
    expect((await repo.listPayoutLines()).map((l) => l.status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    // 金额、原因与错误文本不进日志（完整文案相等已保证行 id 之外的东西进不来）
    expect(JSON.stringify(logger.mock.calls)).not.toContain("10000");
    expect(JSON.stringify(logger.mock.calls)).not.toContain("5000");
    expect(JSON.stringify(logger.mock.calls)).not.toContain(REASON);
    expect(JSON.stringify(logger.mock.calls)).not.toContain(
      "notification channel down",
    );
  });

  it("没注入 notifier（现有直接调用的测试）不发也不报错", async () => {
    const { clock, repo, line } = await pendingBatch({ payable: 12_345 });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await recordPayoutResult(deps(clock, repo), {
      lineId: line.id,
      outcome: "paid",
      operatorId: OPERATOR,
    });

    expect(result.outcome).toBe("paid");
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("recordPayoutBatchResult 校验失败：抛 PayoutResultInputError，不进锁、不读、一行都不写", () => {
  it.each(INVALID_BATCH_INPUTS)("$name：code = $code", async ({ input, code }) => {
    const { clock, repo, payoutId } = await threeLineBatch();
    const before = await storedState(repo);
    const tracked = trackedDeps(clock, repo);

    await expectInputError(
      recordPayoutBatchResult(tracked.deps, input(payoutId)),
      code,
    );

    expect(tracked.lockKeys).toEqual([]);
    expect(tracked.readsInLock).toEqual([]);
    expect(tracked.batchReadsInLock).toEqual([]);
    expect(tracked.writesInLock).toEqual([]);
    expect(await storedState(repo)).toEqual(before);
  });

  it.each(allMaliciousStrings)("payoutId $label：code = invalid_payout", async ({ value }) => {
    const { clock, repo } = await threeLineBatch();
    const before = await storedState(repo);
    const tracked = trackedDeps(clock, repo);

    await expectInputError(
      recordPayoutBatchResult(tracked.deps, {
        payoutId: value,
        outcome: "paid",
        operatorId: OPERATOR,
      }),
      "invalid_payout",
    );

    expect(tracked.lockKeys).toEqual([]);
    expect(tracked.readsInLock).toEqual([]);
    expect(tracked.batchReadsInLock).toEqual([]);
    expect(tracked.writesInLock).toEqual([]);
    expect(await storedState(repo)).toEqual(before);
  });

  it.each(nonStrings)("payoutId $label：code = invalid_payout", async ({ value }) => {
    const { clock, repo } = await threeLineBatch();
    const before = await storedState(repo);
    const tracked = trackedDeps(clock, repo);

    await expectInputError(
      recordPayoutBatchResult(tracked.deps, {
        payoutId: value,
        outcome: "paid",
        operatorId: OPERATOR,
      }),
      "invalid_payout",
    );

    expect(tracked.lockKeys).toEqual([]);
    expect(tracked.batchReadsInLock).toEqual([]);
    expect(tracked.writesInLock).toEqual([]);
    expect(await storedState(repo)).toEqual(before);
  });

  it("payoutId 形状不合格时报 invalid_payout、不是 PayoutLineNotFoundError：原文不进错误信息", async () => {
    const { clock, repo } = await threeLineBatch();
    const marker = "marker-9f3a";
    let caught: unknown;
    try {
      await recordPayoutBatchResult(deps(clock, repo), {
        payoutId: `batch\u0000${marker}`,
        outcome: "paid",
        operatorId: OPERATOR,
      });
    } catch (error) {
      caught = error;
    }

    expect(isPayoutResultInputError(caught)).toBe(true);
    expect(isPayoutLineNotFoundError(caught)).toBe(false);
    expect(String(caught)).not.toContain(marker);
  });

  it("operatorId 为空串：拒绝（同 runPayout、recordPayoutResult），不进锁、什么都不写", async () => {
    const { clock, repo, payoutId } = await threeLineBatch();
    const before = await storedState(repo);
    const tracked = trackedDeps(clock, repo);

    await expect(
      recordPayoutBatchResult(tracked.deps, {
        payoutId,
        outcome: "paid",
        operatorId: "",
      }),
    ).rejects.toThrow(/operator id must not be empty/);

    expect(tracked.lockKeys).toEqual([]);
    expect(tracked.batchReadsInLock).toEqual([]);
    expect(tracked.writesInLock).toEqual([]);
    expect(await storedState(repo)).toEqual(before);
  });
});

describe("listPayoutLineResults：本批各行的登记记录（#1440）", () => {
  it("只返回本批行的登记记录：别的批次的记录不混进来；还没有登记记录、批次不存在时是空数组", async () => {
    const { clock, repo, payouts, payoutId, lines } = await threeLineBatch();
    expect(await payouts.listPayoutLineResults(payoutId)).toEqual([]);
    expect(await payouts.listPayoutLineResults(crypto.randomUUID())).toEqual(
      [],
    );

    // 本批登记两行（一行已转账、一行失败）；再建第二个批次并登记其中一行
    const paid = await recordPayoutResult(deps(clock, repo), {
      payoutId,
      lineId: lines[0].id,
      outcome: "paid",
      bankReference: "TRF-1",
      operatorId: OPERATOR,
    });
    const failed = await recordPayoutResult(deps(clock, repo), {
      payoutId,
      lineId: lines[2].id,
      outcome: "failed",
      reason: REASON,
      operatorId: OPERATOR,
    });
    await repo.appendLedgerEntry({
      at: NOW,
      from: "SECURED:job-9",
      to: "PAYABLE:worker-2",
      amount: 500,
      memo: "Acceptance",
    });
    // 失败退回的应付也会入批：第二个批次不止一行，取 worker-2 的那行登记
    const other = await payouts.runPayout("op-1");
    const otherBatch = (await repo.getPayoutBatch(other.id))!;
    expect(otherBatch.payout.id).not.toBe(payoutId);
    const otherLine = otherBatch.lines.find(
      (line) => line.workerId === "worker-2",
    )!;
    const otherPaid = await recordPayoutResult(deps(clock, repo), {
      lineId: otherLine.id,
      outcome: "paid",
      operatorId: OPERATOR,
    });
    expect(await repo.listPayoutLineResults()).toHaveLength(3);

    expect(await payouts.listPayoutLineResults(payoutId)).toEqual([
      storedOf(paid),
      storedOf(failed),
    ]);
    expect(await payouts.listPayoutLineResults(other.id)).toEqual([
      storedOf(otherPaid),
    ]);
  });

  it.each(allMaliciousStrings)("payoutId $label：不查库，返回空数组", async ({ value }) => {
    const { repo, payouts } = await threeLineBatch();
    const getBatch = vi.spyOn(repo, "getPayoutBatchMasked");

    expect(await payouts.listPayoutLineResults(value)).toEqual([]);
    expect(getBatch).not.toHaveBeenCalled();
  });

  it("查库固定两次（批次一次、全部登记一次），不逐行查、不读全部批次行", async () => {
    const { clock, repo, payouts, payoutId } = await threeLineBatch();
    await recordPayoutBatchResult(deps(clock, repo), {
      payoutId,
      outcome: "paid",
      operatorId: OPERATOR,
    });
    const getBatch = vi.spyOn(repo, "getPayoutBatchMasked");
    const exportBatch = vi.spyOn(repo, "getPayoutBatch");
    const listResults = vi.spyOn(repo, "listPayoutLineResults");
    const listLines = vi.spyOn(repo, "listPayoutLines");

    expect(await payouts.listPayoutLineResults(payoutId)).toHaveLength(3);

    expect(getBatch).toHaveBeenCalledTimes(1);
    // 不碰带完整账号的读法（#1760，ADR 0015）。
    expect(exportBatch).not.toHaveBeenCalled();
    expect(listResults).toHaveBeenCalledTimes(1);
    expect(listLines).not.toHaveBeenCalled();
  });
});

describe("登记错误类型的兜底判断", () => {
  it("instanceof 与按 name 判断一致", () => {
    expect(isPayoutLineAlreadySettledError(new PayoutLineAlreadySettledError())).toBe(true);
    expect(isPayoutLineAlreadySettledError(new Error("x"))).toBe(false);
    expect(isPayoutLineNotFoundError(new PayoutLineNotFoundError("line-1"))).toBe(true);
    expect(isPayoutLineNotFoundError(new Error("x"))).toBe(false);
    expect(isPayoutResultInputError(new Error("x"))).toBe(false);
  });
});
