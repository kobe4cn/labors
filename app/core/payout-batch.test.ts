// 建批的纯函数（#1308，ADR 0015）：打款计划按银行账户拆开；按可入批的
// 计划行生成「待转账」批次行与账本条目。数据手写（写法照
// app/core/payout-summary.test.ts），不走 Repository：读账本、查银行账户、
// 建批在 executePayout 里做（app/core/marketplace.test.ts）。
import { describe, expect, it } from "vitest";

import { balances, type LedgerEntry } from "./ledger";
import type {
  PayoutBatchLine,
  WorkerBankAccount,
  WorkerBankAccountForPayout,
} from "./ports";
import { planPayout } from "./payout-summary";
import {
  coveredPayableEntryIds,
  draftPayoutBatch,
  payableIncomeEntryCounts,
  splitPayoutPlan,
  uncoveredPayableEntryIds,
} from "./payout-batch";

const NOW = new Date("2026-12-14T08:00:00Z");

function entry(
  from: string,
  to: string,
  amount: number,
  id: string,
  memo = "test",
): LedgerEntry {
  return { id, at: NOW, from, to, amount, memo };
}

/** 完整账号的账户（listWorkerBankAccountsForPayout 的返回形状，#1462）。 */
function account(
  userId: string,
  suffix: string,
): WorkerBankAccountForPayout {
  return {
    userId,
    accountName: `Name ${suffix}`,
    accountNumber: `12-3456-0000${suffix}-000`,
    updatedAt: NOW,
  };
}

function batchLine(
  workerId: string,
  status: PayoutBatchLine["status"],
  payableEntryIds: string[],
): PayoutBatchLine {
  return {
    id: `line-${workerId}-${status}`,
    payoutId: "po-old",
    lineNo: 1,
    workerId,
    amount: 100,
    recovered: 0,
    status,
    accountName: "Old Name",
    accountNumberMasked: "00-••••-•••••00-00",
    payableEntryIds,
  };
}

/** w1、w2 各有一笔 10_000 应付的账本。 */
const LEDGER = [
  entry("SECURED:job-1", "PAYABLE:w1", 10_000, "e-w1-job"),
  entry("SECURED:job-2", "PAYABLE:w2", 10_000, "e-w2-job"),
];

describe("splitPayoutPlan：有银行账户的 Worker 进批次，没有的跳过", () => {
  it("有账户的 Worker 留在 lines（金额照计划），没有账户的进 missingBankAccount", () => {
    const plan = planPayout(LEDGER);

    const split = splitPayoutPlan(plan, [account("w2", "02")]);

    expect(split.lines.map((line) => line.workerId)).toEqual(["w2"]);
    expect(split.lines[0]).toMatchObject({
      payable: 10_000,
      recovered: 0,
      amount: 10_000,
    });
    expect(split.missingBankAccount).toEqual(["w1"]);
  });

  it("顺序同计划（按 workerId 排序），不随银行账户的查询顺序变化", () => {
    const plan = planPayout(LEDGER);

    const split = splitPayoutPlan(plan, [
      account("w2", "02"),
      account("w1", "01"),
    ]);

    expect(split.lines.map((line) => line.workerId)).toEqual(["w1", "w2"]);
    expect(split.missingBankAccount).toEqual([]);
  });

  it("所有应付 Worker 都没有银行账户：lines 为空，missingBankAccount 列出全部", () => {
    const plan = planPayout(LEDGER);

    expect(splitPayoutPlan(plan, [])).toEqual({
      lines: [],
      missingBankAccount: ["w1", "w2"],
    });
  });

  it("空计划：两边都是空数组", () => {
    expect(splitPayoutPlan(planPayout([]), [account("w1", "01")])).toEqual({
      lines: [],
      missingBankAccount: [],
    });
  });
});

describe("coveredPayableEntryIds：pending / paid 行的条目算已覆盖，failed 行的不算", () => {
  it("pending 与 paid 行的条目进集合；failed 行的条目可以再次入批", () => {
    const covered = coveredPayableEntryIds([
      batchLine("w1", "pending", ["e-pending"]),
      batchLine("w2", "paid", ["e-paid", "e-shared"]),
      batchLine("w3", "failed", ["e-failed"]),
    ]);

    expect([...covered].sort()).toEqual(["e-paid", "e-pending", "e-shared"]);
  });

  it("没有批次行时是空集合", () => {
    expect(coveredPayableEntryIds([]).size).toBe(0);
  });
});

describe("uncoveredPayableEntryIds：每位 Worker 本批将覆盖的 PAYABLE 入账条目（#3329）", () => {
  it("failed 行的条目重新计入，pending / paid 行的条目不计，顺序随账本", () => {
    const ledger = [
      entry("SECURED:job-1", "PAYABLE:w1", 10_000, "e-w1-job"),
      entry("BONUS", "PAYABLE:w1", 2_550, "e-w1-bonus"),
      entry("SECURED:job-2", "PAYABLE:w2", 10_000, "e-w2-job"),
      entry("SECURED:job-3", "PAYABLE:w2", 3_000, "e-w2-job2"),
    ];

    const ids = uncoveredPayableEntryIds(["w1", "w2"], ledger, [
      batchLine("w2", "paid", ["e-w2-job"]),
      // failed 行的钱已退回 PAYABLE（#1311），它的条目要能再次入批
      batchLine("w1", "failed", ["e-w1-job"]),
    ]);

    expect(ids.get("w1")).toEqual(["e-w1-job", "e-w1-bonus"]);
    expect(ids.get("w2")).toEqual(["e-w2-job2"]);
  });

  it("名单外的 Worker 的条目不收；名单内没有应付条目的 Worker 是空数组", () => {
    // w3 在名单里但账本上没有它的 PAYABLE 入账 → 空数组；w2 有入账但不在
    // 名单里 → 不收，Map 里没有它的键。
    const ids = uncoveredPayableEntryIds(["w1", "w3"], LEDGER, []);

    expect(ids.get("w1")).toEqual(["e-w1-job"]);
    expect(ids.get("w3")).toEqual([]);
    expect(ids.has("w2")).toBe(false);
  });
});

describe("payableIncomeEntryCounts：确认弹窗笔数只计收入分录，冲回不计（POUT-006）", () => {
  it("一笔 120 收入 + 上一批转账失败冲回（from PAYOUT_PENDING:<w>），笔数为 1", () => {
    // 冲回是这个 Worker 已有的钱退回 PAYABLE（#1311），不是新收入：
    // 不计的话，一笔 120、失败一次后笔数会虚成 2。
    // 账本自洽：收入 120 → 首批出账到 PAYOUT_PENDING → 转账失败冲回。
    const ledger = [
      entry("SECURED:job-1", "PAYABLE:w1", 120, "e-w1-job"),
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 120, "e-w1-out", "Payout"),
      entry("PAYOUT_PENDING:w1", "PAYABLE:w1", 120, "e-w1-reverse", "Payout failed"),
    ];
    const lines = [batchLine("w1", "failed", ["e-w1-job"])];

    const counts = payableIncomeEntryCounts(["w1"], ledger, lines);

    expect(counts.get("w1")).toBe(1);
    // 金额合计不变：净额仍是 120（只改笔数，不改金额）。
    const plan = planPayout(ledger);
    expect(plan.lines).toEqual([
      { workerId: "w1", payable: 120, recovered: 0, amount: 120 },
    ]);
    expect(plan.payoutTotal).toBe(120);
    expect(
      splitPayoutPlan(plan, [account("w1", "01")]).lines.map((l) => l.amount),
    ).toEqual([120]);
  });

  it("Recovery 冲回（from RECOVERY:<w>）同样不计", () => {
    // 账本自洽：欠 40 的 Recovery、收入 120 → 首批扣回 40、出账 80 →
    // 转账失败：出账冲回 80、扣回冲回 40，回到建批前的状态。
    const ledger = [
      entry("RECOVERY:w1", "GUARANTEE", 40, "e-w1-recovery"),
      entry("SECURED:job-1", "PAYABLE:w1", 120, "e-w1-job"),
      entry("PAYABLE:w1", "RECOVERY:w1", 40, "e-w1-recovered", "Recovery"),
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 80, "e-w1-out", "Payout"),
      entry("PAYOUT_PENDING:w1", "PAYABLE:w1", 80, "e-w1-reverse", "Payout failed"),
      entry("RECOVERY:w1", "PAYABLE:w1", 40, "e-w1-recovery-reverse", "Recovery reversal"),
    ];
    const lines = [batchLine("w1", "failed", ["e-w1-job"])];

    const counts = payableIncomeEntryCounts(["w1"], ledger, lines);

    expect(counts.get("w1")).toBe(1);
    // 金额合计不变：应付 120、扣回 40、实发 80，与建批前一致。
    const plan = planPayout(ledger);
    expect(plan.lines).toEqual([
      { workerId: "w1", payable: 120, recovered: 40, amount: 80 },
    ]);
    expect(plan.payoutTotal).toBe(80);
    expect(
      splitPayoutPlan(plan, [account("w1", "01")]).lines.map((l) => l.amount),
    ).toEqual([80]);
  });

  it("没有冲回的普通场景笔数不变：Job 收入与 Bonus 各计一笔", () => {
    const ledger = [
      ...LEDGER,
      entry("BONUS", "PAYABLE:w1", 2_550, "e-w1-bonus"),
    ];

    const counts = payableIncomeEntryCounts(["w1", "w2"], ledger, []);

    expect(counts.get("w1")).toBe(2);
    expect(counts.get("w2")).toBe(1);
  });

  it("pending / paid 行覆盖的收入条目不计、failed 行的条目照旧计入（覆盖口径与建批一致）", () => {
    const ledger = [
      entry("SECURED:job-1", "PAYABLE:w1", 120, "e-w1-job"),
      entry("SECURED:job-2", "PAYABLE:w2", 3_000, "e-w2-job"),
    ];

    const counts = payableIncomeEntryCounts(["w1", "w2"], ledger, [
      batchLine("w2", "paid", ["e-w2-job"]),
      batchLine("w1", "failed", ["e-w1-job"]),
    ]);

    expect(counts.get("w1")).toBe(1);
    expect(counts.get("w2")).toBe(0);
  });

  it("名单内没有应付条目的 Worker 计 0；名单外的 Worker 不收", () => {
    const counts = payableIncomeEntryCounts(["w1", "w3"], LEDGER, []);

    expect(counts.get("w1")).toBe(1);
    expect(counts.get("w3")).toBe(0);
    expect(counts.has("w2")).toBe(false);
  });
});

describe("draftPayoutBatch：批次行与账本条目", () => {
  it("每位 Worker 一行：金额是净额，户名与账号取自银行账户作快照，payableEntryIds 是本人全部 PAYABLE 入账条目", () => {
    const accounts = [account("w1", "01"), account("w2", "02")];
    const ledger = [
      ...LEDGER,
      entry("BONUS", "PAYABLE:w1", 2_550, "e-w1-bonus"),
      // 转出的条目不算入账（应付余额随之减少）；别人的入账不串行
      entry("PAYABLE:w1", "RECOVERY:w1", 500, "e-w1-out"),
      entry("SECURED:job-3", "PAYABLE:q1", 7_000, "e-q1-job"),
    ];

    const draft = draftPayoutBatch({
      at: NOW,
      planLines: splitPayoutPlan(planPayout(ledger), accounts).lines,
      accounts,
      ledgerEntries: ledger,
      existingLines: [],
    });

    expect(draft.lines).toEqual([
      {
        workerId: "w1",
        // 10_000 + 2_550 − 500；没有未结 Recovery（RECOVERY 余额为正），不扣回
        amount: 12_050,
        recovered: 0,
        accountName: "Name 01",
        accountNumber: "12-3456-000001-000",
        payableEntryIds: ["e-w1-job", "e-w1-bonus"],
      },
      {
        workerId: "w2",
        amount: 10_000,
        recovered: 0,
        accountName: "Name 02",
        accountNumber: "12-3456-000002-000",
        payableEntryIds: ["e-w2-job"],
      },
    ]);
  });

  it("账本：扣回额 > 0 时先记 PAYABLE → RECOVERY（memo Recovery），再记 PAYABLE → PAYOUT_PENDING（净额）；没有扣回只记一条", () => {
    const accounts = [account("w1", "01"), account("w2", "02")];
    const ledger = [
      ...LEDGER,
      // w1 欠 8_000：扣 min(8_000, floor(10_000 / 2)) = 5_000，实付 5_000
      entry("RECOVERY:w1", "GUARANTEE", 8_000, "e-w1-debt"),
    ];

    const draft = draftPayoutBatch({
      at: NOW,
      planLines: splitPayoutPlan(planPayout(ledger), accounts).lines,
      accounts,
      ledgerEntries: ledger,
      existingLines: [],
    });

    expect(draft.entries).toEqual([
      {
        at: NOW,
        from: "PAYABLE:w1",
        to: "RECOVERY:w1",
        amount: 5_000,
        memo: "Recovery",
      },
      {
        at: NOW,
        from: "PAYABLE:w1",
        to: "PAYOUT_PENDING:w1",
        amount: 5_000,
        memo: "Payout",
      },
      {
        at: NOW,
        from: "PAYABLE:w2",
        to: "PAYOUT_PENDING:w2",
        amount: 10_000,
        memo: "Payout",
      },
    ]);
    // 记完账：PAYABLE 清零、净额进 PAYOUT_PENDING、PAIDOUT 不动；复式账本
    // 所有账户余额之和仍为 0（新条目的 id 由 Repository 分配，这里补上）。
    const saved = draft.entries.map((entry, index) => ({
      ...entry,
      id: `new-${index}`,
    }));
    const after = balances([...ledger, ...saved]);
    expect(after.get("PAYABLE:w1")).toBe(0);
    expect(after.get("PAYOUT_PENDING:w1")).toBe(5_000);
    expect(after.get("PAYOUT_PENDING:w2")).toBe(10_000);
    expect(after.get("RECOVERY:w1")).toBe(-3_000);
    expect(after.get("PAIDOUT:w1")).toBeUndefined();
    expect(after.get("PAIDOUT:w2")).toBeUndefined();
    let sum = 0;
    for (const amount of after.values()) {
      sum += amount;
    }
    expect(sum).toBe(0);
  });

  it("同一 PAYABLE 条目不进两批：已在 pending / paid 行里的条目去掉，failed 行的条目保留", () => {
    const accounts = [account("w1", "01"), account("w2", "02"), account("w3", "03")];
    const ledger = [
      entry("SECURED:job-1", "PAYABLE:w1", 10_000, "e-w1-old"),
      // failed 行退回 PAYABLE（#1311）：原条目还在，连同退回的那条一起再入批
      entry("SECURED:job-2", "PAYABLE:w2", 10_000, "e-w2-old"),
      entry("PAYOUT_PENDING:w2", "PAYABLE:w2", 9_000, "e-w2-returned"),
      entry("SECURED:job-3", "PAYABLE:w3", 10_000, "e-w3-old"),
      entry("SECURED:job-4", "PAYABLE:w3", 3_000, "e-w3-new"),
    ];

    const draft = draftPayoutBatch({
      at: NOW,
      planLines: splitPayoutPlan(planPayout(ledger), accounts).lines,
      accounts,
      ledgerEntries: ledger,
      existingLines: [
        batchLine("w1", "paid", ["e-w1-old"]),
        batchLine("w2", "failed", ["e-w2-old"]),
        batchLine("w3", "pending", ["e-w3-old"]),
      ],
    });

    expect(draft.lines.map((line) => [line.workerId, line.payableEntryIds])).toEqual([
      ["w1", []],
      ["w2", ["e-w2-old", "e-w2-returned"]],
      ["w3", ["e-w3-new"]],
    ]);
  });

  it("没有银行账户的 Worker 不产生批次行，也不记账", () => {
    const draft = draftPayoutBatch({
      at: NOW,
      planLines: splitPayoutPlan(planPayout(LEDGER), [account("w2", "02")]).lines,
      accounts: [account("w2", "02")],
      ledgerEntries: LEDGER,
      existingLines: [],
    });

    expect(draft.lines.map((line) => line.workerId)).toEqual(["w2"]);
    expect(draft.entries).toEqual([
      {
        at: NOW,
        from: "PAYABLE:w2",
        to: "PAYOUT_PENDING:w2",
        amount: 10_000,
        memo: "Payout",
      },
    ]);
  });
});

// #1463：类型隔离。普通读取（get / list / save）的返回值只带掩码，把它
// 传给打款要在编译期就报错——打款的完整账号只能来自解密入口
// listWorkerBankAccountsForPayout（ADR 0015）。
describe("draftPayoutBatch 的 accounts 类型隔离（#1463）", () => {
  it("普通读取的 WorkerBankAccount[]（只带掩码）不能进 draftPayoutBatch", () => {
    const maskedAccounts: WorkerBankAccount[] = [
      {
        userId: "w1",
        accountName: "Name 01",
        accountNumberMasked: "12-••••-•••••01-00",
        updatedAt: NOW,
      },
    ];
    // 普通读取结果缺完整账号（accountNumber）：删掉下一行 @ts-expect-error
    // 后 accounts 那行必须报类型错误，证明类型隔离还在。
    draftPayoutBatch({
      at: NOW,
      planLines: splitPayoutPlan(planPayout(LEDGER), maskedAccounts).lines,
      // @ts-expect-error -- WorkerBankAccount 不是 WorkerBankAccountForPayout
      accounts: maskedAccounts,
      ledgerEntries: LEDGER,
      existingLines: [],
    });
  });
});
