// workerEarnings（#686 拆 1/3）：Worker 收入页的汇总口径——锁定中、待打款、
// 未结 Recovery、已打款累计与本人 Payout 记录（倒序）。数据手写（写法照
// app/core/payout-summary.test.ts），不走 Repository：这里测的是纯函数对
// 账本快照 / Assignment 状态 / Payout 批次的汇总规则，不测存取。
// 覆盖（验收 1 的六种情况）：没有任何数据；只有锁定中；Acceptance 后进入
// 待打款；runPayout 建批之后进入「转账中」、待打款清零，财务登记转账
//（PAYOUT_PENDING → PAIDOUT）后进入已打款累计（#1308）；有 Recovery 扣回
//（余额与下一次扣回额与 planPayout 一致，没有欠款时为 0）；Dispute 未结案
// 仍计入锁定中。另测：withdrawn 不计入、SECURED 为 0 的 disputed 不计入、
// 扣回后 PAYABLE 为负按 0、payouts 倒序、别人的 Assignment / Payout 行不
// 出现、recovered 缺（老数据）或为 0 时不写这个键；已打款累计只看
// PAIDOUT 余额，待转账的钱不算已打款。#1705 起新批次的批次行（经
// listPayoutLinesForWorker 读入）也进打款记录：待转账 / 已转账的行带
// 状态显示，转账失败的行不出现，老批次行按已转账显示，与老批次按时间
// 倒序合并；已打款累计等于老批次行与已转账行实付之和。
import { describe, expect, it } from "vitest";

import type { LedgerEntry } from "../core/ledger";
import { planPayout } from "../core/payout-summary";
import type { Assignment, AssignmentStatus } from "../core/ports";
import type { Payout, PayoutLine, WorkerPayoutLine } from "../core/ports";

import { workerEarnings } from "./earnings";

const NOW = new Date("2027-01-10T08:00:00Z");

function entry(
  from: string,
  to: string,
  amount: number,
  at: Date = NOW,
): LedgerEntry {
  return { id: crypto.randomUUID(), at, from, to, amount, memo: "test" };
}

function assignment(
  workerId: string,
  jobId: string,
  status: AssignmentStatus,
): Assignment {
  return {
    id: `assignment:${workerId}:${jobId}:${status}`,
    jobId,
    workerId,
    requesterId: "requester-1",
    status,
    grabbedAt: NOW,
    variations: [],
    rejections: [],
  };
}

function line(workerId: string, amount: number, recovered?: number): PayoutLine {
  return {
    workerId,
    amount,
    ...(recovered === undefined ? {} : { recovered }),
    reference: "ref-test",
  };
}

function payout(
  id: string,
  at: Date,
  lines: PayoutLine[],
  // workerEarnings 不读 seq（按 at 倒序），默认值只为补齐 Payout 形状。
  seq = 1,
): Payout {
  return { id, seq, at, operatorId: "operator-1", lines };
}

/** 新批次的一行（listPayoutLinesForWorker 的读法）：账号只有掩码。 */
function batchLine(
  id: string,
  workerId: string,
  amount: number,
  payoutAt: Date,
  status: WorkerPayoutLine["status"] = "pending",
  recovered = 0,
): WorkerPayoutLine {
  return {
    id,
    payoutId: `po-batch-${id}`,
    lineNo: 1,
    workerId,
    amount,
    recovered,
    status,
    accountNumberMasked: "12-••••-•••••01-00",
    payableEntryIds: [`entry-${id}`],
    payoutAt,
    payoutSeq: 1,
  };
}

describe("workerEarnings：验收 1 的六种情况", () => {
  it("没有任何数据：全 0、没有 Payout 行", () => {
    expect(workerEarnings("w1", [], [], [], [])).toEqual({
      locked: 0,
      payable: 0,
      recoveryOutstanding: 0,
      recoveryNextDeduction: 0,
      inTransfer: 0,
      paidTotal: 0,
      payouts: [],
    });
  });

  it("只有锁定中：进行中的单把 SECURED 余额算进 locked，其余为 0", () => {
    const entries = [entry("REQUESTER:r1", "SECURED:job-1", 12_000)];
    const assignments = [assignment("w1", "job-1", "grabbed")];

    expect(workerEarnings("w1", assignments, entries, [], [])).toMatchObject({
      locked: 12_000,
      payable: 0,
      paidTotal: 0,
    });
  });

  it("Acceptance 后进入待打款：SECURED 全额转入 PAYABLE，locked 归 0", () => {
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 12_000),
      entry("SECURED:job-1", "PAYABLE:w1", 12_000),
    ];
    const assignments = [assignment("w1", "job-1", "accepted")];

    expect(workerEarnings("w1", assignments, entries, [], [])).toMatchObject({
      locked: 0,
      payable: 12_000,
      paidTotal: 0,
    });
  });

  it("runPayout 建批之后进入「转账中」、待打款清零；还没登记转账时不算已打款，批次行以待转账出现在打款记录（#1308、#1705）", () => {
    // runPayout 只记 PAYABLE → PAYOUT_PENDING（ADR 0015），不调网关、不记
    // PAIDOUT；新批次的明细在批次行里，jsonb lines 是空数组。
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 12_000),
      entry("SECURED:job-1", "PAYABLE:w1", 12_000),
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 12_000),
    ];
    const payouts = [payout("po-1", NOW, [])];

    expect(
      workerEarnings(
        "w1",
        [assignment("w1", "job-1", "accepted")],
        entries,
        payouts,
        [batchLine("line-1", "w1", 12_000, NOW, "pending")],
      ),
    ).toMatchObject({
      payable: 0,
      inTransfer: 12_000,
      paidTotal: 0,
      payouts: [
        { id: "line-1", at: NOW, amount: 12_000, status: "pending" },
      ],
    });
  });

  it("财务登记转账（PAYOUT_PENDING → PAIDOUT）后进入已打款累计、转账中清零", () => {
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 12_000),
      entry("SECURED:job-1", "PAYABLE:w1", 12_000),
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 12_000),
      entry("PAYOUT_PENDING:w1", "PAIDOUT:w1", 12_000),
    ];

    expect(
      workerEarnings("w1", [assignment("w1", "job-1", "accepted")], entries, [], []),
    ).toMatchObject({
      payable: 0,
      inTransfer: 0,
      paidTotal: 12_000,
    });
  });

  it("转账中、已打款累计都只看本人账户的余额，别人的不算进来", () => {
    const entries = [
      entry("PAYABLE:w2", "PAYOUT_PENDING:w2", 9_000),
      entry("PAYOUT_PENDING:w2", "PAIDOUT:w2", 9_000),
    ];
    expect(workerEarnings("w1", [], entries, [], [])).toMatchObject({
      inTransfer: 0,
      paidTotal: 0,
    });
    // 同一批账：w2 已登记转账，余额记在 PAIDOUT，不在 PAYOUT_PENDING
    expect(workerEarnings("w2", [], entries, [], [])).toMatchObject({
      inTransfer: 0,
      paidTotal: 9_000,
    });
  });

  it("有 Recovery 扣回：未结余额与下一次扣回额都与 planPayout 一致；没有欠款时都为 0", () => {
    const entries = [
      entry("SECURED:job-1", "PAYABLE:w1", 10_000),
      // w1 欠 8_000：下次打款扣 min(8_000, floor(10_000 / 2)) = 5_000
      entry("RECOVERY:w1", "GUARANTEE", 8_000),
    ];
    const planLine = planPayout(entries).lines.find((l) => l.workerId === "w1");

    expect(planLine).toBeDefined();
    expect(
      workerEarnings("w1", [assignment("w1", "job-1", "accepted")], entries, [], []),
    ).toMatchObject({
      recoveryOutstanding: 8_000,
      recoveryNextDeduction: planLine!.recovered,
    });

    // 没有欠款：两项都是 0（页面不渲染未结 Recovery 这一栏）
    const noDebt = [entry("SECURED:job-1", "PAYABLE:w1", 10_000)];
    expect(
      workerEarnings("w1", [assignment("w1", "job-1", "accepted")], noDebt, [], []),
    ).toMatchObject({ recoveryOutstanding: 0, recoveryNextDeduction: 0 });
  });

  it("Dispute 未结案仍计入锁定中：disputed 的单取 SECURED 余额", () => {
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 9_000),
      entry("REQUESTER:r1", "SECURED:job-2", 6_000),
    ];
    const assignments = [
      assignment("w1", "job-1", "grabbed"),
      assignment("w1", "job-2", "disputed"),
    ];

    expect(workerEarnings("w1", assignments, entries, [], []).locked).toBe(15_000);
  });
});

describe("workerEarnings：锁定中的排除项", () => {
  it("withdrawn 的 Assignment 不计入锁定中（SECURED 留给这单后来的接单人）", () => {
    const entries = [entry("REQUESTER:r1", "SECURED:job-1", 12_000)];
    // w1 开始前放弃、w2 后来接了：同一笔 SECURED 被两条 Assignment 指到，
    // 只数 w2 自己那条进行中的。
    const assignments = [
      assignment("w1", "job-1", "withdrawn"),
      assignment("w2", "job-1", "grabbed"),
    ];

    expect(workerEarnings("w1", assignments, entries, [], []).locked).toBe(0);
    expect(workerEarnings("w2", assignments, entries, [], []).locked).toBe(12_000);
  });

  it("资金类裁决后 SECURED 为 0 的 disputed 不计入（只看状态会多算）", () => {
    // 裁决退款：SECURED 已转出（GUARANTEE 先行赔付），余额为 0
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 12_000),
      entry("SECURED:job-1", "GUARANTEE", 12_000),
    ];
    const assignments = [assignment("w1", "job-1", "disputed")];

    expect(workerEarnings("w1", assignments, entries, [], []).locked).toBe(0);
  });

  it("别人的进行中的单不进本人的 locked（按 workerId 过滤）", () => {
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 12_000),
      entry("REQUESTER:r1", "SECURED:job-2", 5_000),
    ];
    const assignments = [
      assignment("w1", "job-1", "grabbed"),
      assignment("w2", "job-2", "checkedIn"),
    ];

    expect(workerEarnings("w1", assignments, entries, [], []).locked).toBe(12_000);
    expect(workerEarnings("w2", assignments, entries, [], []).locked).toBe(5_000);
  });
});

describe("workerEarnings：待打款与 Recovery 的边界", () => {
  it("扣回后 PAYABLE 为负按 0（负余额是未结，不在待打款里）", () => {
    const entries = [
      entry("RECOVERY:w1", "GUARANTEE", 8_000),
      // Recovery 扣回：PAYABLE 被转入 RECOVERY 后余额为负
      entry("PAYABLE:w1", "RECOVERY:w1", 3_000),
    ];

    expect(
      workerEarnings("w1", [assignment("w1", "job-1", "accepted")], entries, [], [])
        .payable,
    ).toBe(0);
  });

  it("本人的多张单合计：进行中的 SECURED 与待打款分别相加", () => {
    const entries = [
      entry("REQUESTER:r1", "SECURED:job-1", 12_000),
      entry("REQUESTER:r1", "SECURED:job-2", 8_000),
      entry("SECURED:job-2", "PAYABLE:w1", 8_000),
    ];
    const assignments = [
      assignment("w1", "job-1", "checkedIn"),
      assignment("w1", "job-2", "accepted"),
    ];

    expect(
      workerEarnings("w1", assignments, entries, [], []),
    ).toMatchObject({ locked: 12_000, payable: 8_000 });
  });
});

describe("workerEarnings：Payout 记录", () => {
  it("payouts 倒序：最新的在前（Repository 按写入序升序返回）", () => {
    const payouts = [
      payout("po-1", new Date("2027-01-03T08:00:00Z"), [line("w1", 5_000, 1_000)]),
      payout("po-2", new Date("2027-01-10T08:00:00Z"), [line("w1", 6_000)]),
    ];

    const result = workerEarnings("w1", [], [], payouts, []);

    expect(result.payouts.map((row) => row.id)).toEqual(["po-2", "po-1"]);
    // 已打款累计不再从 Payout 记录累加，只看 PAIDOUT 余额（#1308）：这里
    // 账本是空的，记录里有行也是 0。
    expect(result.paidTotal).toBe(0);
  });

  it("已打款累计只看 PAIDOUT 余额，不从 Payout 记录累加：记录与账本对不上时以账本为准", () => {
    // #1307 之前调网关建的历史批次：账本里有 PAYABLE → PAIDOUT，记录有行。
    // 之后又有一批待转账（账本只记到 PAYOUT_PENDING，记录没有行）。
    const entries = [
      entry("PAYABLE:w1", "PAIDOUT:w1", 5_000),
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 6_000),
    ];
    const payouts = [
      payout("po-1", new Date("2027-01-03T08:00:00Z"), [line("w1", 5_000)]),
      payout("po-2", new Date("2027-01-10T08:00:00Z"), []),
    ];

    const result = workerEarnings("w1", [], entries, payouts, []);

    expect(result.paidTotal).toBe(5_000);
    expect(result.inTransfer).toBe(6_000);
  });

  it("另一个 Worker 的 Payout 行不出现；同一次批次里有本人和别人才只取本人那行", () => {
    const payouts = [
      payout("po-1", NOW, [line("w2", 7_000)]),
      payout("po-2", new Date("2027-01-09T08:00:00Z"), [
        line("w1", 6_000, 2_000),
        line("w2", 9_000),
      ]),
    ];

    const result = workerEarnings("w1", [], [], payouts, []);

    expect(result.payouts).toEqual([
      { id: "po-2", at: new Date("2027-01-09T08:00:00Z"), amount: 6_000, recovered: 2_000, status: "paid" },
    ]);
  });

  it("recovered 缺（老数据）或为 0 时不写这个键", () => {
    const payouts = [
      payout("po-1", new Date("2027-01-03T08:00:00Z"), [line("w1", 5_000)]),
      payout("po-2", new Date("2027-01-10T08:00:00Z"), [line("w1", 6_000, 0)]),
    ];

    const result = workerEarnings("w1", [], [], payouts, []);

    expect(result.payouts).toHaveLength(2);
    for (const row of result.payouts) {
      expect("recovered" in row).toBe(false);
    }
  });

  it("新批次行的扣回带进打款记录，为 0 时不写这个键（#1705）", () => {
    const at = new Date("2027-01-10T08:00:00Z");
    const result = workerEarnings("w1", [], [], [], [
      batchLine("line-1", "w1", 8_000, at, "pending", 2_000),
      batchLine("line-2", "w1", 4_000, at, "paid"),
    ]);

    expect(result.payouts).toEqual([
      { id: "line-1", at, amount: 8_000, recovered: 2_000, status: "pending" },
      { id: "line-2", at, amount: 4_000, status: "paid" },
    ]);
    for (const row of result.payouts) {
      expect("recovered" in row).toBe(row.id === "line-1");
    }
  });

  it("财务登记「已转账」的批次行按已转账显示；「转账失败」的行不出现（#1705）", () => {
    const at = new Date("2027-01-10T08:00:00Z");
    // 两行一批：一行登记已转账（PAYOUT_PENDING → PAIDOUT），一行登记失败
    //（PAYOUT_PENDING 退回 PAYABLE，#1311 的记账）。
    const entries = [
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 12_000),
      entry("PAYOUT_PENDING:w1", "PAIDOUT:w1", 8_000),
      entry("PAYOUT_PENDING:w1", "PAYABLE:w1", 4_000),
    ];

    const result = workerEarnings("w1", [], entries, [], [
      batchLine("line-1", "w1", 8_000, at, "paid"),
      batchLine("line-2", "w1", 4_000, at, "failed"),
    ]);

    expect(result.payouts).toEqual([
      { id: "line-1", at, amount: 8_000, status: "paid" },
    ]);
  });

  it("已打款累计等于打款记录里老批次行与已转账行实付之和（待转账行与失败行不算，#1705）", () => {
    const entries = [
      // 老批次（#1307 之前调网关建）：PAYABLE 直接记 PAIDOUT
      entry("PAYABLE:w1", "PAIDOUT:w1", 5_000),
      // 新批次两行：建批记 PAYABLE → PAYOUT_PENDING 12_000，登记已转账
      // 那行记 PAYOUT_PENDING → PAIDOUT 8_000，待转账行的 4_000 原地不动
      entry("PAYABLE:w1", "PAYOUT_PENDING:w1", 12_000),
      entry("PAYOUT_PENDING:w1", "PAIDOUT:w1", 8_000),
    ];
    const payouts = [
      payout("po-legacy", new Date("2027-01-03T08:00:00Z"), [line("w1", 5_000)]),
    ];
    const at = new Date("2027-01-10T08:00:00Z");

    const result = workerEarnings("w1", [], entries, payouts, [
      batchLine("line-1", "w1", 8_000, at, "paid"),
      batchLine("line-2", "w1", 4_000, at, "pending"),
    ]);

    const paidRowsSum = result.payouts
      .filter((row) => row.status === "paid")
      .reduce((sum, row) => sum + row.amount, 0);
    // 时间倒序后同刻的行保写入序（batchLines 数组序）：先登记已转账的
    // line-1，再待转账的 line-2，最后是更早的老批次行。
    expect(result.payouts.map((row) => row.status)).toEqual([
      "paid",
      "pending",
      "paid",
    ]);
    expect(result.paidTotal).toBe(13_000);
    expect(result.paidTotal).toBe(paidRowsSum);
    expect(result.inTransfer).toBe(4_000);
  });

  it("老批次与新批次行按时间倒序合并（#1705）", () => {
    const newer = new Date("2027-01-10T08:00:00Z");
    const older = new Date("2027-01-03T08:00:00Z");
    const payouts = [payout("po-legacy", older, [line("w1", 5_000)])];

    const result = workerEarnings("w1", [], [], payouts, [
      batchLine("line-1", "w1", 8_000, newer, "paid"),
    ]);

    expect(result.payouts.map((row) => row.id)).toEqual(["line-1", "po-legacy"]);
    expect(result.payouts.map((row) => row.status)).toEqual(["paid", "paid"]);
  });

  it("别人的批次行不出现（batchLines 按 workerId 过滤，#1705）", () => {
    const at = new Date("2027-01-10T08:00:00Z");
    const result = workerEarnings("w1", [], [], [], [
      batchLine("line-w2", "w2", 9_000, at, "pending"),
      batchLine("line-w1", "w1", 6_000, at, "pending"),
    ]);

    expect(result.payouts).toEqual([
      { id: "line-w1", at, amount: 6_000, status: "pending" },
    ]);
  });
});
