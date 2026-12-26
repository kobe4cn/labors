// workerAssignmentFunds（#1706、#2811）：Worker 收入页按单列表的资金
// 状态与金额口径——本人每个 Assignment 一行，已锁定 / 待打款 / 转账中 /
// 已打款（没有 Retention 状态，ADR 0004），金额是这一单本人实际进账，
// breakdown 分项（Job 价格 / Variation / Call-out Fee / 其他调整）之和
// 等于该行金额。数据手写（写法照 app/worker/earnings.test.ts），不走
// Repository：这里测纯函数对账本条目、批次行与 Payout 批次的归属规则，
// 不测存取。
// 覆盖（验收 1）：每种状态各一条；失败行里的条目回到待打款；老批次规则
// 优先——老批次之前的条目即使同时出现在 pending 批次行里也按已打款；
// 一单多条条目取进度最落后的；别的 Worker 的同 jobId Assignment 不出现；
// 没有 Call-out Fee 的 withdrawn 不出现；没有条目且 SECURED 为 0 的单
// 不出现（Dispute 全额退给 Requester）。
// 覆盖（#2811）：锁定行金额 = Job 价格 + 已批准 Variation；已 Acceptance
// 的行金额 = 本人 PAYABLE 这一单条目之和，分项 Job 价格 + Variation；
// withdrawn 拿到 Call-out Fee 的出一行（验收 2）；Dispute 部分裁决的
// 差额落到「其他调整」；没有 Recovery 扣回时待打款各行之和 = 汇总卡
//（验收 3，Variation 与 Call-out 两个夹具）。
// 归属边界（#1707）：返修费（GUARANTEE → PAYABLE:<新 Worker>，带原单
// jobId）只算给收款的新 Worker，原 Worker 的单不受影响；新 Worker 在
// 原单上只有 withdrawn 记录时不出列表、只计入汇总；Additional Bonus
//（BONUS → PAYABLE，不带 jobId）不进按单列表、只计入汇总的待打款；
// 同一 Job 换人各自只看自己的条目。
import { describe, expect, it } from "vitest";

import type { LedgerEntry } from "../core/ledger";
import type { Assignment, AssignmentStatus } from "../core/ports";
import type { Variation } from "../core/ports";
import type { Job } from "../core/ports";
import type { Payout, PayoutLine, WorkerPayoutLine } from "../core/ports";

import { workerAssignmentFunds, workerCallOutFeeOnJob } from "./assignment-funds";
import { workerEarnings } from "./earnings";

const NOW = new Date("2027-01-10T08:00:00Z");

function entry(
  from: string,
  to: string,
  amount: number,
  jobId: string,
  at: Date = NOW,
  memo = "test",
): LedgerEntry {
  return {
    id: crypto.randomUUID(),
    at,
    from,
    to,
    amount,
    ...(jobId === "" ? {} : { jobId }),
    memo,
  };
}

function job(id: string, price = 12_000): Pick<Job, "id" | "price"> {
  return { id, price };
}

/** 已批准的 Variation（#2811 分项用）：金额进 workerPayableOnAcceptance。 */
function approvedVariation(amount: number): Variation {
  return {
    amount,
    status: "approved",
    note: { text: "Extra work", lang: "en" },
    proposedAt: NOW,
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

/** 已验收单的标准造数：SECURED 入账 + Acceptance 全额转 PAYABLE
 * （memo "Acceptance"，写法照 app/core/marketplace/shared.ts
 * completeAcceptance）。 */
function acceptedJob(jobId: string, workerId = "worker-1", at: Date = NOW) {
  return [
    entry("REQUESTER:requester-1", `SECURED:${jobId}`, 12_000, jobId, at),
    entry(`SECURED:${jobId}`, `PAYABLE:${workerId}`, 12_000, jobId, at, "Acceptance"),
  ];
}

describe("workerAssignmentFunds：四种资金状态", () => {
  it("没有任何数据：空列表", () => {
    expect(workerAssignmentFunds("worker-1", [], [], [], [], [])).toEqual([]);
  });

  it("已锁定：还没 Acceptance，没有本人 PAYABLE 条目，钱在 SECURED:<jobId>", () => {
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "grabbed")],
      [entry("REQUESTER:requester-1", `SECURED:${jobId}`, 12_000, jobId)],
      [],
      [],
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "locked",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
  });

  it("待打款：PAYABLE 条目不在任何 pending 或 paid 批次行里", () => {
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "accepted")],
      acceptedJob(jobId),
      [],
      [],
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "payable",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "inTransfer",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "paid",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "paid",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "payable",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "paid",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "inTransfer",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    // 状态取最落后（待打款）；金额是三条条目之和，Acceptance 条目在，
    // Job 价格照记，后批 Variation 没带 Acceptance 也已在 amount 里，
    // 差额落到「其他调整」。
    expect(rows).toEqual([
      {
        jobId,
        status: "payable",
        amount: 14_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 2_000 },
      },
    ]);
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
      [job(jobId)],
    );
    // worker-1 的条目不在任何批次行里：待打款，不是 worker-2 的已打款；
    // worker-2 的那行不在 worker-1 的结果里。
    expect(rows).toEqual([
      {
        jobId,
        status: "payable",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    expect(theirsRows).toEqual([
      {
        jobId,
        status: "paid",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
  });

  it("withdrawn 没有 Call-out Fee 的不出列表（#2811）", () => {
    const jobId = "job-1";
    // 带 jobId 的入账若是别的种类（例如返修费收给接手的新 Worker 之前
    // 记在别人名下、或Dispute 份额给的是别人），本人 withdrawn 的单
    // 仍不出现：只有 Call-out Fee 才有可展示的一行。
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "withdrawn")],
      [entry(`SECURED:${jobId}`, "PAYABLE:worker-1", 2_000, jobId)],
      [],
      [],
      [job(jobId)],
    );
    expect(rows).toEqual([]);
  });

  it("开工前放弃（withdrawn 没有条目）且托管还在（Job 没关）不出列表", () => {
    // 放弃后 Job 还开着、托管没退，本人也没有 PAYABLE 条目：withdrawn
    // 不许借「没条目即锁定」的分支出行。
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "withdrawn")],
      [entry("REQUESTER:requester-1", `SECURED:${jobId}`, 12_000, jobId)],
      [],
      [],
      [job(jobId)],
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
      [job(jobId)],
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
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "locked",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "paid",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "payable",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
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
      workerAssignmentFunds(
        "worker-1",
        assignments,
        entries,
        batchLines,
        [],
        [job(jobId)],
      ),
    ).toEqual([
      {
        jobId,
        status: "paid",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
    // 新 Worker：返修费带原单 jobId、进本人 PAYABLE，归到那一行（分项
    // 「其他调整」）；主款已打款但返修费还没进批次，一单多条取最落后
    // → 待打款。
    expect(
      workerAssignmentFunds(
        "worker-2",
        assignments,
        entries,
        batchLines,
        [],
        [job(jobId)],
      ),
    ).toEqual([
      {
        jobId,
        status: "payable",
        amount: 16_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 4_000 },
      },
    ]);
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
      // 新 Worker 在原单上只有放弃 / 免责退出的记录：不是 Call-out Fee，
      // 没有可展示的行。
      assignment("worker-2", jobId, "withdrawn"),
    ];
    const batchLines = [batchLine("line-1", "paid", [original[1]!.id], "worker-1")];

    expect(
      workerAssignmentFunds(
        "worker-2",
        assignments,
        entries,
        batchLines,
        [],
        [job(jobId)],
      ),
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
      workerAssignmentFunds(
        "worker-1",
        assignments,
        withBonus,
        batchLines,
        [],
        [job(jobId)],
      ),
    ).toEqual([
      {
        jobId,
        status: "paid",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
    // 汇总：workerEarnings 的 payable 含 Bonus（主款 12_000 + Bonus 2_000）。
    expect(
      workerEarnings("worker-1", assignments, withBonus, [], []).payable,
    ).toBe(14_000);
  });

  it("同一 Job 换人：前一个 withdrawn 拿 Call-out Fee 自己出一行，后一个只按自己的条目判定", () => {
    const jobId = "job-1";
    // 前一个 Worker 免责退出，Call-out 结算把 Fee 记给他（#402 的写法，
    // memo "Call-out Fee"）；后一个 Worker 接手并验收，主款已在 paid
    // 批次行里。
    const callOutFee = 2_000;
    const successor = acceptedJob(jobId, "worker-2");
    const entries = [
      entry(`SECURED:${jobId}`, "PAYABLE:worker-1", callOutFee, jobId, NOW, "Call-out Fee"),
      ...successor,
    ];
    const assignments = [
      assignment("worker-1", jobId, "withdrawn"),
      assignment("worker-2", jobId, "accepted"),
    ];
    const batchLines = [batchLine("line-2", "paid", [successor[1]!.id], "worker-2")];
    const jobs = [job(jobId)];

    // 前 Worker：withdrawn 但拿到 Call-out Fee（#2811），自己出一行，
    // 金额就是这笔费；还没进任何批次 → 待打款。
    expect(
      workerAssignmentFunds("worker-1", assignments, entries, batchLines, [], jobs),
    ).toEqual([
      {
        jobId,
        status: "payable",
        amount: 2_000,
        breakdown: { jobPrice: 0, variation: 0, callOutFee: 2_000, other: 0 },
      },
    ]);
    // 后 Worker：只按自己的条目判定——前一个人没进批次的条目不会把
    // 这一单拉回待打款。
    expect(
      workerAssignmentFunds("worker-2", assignments, entries, batchLines, [], jobs),
    ).toEqual([
      {
        jobId,
        status: "paid",
        amount: 12_000,
        breakdown: { jobPrice: 12_000, variation: 0, callOutFee: 0, other: 0 },
      },
    ]);
  });
});

describe("workerAssignmentFunds：金额与分项（#2811）", () => {
  it("已锁定含已批准 Variation：金额 = Job 价格 + Variation，分项列出两项（验收标准 1）", () => {
    const jobId = "job-1";
    const locked = assignment("worker-1", jobId, "grabbed");
    locked.variations = [approvedVariation(2_000)];
    const rows = workerAssignmentFunds(
      "worker-1",
      [locked],
      [
        // 批准的 Variation 补付已入托管（#400 拆 1/2 approveVariation）。
        entry("REQUESTER:requester-1", `SECURED:${jobId}`, 14_000, jobId),
      ],
      [],
      [],
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "locked",
        amount: 14_000,
        breakdown: { jobPrice: 12_000, variation: 2_000, callOutFee: 0, other: 0 },
      },
    ]);
  });

  it("已 Acceptance 含 Variation：行金额 = 本人 PAYABLE 这一单条目之和，分项 Job 价格 + Variation（验收标准 1）", () => {
    const jobId = "job-1";
    const withVariation = assignment("worker-1", jobId, "accepted");
    withVariation.variations = [approvedVariation(2_000)];
    const rows = workerAssignmentFunds(
      "worker-1",
      [withVariation],
      [
        entry("REQUESTER:requester-1", `SECURED:${jobId}`, 14_000, jobId),
        // completeAcceptance：workerPayableOnAcceptance 全额转 PAYABLE，
        // memo "Acceptance"。
        entry(`SECURED:${jobId}`, "PAYABLE:worker-1", 14_000, jobId, NOW, "Acceptance"),
      ],
      [],
      [],
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "payable",
        amount: 14_000,
        breakdown: { jobPrice: 12_000, variation: 2_000, callOutFee: 0, other: 0 },
      },
    ]);
  });

  it("withdrawn 拿到 Call-out Fee：出一行，金额等于 Call-out Fee，分项只有 Call-out Fee（验收标准 2）", () => {
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "withdrawn")],
      [
        // 免责退出的 Call-out 结算（app/core/call-out-settlement.ts）：
        // Fee 给 Worker、余额退 Requester，两条都带 jobId。
        entry(`SECURED:${jobId}`, "PAYABLE:worker-1", 2_000, jobId, NOW, "Call-out Fee"),
        entry(`SECURED:${jobId}`, "REQUESTER:requester-1", 10_000, jobId, NOW, "Refund"),
      ],
      [],
      [],
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "payable",
        amount: 2_000,
        breakdown: { jobPrice: 0, variation: 0, callOutFee: 2_000, other: 0 },
      },
    ]);
  });

  it("withdrawn 拿到 Call-out Fee：状态按条目走的批次行判（pending 转账中、paid 已打款）（验收标准 2）", () => {
    const jobId = "job-1";
    const makeCallOutEntries = () => [
      entry(`SECURED:${jobId}`, "PAYABLE:worker-1", 2_000, jobId, NOW, "Call-out Fee"),
    ];

    const pendingEntries = makeCallOutEntries();
    expect(
      workerAssignmentFunds(
        "worker-1",
        [assignment("worker-1", jobId, "withdrawn")],
        pendingEntries,
        [batchLine("line-1", "pending", [pendingEntries[0]!.id])],
        [],
        [job(jobId)],
      ),
    ).toEqual([
      {
        jobId,
        status: "inTransfer",
        amount: 2_000,
        breakdown: { jobPrice: 0, variation: 0, callOutFee: 2_000, other: 0 },
      },
    ]);

    const paidEntries = makeCallOutEntries();
    expect(
      workerAssignmentFunds(
        "worker-1",
        [assignment("worker-1", jobId, "withdrawn")],
        paidEntries,
        [batchLine("line-2", "paid", [paidEntries[0]!.id])],
        [],
        [job(jobId)],
      ),
    ).toEqual([
      {
        jobId,
        status: "paid",
        amount: 2_000,
        breakdown: { jobPrice: 0, variation: 0, callOutFee: 2_000, other: 0 },
      },
    ]);
  });

  it("Dispute 部分裁决：份额没有 Acceptance 条目，整笔落到「其他调整」（验收标准 1）", () => {
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "disputed")],
      [
        entry("REQUESTER:requester-1", `SECURED:${jobId}`, 12_000, jobId),
        // split 裁决（app/core/dispute.ts disputeSettlementEntries）：
        // Worker 份额 SECURED → PAYABLE，memo "Dispute: Split Worker
        // Share"；没有 Acceptance 条目。
        entry(
          `SECURED:${jobId}`,
          "PAYABLE:worker-1",
          8_000,
          jobId,
          NOW,
          "Dispute: Split Worker Share",
        ),
      ],
      [],
      [],
      [job(jobId)],
    );
    expect(rows).toEqual([
      {
        jobId,
        status: "payable",
        amount: 8_000,
        breakdown: { jobPrice: 0, variation: 0, callOutFee: 0, other: 8_000 },
      },
    ]);
  });

  it("Job 不在传入列表里：锁定行不出（算不出金额，loader 也按 Job 兜一层）", () => {
    const jobId = "job-1";
    const rows = workerAssignmentFunds(
      "worker-1",
      [assignment("worker-1", jobId, "grabbed")],
      [entry("REQUESTER:requester-1", `SECURED:${jobId}`, 12_000, jobId)],
      [],
      [],
      [],
    );
    expect(rows).toEqual([]);
  });

  it("没有 Recovery 扣回：待打款各行金额之和等于汇总卡的待打款（Variation 夹具，验收标准 3）", () => {
    const plainJobId = "job-1";
    const variationJobId = "job-2";
    const withVariation = assignment("worker-1", variationJobId, "accepted");
    withVariation.variations = [approvedVariation(2_000)];
    const assignments = [
      assignment("worker-1", plainJobId, "accepted"),
      withVariation,
    ];
    const ledgerEntries = [
      ...acceptedJob(plainJobId),
      entry("REQUESTER:requester-1", `SECURED:${variationJobId}`, 14_000, variationJobId),
      entry(`SECURED:${variationJobId}`, "PAYABLE:worker-1", 14_000, variationJobId, NOW, "Acceptance"),
    ];
    const jobs = [job(plainJobId), job(variationJobId)];

    const rows = workerAssignmentFunds(
      "worker-1",
      assignments,
      ledgerEntries,
      [],
      [],
      jobs,
    );
    const payableRows = rows.filter((row) => row.status === "payable");
    expect(payableRows.map((row) => row.amount)).toEqual([12_000, 14_000]);
    expect(
      payableRows.reduce((sum, row) => sum + row.amount, 0),
    ).toBe(workerEarnings("worker-1", assignments, ledgerEntries, [], []).payable);
  });

  it("没有 Recovery 扣回：待打款各行金额之和等于汇总卡的待打款（Call-out 夹具，验收标准 3）", () => {
    const callOutJobId = "job-1";
    const acceptedJobId = "job-2";
    const assignments = [
      assignment("worker-1", callOutJobId, "withdrawn"),
      assignment("worker-1", acceptedJobId, "accepted"),
    ];
    const ledgerEntries = [
      // Call-out 结算：Fee 给 Worker、余额退 Requester（withdrawn 单）。
      entry(`SECURED:${callOutJobId}`, "PAYABLE:worker-1", 2_000, callOutJobId, NOW, "Call-out Fee"),
      entry(`SECURED:${callOutJobId}`, "REQUESTER:requester-1", 10_000, callOutJobId, NOW, "Refund"),
      // 另一张已验收单，已批准 Variation 补付进托管后全额转出。
      entry("REQUESTER:requester-1", `SECURED:${acceptedJobId}`, 14_000, acceptedJobId),
      entry(`SECURED:${acceptedJobId}`, "PAYABLE:worker-1", 14_000, acceptedJobId, NOW, "Acceptance"),
    ];
    const acceptedWithVariation = assignments[1]!;
    acceptedWithVariation.variations = [approvedVariation(2_000)];
    const jobs = [job(callOutJobId), job(acceptedJobId)];

    const rows = workerAssignmentFunds(
      "worker-1",
      assignments,
      ledgerEntries,
      [],
      [],
      jobs,
    );
    // withdrawn 的 Call-out 行也按待打款计入。
    expect(rows.map((row) => [row.status, row.amount])).toEqual([
      ["payable", 2_000],
      ["payable", 14_000],
    ]);
    expect(
      rows
        .filter((row) => row.status === "payable")
        .reduce((sum, row) => sum + row.amount, 0),
    ).toBe(workerEarnings("worker-1", assignments, ledgerEntries, [], []).payable);
  });
});

// workerCallOutFeeOnJob（#3027）：本人这一单实拿的 Call-out Fee，按账本
// 实付求和（memo 精确 "Call-out Fee" 的本人 PAYABLE 分录）。收入页
//（#2811 的 breakdown 分项）与 Assignment 详情页（#3027 的取消行）共用，
// 三个维度（workerId / jobId / memo）都不匹配的不算。
describe("workerCallOutFeeOnJob", () => {
  const callOut = entry("SECURED:job-1", "PAYABLE:worker-1", 4_000, "job-1", NOW, "Call-out Fee");

  it("本人这一单的 Call-out Fee 分录之和", () => {
    const ledger = [
      entry("REQUESTER:requester-1", "SECURED:job-1", 12_000, "job-1", NOW, "Secured Amount"),
      callOut,
    ];
    expect(workerCallOutFeeOnJob("worker-1", "job-1", ledger)).toBe(4_000);
  });

  it("同 worker 同 jobId 的多条 Call-out Fee 相加；分录是唯一事实，不按费率重算", () => {
    const ledger = [
      callOut,
      entry("SECURED:job-1", "PAYABLE:worker-1", 1_500, "job-1", NOW, "Call-out Fee"),
    ];
    expect(workerCallOutFeeOnJob("worker-1", "job-1", ledger)).toBe(5_500);
  });

  it("别的 Worker 的 Call-out Fee（同 jobId）不算", () => {
    const ledger = [
      callOut,
      entry("SECURED:job-1", "PAYABLE:worker-2", 4_000, "job-1", NOW, "Call-out Fee"),
    ];
    expect(workerCallOutFeeOnJob("worker-1", "job-1", ledger)).toBe(4_000);
    expect(workerCallOutFeeOnJob("worker-2", "job-1", ledger)).toBe(4_000);
  });

  it("别的 jobId 的 Call-out Fee 不算", () => {
    const ledger = [
      callOut,
      entry("SECURED:job-2", "PAYABLE:worker-1", 8_000, "job-2", NOW, "Call-out Fee"),
    ];
    expect(workerCallOutFeeOnJob("worker-1", "job-1", ledger)).toBe(4_000);
    expect(workerCallOutFeeOnJob("worker-1", "job-2", ledger)).toBe(8_000);
  });

  it("memo 不精确等于 Call-out Fee 的不算（含没进 PAYABLE 的 SECURED 托管）", () => {
    const ledger = [
      callOut,
      entry("SECURED:job-1", "PAYABLE:worker-1", 9_000, "job-1", NOW, "Acceptance"),
      entry("SECURED:job-1", "PAYABLE:worker-1", 4_000, "job-1", NOW, "Call-out Fee (reversal)"),
    ];
    expect(workerCallOutFeeOnJob("worker-1", "job-1", ledger)).toBe(4_000);
  });

  it("没有分录（只 Grab 未签到被取消）：0", () => {
    expect(workerCallOutFeeOnJob("worker-1", "job-1", [])).toBe(0);
    expect(
      workerCallOutFeeOnJob("worker-1", "job-1", [
        entry("REQUESTER:requester-1", "SECURED:job-1", 12_000, "job-1", NOW, "Secured Amount"),
      ]),
    ).toBe(0);
  });
});
