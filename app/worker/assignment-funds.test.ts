// workerAssignmentFunds（#1706）：Worker 收入页按单列表的资金状态口径——
// 本人每个 Assignment 一行，已锁定 / 待打款 / 转账中 / 已打款（没有
// Retention 状态，ADR 0004）。数据手写（写法照 app/worker/earnings.test.ts），
// 不走 Repository：这里测纯函数对账本条目、批次行与 Payout 批次的归属
// 规则，不测存取。
// 覆盖（验收 1）：每种状态各一条；失败行里的条目回到待打款；老批次规则
// 优先——老批次之前的条目即使同时出现在 pending 批次行里也按已打款；
// 一单多条条目取进度最落后的；别的 Worker 的同 jobId Assignment 不出现；
// withdrawn 不出现（Call-out Fee 那类单）；没有条目且 SECURED 为 0 的单
// 不出现（Dispute 全额退给 Requester）。
// 归属边界（#1707）：返修费（GUARANTEE → PAYABLE:<新 Worker>，带原单
// jobId）只算给收款的新 Worker，原 Worker 的单不受影响；新 Worker 在
// 原单上只有 withdrawn 记录时不出列表、只计入汇总；Additional Bonus
//（BONUS → PAYABLE，不带 jobId）不进按单列表、只计入汇总的待打款；
// 同一 Job 换人各自只看自己的条目。
import { describe, expect, it } from "vitest";

import type { LedgerEntry } from "../core/ledger";
import type { Assignment, AssignmentStatus } from "../core/ports";
import type { Payout, PayoutLine, WorkerPayoutLine } from "../core/ports";

import { workerAssignmentFunds } from "./assignment-funds";
import { workerEarnings } from "./earnings";

const NOW = new Date("2027-01-10T08:00:00Z");

function entry(
  from: string,
  to: string,
  amount: number,
  jobId: string,
  at: Date = NOW,
): LedgerEntry {
  return {
    id: crypto.randomUUID(),
    at,
    from,
    to,
    amount,
    ...(jobId === "" ? {} : { jobId }),
    memo: "test",
  };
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

function line(workerId: string, amount: number): PayoutLine {
  return { workerId, amount, reference: "ref-test" };
}

/** 老批次（#1307 之前）：明细在 jsonb lines 里。 */
function payout(
  id: string,
  at: Date,
  lines: PayoutLine[],
  seq = 1,
): Payout {
  return { id, seq, at, operatorId: "operator-1", lines };
}

/** 新批次的一行（listPayoutLinesForWorker 的读法）：账号只有掩码，
 *  payableEntryIds 由用例给。 */
function batchLine(
  id: string,
  status: WorkerPayoutLine["status"],
  payableEntryIds: string[],
  workerId = "worker-1",
  payoutAt: Date = NOW,
): WorkerPayoutLine {
  return {
    id,
    payoutId: `po-batch-${id}`,
    lineNo: 1,
    workerId,
    amount: 12_000,
    recovered: 0,
    status,
    accountNumberMasked: "12-••••-•••••01-00",
    payableEntryIds,
    payoutAt,
    payoutSeq: 1,
  };
}

/** 已验收单的标准造数：SECURED 入账 + Acceptance 全额转 PAYABLE。 */
function acceptedJob(jobId: string, workerId = "worker-1", at: Date = NOW) {
  return [
    entry("REQUESTER:requester-1", `SECURED:${jobId}`, 12_000, jobId, at),
    entry(`SECURED:${jobId}`, `PAYABLE:${workerId}`, 12_000, jobId, at),
  ];
}

describe("workerAssignmentFunds：四种资金状态", () => {
  it("没有任何数据：空列表", () => {
    expect(workerAssignmentFunds("worker-1", [], [], [], [])).toEqual([]);
  });

  it("已锁定：还没 Acceptance，没有本人 PAYABLE 条目，钱在 SECURED:<jobId>", () => {
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "grabbed")],
      [entry("REQUESTER:requester-1", `SECURED:${jobId}`, 12_000, jobId)],
      [],
      [],
    );
    expect(rows).toEqual([{ jobId, status: "locked" }]);
  });

  it("待打款：PAYABLE 条目不在任何 pending 或 paid 批次行里", () => {
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      acceptedJob(jobId),
      [],
      [],
    );
    expect(rows).toEqual([{ jobId, status: "payable" }]);
  });

  it("转账中：条目在 pending 批次行里", () => {
    const jobId = "job-1";
    const entries = acceptedJob(jobId);
    const payableEntry = entries[1]!;
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      entries,
      [batchLine("line-1", "pending", [payableEntry.id])],
      [],
    );
    expect(rows).toEqual([{ jobId, status: "inTransfer" }]);
  });

  it("已打款：条目在 paid 批次行里", () => {
    const jobId = "job-1";
    const entries = acceptedJob(jobId);
    const payableEntry = entries[1]!;
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      entries,
      [batchLine("line-1", "paid", [payableEntry.id])],
      [],
    );
    expect(rows).toEqual([{ jobId, status: "paid" }]);
  });

  it("已打款：条目时间不晚于本人最近一次老批次（老批次只有 jsonb lines）", () => {
    const jobId = "job-1";
    const legacyAt = new Date("2027-01-10T09:00:00Z");
    // 条目与老批次同一时刻也按已打款（「不晚于」含等于）。
    const entries = acceptedJob(jobId, "worker-1", legacyAt);
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      entries,
      [],
      [payout("po-legacy", legacyAt, [line("worker-1", 12_000)])],
    );
    expect(rows).toEqual([{ jobId, status: "paid" }]);
  });

  it("失败行里的条目回到待打款", () => {
    const jobId = "job-1";
    const entries = acceptedJob(jobId);
    const payableEntry = entries[1]!;
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      entries,
      [batchLine("line-1", "failed", [payableEntry.id])],
      [],
    );
    expect(rows).toEqual([{ jobId, status: "payable" }]);
  });
});

describe("workerAssignmentFunds：归属与优先级", () => {
  it("老批次规则优先：老批次之前的条目即使出现在 pending 行里也是已打款", () => {
    const jobId = "job-1";
    const legacyAt = new Date("2027-01-10T09:00:00Z");
    // 条目在老批次之前入账，后来又被人（误）放进新批次的 pending 行。
    const entries = acceptedJob(
      jobId,
      "worker-1",
      new Date("2027-01-10T08:00:00Z"),
    );
    const payableEntry = entries[1]!;
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      entries,
      [
        batchLine("line-1", "pending", [payableEntry.id], "worker-1", legacyAt),
      ],
      [payout("po-legacy", legacyAt, [line("worker-1", 12_000)])],
    );
    expect(rows).toEqual([{ jobId, status: "paid" }]);
  });

  it("老批次之后的条目不受老批次规则影响：在 pending 行里是转账中", () => {
    const jobId = "job-1";
    const legacyAt = new Date("2027-01-10T09:00:00Z");
    const after = new Date("2027-01-10T10:00:00Z");
    const entries = acceptedJob(jobId, "worker-1", after);
    const payableEntry = entries[1]!;
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      entries,
      [batchLine("line-1", "pending", [payableEntry.id], "worker-1", after)],
      [payout("po-legacy", legacyAt, [line("worker-1", 12_000)])],
    );
    expect(rows).toEqual([{ jobId, status: "inTransfer" }]);
  });

  it("一单多条条目取进度最落后的：一条已打款、一条没进批次，仍显示待打款", () => {
    const jobId = "job-1";
    // 主单已随批次转出（paid 行），后批准的 Variation 又入了一条
    // PAYABLE、还没进任何批次。
    const main = acceptedJob(jobId);
    const mainPayable = main[1]!;
    const variationAt = new Date("2027-01-10T10:00:00Z");
    const variationEntry = entry(
      `SECURED:${jobId}`,
      "PAYABLE:worker-1",
      2_000,
      jobId,
      variationAt,
    );
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      [...main, variationEntry],
      [batchLine("line-1", "paid", [mainPayable.id])],
      [],
    );
    expect(rows).toEqual([{ jobId, status: "payable" }]);
  });

  it("别的 Worker 的同 jobId Assignment 不出现：只按本人的条目判状态", () => {
    const jobId = "job-1";
    const mine = acceptedJob(jobId, "worker-1");
    const minePayable = mine[1]!;
    // worker-2 同一张单的条目已经在 paid 批次行里。
    const theirs = acceptedJob(jobId, "worker-2");
    const rows = workerAssignmentFunds(
      "worker-1",
      [
        assignment("worker-1", jobId, "accepted"),
        assignment("worker-2", jobId, "accepted"),
      ],
      [...mine, ...theirs],
      [batchLine("line-2", "paid", [theirs[1]!.id], "worker-2")],
      [],
    );
    // worker-1 的条目不在任何批次行里：待打款，不是 worker-2 的已打款；
    // worker-2 的那行不在 worker-1 的结果里。
    expect(rows).toEqual([{ jobId, status: "payable" }]);
    expect(minePayable).toBeDefined();

    const theirsRows = workerAssignmentFunds(
      "worker-2",
      [
        assignment("worker-1", jobId, "accepted"),
        assignment("worker-2", jobId, "accepted"),
      ],
      [...mine, ...theirs],
      [batchLine("line-2", "paid", [theirs[1]!.id], "worker-2")],
      [],
    );
    expect(theirsRows).toEqual([{ jobId, status: "paid" }]);
  });

  it("withdrawn 的单不出现（放弃 / 免责退出，含 Call-out Fee 的条目）", () => {
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "withdrawn")],
      [
        // Call-out Fee 也带 jobId 记到本人 PAYABLE。
        entry(`SECURED:${jobId}`, "PAYABLE:worker-1", 2_000, jobId),
      ],
      [],
      [],
    );
    expect(rows).toEqual([]);
  });

  it("没有条目且 SECURED 为 0 的单不出现（Dispute 全额退给 Requester）", () => {
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "disputed")],
      [
        entry("REQUESTER:requester-1", `SECURED:${jobId}`, 12_000, jobId),
        // 全额退款：SECURED 直接回 Requester，没有本人的 PAYABLE 条目。
        entry(`SECURED:${jobId}`, "REQUESTER:requester-1", 12_000, jobId),
      ],
      [],
      [],
    );
    expect(rows).toEqual([]);
  });

  it("别的 Worker 的 Assignment 与条目算不进本人的 SECURED 判定：本人没条目但 SECURED 有余额时是已锁定", () => {
    // 同一笔 SECURED 在两个 Worker 先后接过（放弃后别人接手）：接手人
    // 没有自己的 PAYABLE 条目，SECURED 有余额，按已锁定显示。
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-2",
      [
        assignment("worker-1", jobId, "withdrawn"),
        assignment("worker-2", jobId, "grabbed"),
      ],
      [entry("REQUESTER:requester-1", `SECURED:${jobId}`, 12_000, jobId)],
      [],
      [],
    );
    expect(rows).toEqual([{ jobId, status: "locked" }]);
  });
  it("不带 jobId 的 PAYABLE 入账（Additional Bonus、打款失败回退）不改变任何一单的状态", () => {
    // 真实账本里 Bonus 与「Payout failed」回退条目都不带 jobId
    //（app/core/additional-bonus.ts、app/core/payout-result.ts）：已打款的
    // 单不能因为又收到一笔无 jobId 的钱就退回待打款。
    const jobId = "job-1";
    const entries = acceptedJob(jobId);
    const payableEntry = entries[1]!;
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      [
        ...entries,
        entry("PLATFORM", "PAYABLE:worker-1", 2_000, ""),
        entry("PAYOUT_PENDING", "PAYABLE:worker-1", 5_000, ""),
      ],
      [batchLine("line-1", "paid", [payableEntry.id])],
      [],
    );
    expect(rows).toEqual([{ jobId, status: "paid" }]);
  });

  it("别的 Worker 的老批次不算本人的：更晚的、只含别人的老批次不会把本人的单判成已打款", () => {
    const jobId = "job-1";
    const entries = acceptedJob(jobId);
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      entries,
      [],
      [
        payout("po-legacy-other", new Date("2027-01-10T09:00:00Z"), [
          line("worker-2", 12_000),
        ]),
      ],
    );
    expect(rows).toEqual([{ jobId, status: "payable" }]);
  });

  it("返修费只算给收款的新 Worker：原 Worker 的单不受影响，新 Worker 的那一行取最落后拉成待打款", () => {
    const jobId = "job-1";
    // 返修指派确认的真实写法（app/core/warranty-claim.ts
    // confirmAssignedRepair）：平台 Guarantee 出资付新 Worker 返修费、
    // 原 Worker 产生等额 Recovery，两条都带原单 jobId。
    const repairFee = 4_000;
    const original = acceptedJob(jobId, "worker-1");
    const repairer = acceptedJob(jobId, "worker-2");
    const entries = [
      ...original,
      ...repairer,
      entry("GUARANTEE", "PAYABLE:worker-2", repairFee, jobId),
      entry("RECOVERY:worker-1", "GUARANTEE", repairFee, jobId),
    ];
    const assignments = [
      assignment("worker-1", jobId, "accepted"),
      assignment("worker-2", jobId, "accepted"),
    ];
    // 两人的主款条目都已随批次转出（paid 行），返修费还没进任何批次。
    const batchLines = [
      batchLine("line-1", "paid", [original[1]!.id], "worker-1"),
      batchLine("line-2", "paid", [repairer[1]!.id], "worker-2"),
    ];

    // 原 Worker：Recovery 从 RECOVERY:<本人> 出账、进 GUARANTEE，不经过
    // 本人的 PAYABLE，那一单仍是已打款（也不出现第二行）。
    expect(
      workerAssignmentFunds("worker-1", assignments, entries, batchLines, []),
    ).toEqual([{ jobId, status: "paid" }]);
    // 新 Worker：返修费带原单 jobId、进本人 PAYABLE，归到那一行；主款
    // 已打款但返修费还没进批次，一单多条取最落后 → 待打款。
    expect(
      workerAssignmentFunds("worker-2", assignments, entries, batchLines, []),
    ).toEqual([{ jobId, status: "payable" }]);
  });

  it("返修费收给的新 Worker 在原单上只有 withdrawn 记录：不出列表，只计入汇总的待打款", () => {
    const jobId = "job-1";
    const repairFee = 4_000;
    const original = acceptedJob(jobId, "worker-1");
    const entries = [
      ...original,
      entry("GUARANTEE", "PAYABLE:worker-2", repairFee, jobId),
      entry("RECOVERY:worker-1", "GUARANTEE", repairFee, jobId),
    ];
    const assignments = [
      assignment("worker-1", jobId, "accepted"),
      // 新 Worker 在原单上只有放弃 / 免责退出的记录：没有可展示的行。
      assignment("worker-2", jobId, "withdrawn"),
    ];
    const batchLines = [batchLine("line-1", "paid", [original[1]!.id], "worker-1")];

    expect(
      workerAssignmentFunds("worker-2", assignments, entries, batchLines, []),
    ).toEqual([]);
    // 只计入汇总：PAYABLE 余额含这笔返修费。
    expect(
      workerEarnings("worker-2", assignments, entries, [], []).payable,
    ).toBe(repairFee);
  });

  it("Additional Bonus（BONUS → PAYABLE，不带 jobId）不进按单列表，只计入汇总的待打款", () => {
    const jobId = "job-1";
    const entries = acceptedJob(jobId);
    const payableEntry = entries[1]!;
    const assignments = [assignment("worker-1", jobId, "accepted")];
    const withBonus = [...entries, entry("BONUS", "PAYABLE:worker-1", 2_000, "")];
    const batchLines = [batchLine("line-1", "paid", [payableEntry.id])];

    // 按单列表：那单仍是已打款，也不多出一行。
    expect(
      workerAssignmentFunds("worker-1", assignments, withBonus, batchLines, []),
    ).toEqual([{ jobId, status: "paid" }]);
    // 汇总：workerEarnings 的 payable 含 Bonus（主款 12_000 + Bonus 2_000）。
    expect(
      workerEarnings("worker-1", assignments, withBonus, [], []).payable,
    ).toBe(14_000);
  });

  it("同一 Job 换人：前一个 withdrawn 的不出列表，后一个只按自己的条目判定", () => {
    const jobId = "job-1";
    // 前一个 Worker 放弃，但留有带 jobId 的 Call-out Fee 类条目（没进
    // 任何批次）；后一个 Worker 接手并验收，主款已在 paid 批次行里。
    const calloutFee = 2_000;
    const successor = acceptedJob(jobId, "worker-2");
    const entries = [
      entry(`SECURED:${jobId}`, "PAYABLE:worker-1", calloutFee, jobId),
      ...successor,
    ];
    const assignments = [
      assignment("worker-1", jobId, "withdrawn"),
      assignment("worker-2", jobId, "accepted"),
    ];
    const batchLines = [batchLine("line-2", "paid", [successor[1]!.id], "worker-2")];

    // 前 Worker：withdrawn 不出列表，条目只计入汇总。
    expect(
      workerAssignmentFunds("worker-1", assignments, entries, batchLines, []),
    ).toEqual([]);
    // 后 Worker：只按自己的条目判定——前一个人没进批次的条目不会把
    // 这一单拉回待打款。
    expect(
      workerAssignmentFunds("worker-2", assignments, entries, batchLines, []),
    ).toEqual([{ jobId, status: "paid" }]);
  });
});
