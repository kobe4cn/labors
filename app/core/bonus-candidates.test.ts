// Bonus 候选名单纯函数的用例（#2818，UAT 第四轮 Q5）：5 条默认条件每条
// 一个「只违反这一条就被排除」的用例，外加月份边界（NZ 本地 11-30 23:30
// 算 11 月、12-01 00:10 算 12 月，跨夏令时）与「No-show 误判成立后不再
// 排除」「拆分裁决不排除」。月份一律按 Pacific/Auckland 本地日判断。
import { describe, expect, it } from "vitest";

import {
  bonusCandidateWorkerIds,
  bonusCandidatesFor,
  bonusMonthOptions,
  defaultBonusMonth,
  monthKeyOf,
  parseBonusMonth,
  type BonusCandidatesBaseInput,
  type BonusWorkerInput,
} from "./bonus-candidates";
import { DEFAULT_TIER_RULES } from "./tier";
import type { DisputeRecord } from "./dispute";
import type { LedgerEntry } from "./ledger";
import type { ReliabilityAssessment } from "./reliability";
import type {
  Assignment,
  Job,
  WorkerTierStats,
} from "./ports";
import type { WorkerTierInput } from "./ports/worker-profile";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

// NZ 2026-12-15 14:00（NZDT，UTC+13）：当月是 2026-12，往前 12 个月是
// 2025-12。
const NOW = new Date("2026-12-15T01:00:00.000Z");
const MONTH = "2026-12";
const PREV_MONTH = "2026-11";

/** 月份内的任意时刻（12 月中旬，避开边界）。 */
const IN_MONTH = new Date("2026-12-10T03:00:00.000Z");
const IN_PREV_MONTH = new Date("2026-11-10T03:00:00.000Z");

/** 最小可用的 Job：只填类型必填字段。 */
function job(overrides: Partial<Job> & Pick<Job, "id" | "price">): Job {
  return {
    requesterId: "requester-1",
    title: "Job",
    description: { text: "d", lang: "en" },
    timeWindow: { start: IN_MONTH, end: IN_MONTH },
    // 名单只读 job.price，状态给一个合法值即可。
    status: "grabbed",
    publishedAt: IN_MONTH,
    ...overrides,
  };
}

/** 最小可用的 Assignment：默认已验收且验收时刻在当月。 */
function assignment(
  overrides: Partial<Assignment> &
    Pick<Assignment, "id" | "jobId" | "workerId"> &
    Partial<Pick<Assignment, "acceptedAt" | "status">>,
): Assignment {
  return {
    requesterId: "requester-1",
    status: overrides.status ?? "accepted",
    grabbedAt: IN_MONTH,
    variations: [],
    rejections: [],
    acceptedAt: overrides.acceptedAt ?? IN_MONTH,
    ...overrides,
  };
}

/** 账本分录的捷径：默认转入 FEE（收 Service Fee）。 */
function entry(
  overrides: Partial<Pick<LedgerEntry, "id" | "at" | "from" | "to" | "amount" | "jobId">>,
): LedgerEntry {
  return {
    id: overrides.id ?? `entry-${Math.random()}`,
    at: IN_MONTH,
    from: "SECURED:job",
    to: "FEE",
    amount: 100,
    memo: "Service Fee",
    ...overrides,
  };
}

/** 最小可用的 DisputeRecord：默认无裁决。 */
function dispute(
  overrides: Partial<Pick<DisputeRecord, "assignmentId" | "jobId" | "kind" | "noShowVerdict" | "verdictKind" | "confirmedAt" | "submittedAt" | "workerBps">>,
): DisputeRecord {
  return {
    assignmentId: "assignment-1",
    jobId: "job-1",
    photoRefs: [],
    ...overrides,
  };
}

function worker(
  id: string,
  displayName = id,
  ban: BonusWorkerInput["ban"] = null,
): BonusWorkerInput {
  return { id, displayName, ban };
}

const activeBan = {
  reason: "test",
  expiresAt: null,
  bannedAt: IN_MONTH,
  operatorId: "operator-1",
};

function tierInput(
  userId: string,
  stats: WorkerTierStats,
  credentials: WorkerTierInput["credentials"] = [],
): WorkerTierInput {
  return { userId, stats, credentials };
}

/** Reliability 读数的捷径：只带分数与 grabBlock。 */
function assessment(
  score: number,
  grabBlock?: ReliabilityAssessment["grabBlock"],
): ReliabilityAssessment {
  return { score, factors: [], grabBlock };
}

/**
 * 基准场景：w-main（2 单、skilled）与 w-other（1 单、零统计）都通过全部
 * 条件。测试里用「改一个字段」造变体，返回可变视图（readonly 是给生产
 * 代码的约定，测试的直接量赋值不受它约束；可变视图对只读入参照样可赋）。
 */
type MutableBase = {
  -readonly [K in keyof BonusCandidatesBaseInput]: BonusCandidatesBaseInput[K];
};
function base(): MutableBase {
  return {
    month: MONTH,
    now: NOW,
    assignments: [
      assignment({ id: "a-main-1", jobId: "j-a", workerId: "w-main" }),
      assignment({ id: "a-main-2", jobId: "j-b", workerId: "w-main" }),
      assignment({ id: "a-other-1", jobId: "j-c", workerId: "w-other" }),
    ],
    jobs: [
      job({ id: "j-a", price: 10_000 }),
      job({ id: "j-b", price: 5_000 }),
      job({ id: "j-c", price: 8_000 }),
    ],
    ledgerEntries: [
      // j-a 的 FEE 净入账 = 转入 800 − 转出 100 = 700；转出按任意去向减。
      entry({ id: "e-1", from: "SECURED:j-a", to: "FEE", amount: 800, jobId: "j-a" }),
      entry({ id: "e-2", from: "FEE", to: "REQUESTER:requester-1", amount: 100, jobId: "j-a" }),
      entry({ id: "e-3", from: "SECURED:j-b", to: "FEE", amount: 250, jobId: "j-b" }),
      // j-c 收 123：刻意不与 8_000 的任何费率成比例，锁「不按费率重算」。
      entry({ id: "e-4", from: "SECURED:j-c", to: "FEE", amount: 123, jobId: "j-c" }),
      // 别的 Job 的 Service Fee 不许漏进合计。
      entry({ id: "e-5", from: "SECURED:j-x", to: "FEE", amount: 999, jobId: "j-x" }),
    ],
    disputes: [],
    workers: [worker("w-main", "Main"), worker("w-other", "Other")],
    tierInputs: [
      tierInput("w-main", {
        completedJobs: 30,
        averageRating: 4.2,
        ratingCount: 12,
      }),
    ],
    tierRules: DEFAULT_TIER_RULES,
  };
}

/** 给 base 里的全部 Worker 配上满分 Reliability，跑 bonusCandidatesFor。 */
function forAll(baseInput: BonusCandidatesBaseInput): ReturnType<typeof bonusCandidatesFor> {
  const reliabilities = new Map(
    baseInput.workers.map((w) => [w.id, assessment(100)]),
  );
  return bonusCandidatesFor({ ...baseInput, reliabilities });
}

describe("monthKeyOf（NZ 本地月份键）", () => {
  it("11-30 23:30（NZ 本地）算 11 月：UTC 日期还是 11-30", () => {
    expect(monthKeyOf(new Date("2026-11-30T10:30:00.000Z"))).toBe("2026-11");
  });

  it("12-01 00:10（NZ 本地）算 12 月：UTC 日期还是 11-30，不用 UTC 月份", () => {
    expect(monthKeyOf(new Date("2026-11-30T11:10:00.000Z"))).toBe("2026-12");
  });

  it("跨夏令时开始（9 月底 NZST→NZDT）：UTC 9-30 晚上已是本地 10 月", () => {
    // 2026-09-27 起 NZDT（UTC+13）：UTC 9-30 11:30 = 本地 10-01 00:30。
    expect(monthKeyOf(new Date("2026-09-30T11:30:00.000Z"))).toBe("2026-10");
    expect(monthKeyOf(new Date("2026-09-30T10:30:00.000Z"))).toBe("2026-09");
  });

  it("跨夏令时结束（4 月初 NZDT→NZST）：UTC 4-3 下午已是本地 4 月", () => {
    // 2027-04-04 03:00 起 NZST：UTC 4-3 13:10 = 本地 4-4 02:10（NZDT）。
    expect(monthKeyOf(new Date("2027-04-03T13:10:00.000Z"))).toBe("2027-04");
    expect(monthKeyOf(new Date("2027-03-31T10:30:00.000Z"))).toBe("2027-03");
  });
});

describe("parseBonusMonth", () => {
  it("当月（NZ 本地）合法", () => {
    expect(parseBonusMonth("2026-12", NOW)).toBe("2026-12");
  });

  it("往前 12 个月（含当月共 13 个）合法：2025-12", () => {
    expect(parseBonusMonth("2025-12", NOW)).toBe("2025-12");
  });

  it("往前 13 个月超出范围：2025-11 返回 null", () => {
    expect(parseBonusMonth("2025-11", NOW)).toBeNull();
  });

  it("未来的月份返回 null", () => {
    expect(parseBonusMonth("2027-01", NOW)).toBeNull();
  });

  it("格式对但月份不在 01–12：2026-00、2026-13 返回 null", () => {
    expect(parseBonusMonth("2026-00", NOW)).toBeNull();
    expect(parseBonusMonth("2026-13", NOW)).toBeNull();
  });

  it.each([...allMaliciousStrings, ...fullWidthDigits])(
    "恶意字符串（$label）：返回 null",
    ({ value }) => {
      expect(parseBonusMonth(value, NOW)).toBeNull();
    },
  );

  it.each(nonStrings)("$label：返回 null，不抛 TypeError", ({ value }) => {
    expect(parseBonusMonth(value, NOW)).toBeNull();
  });
});

describe("defaultBonusMonth（NZ 本地上一个自然月）", () => {
  it("12 月的默认是 11 月", () => {
    expect(defaultBonusMonth(NOW)).toBe(PREV_MONTH);
  });

  it("1 月回到上一年 12 月", () => {
    expect(defaultBonusMonth(new Date("2027-01-10T02:00:00.000Z"))).toBe(
      "2026-12",
    );
  });

  it("NZ 本地刚进 1 月（UTC 还是 12-31）时默认是 12 月", () => {
    // UTC 2026-12-31 12:30 = NZ 2027-01-01 01:30。
    expect(defaultBonusMonth(new Date("2026-12-31T12:30:00.000Z"))).toBe(
      "2026-12",
    );
  });
});

describe("bonusMonthOptions（名单页月份下拉的选项）", () => {
  it("共 13 项：当月和往前 12 个月，新的在前", () => {
    expect(bonusMonthOptions(NOW)).toEqual([
      "2026-12",
      "2026-11",
      "2026-10",
      "2026-09",
      "2026-08",
      "2026-07",
      "2026-06",
      "2026-05",
      "2026-04",
      "2026-03",
      "2026-02",
      "2026-01",
      "2025-12",
    ]);
  });

  it("第 0 项是当月（monthKeyOf 的口径，NZ 本地）", () => {
    expect(bonusMonthOptions(NOW)[0]).toBe(monthKeyOf(NOW));
  });

  it("每一项都能过 parseBonusMonth（与可选范围一致）", () => {
    for (const option of bonusMonthOptions(NOW)) {
      expect(parseBonusMonth(option, NOW)).toBe(option);
    }
  });

  it("跨年正确：1 月的选项回到上一年 12 月", () => {
    // NZ 2027-01-10：当月 2027-01，最早一项 2025-12。
    const options = bonusMonthOptions(new Date("2026-12-31T12:30:00.000Z"));
    expect(options).toHaveLength(13);
    expect(options[0]).toBe("2027-01");
    expect(options[1]).toBe("2026-12");
    expect(options[12]).toBe("2026-01");
  });
});

describe("bonusCandidatesFor（5 条默认条件筛选与合计）", () => {
  it("基准：两行的完成单数、Job 价格合计、Service Fee 合计、Tier 与合计行都正确", () => {
    const { rows, totals } = forAll(base());

    expect(rows).toHaveLength(2);
    // 完成单数降序：w-main（2 单）在前。
    expect(rows[0]).toEqual({
      workerId: "w-main",
      displayName: "Main",
      tier: "skilled",
      reliabilityScore: 100,
      completedCount: 2,
      jobPriceTotal: 15_000,
      serviceFeeTotal: 950, // 700 + 250
    });
    expect(rows[1]).toEqual({
      workerId: "w-other",
      displayName: "Other",
      tier: "newcomer",
      reliabilityScore: 100,
      completedCount: 1,
      jobPriceTotal: 8_000,
      serviceFeeTotal: 123,
    });
    expect(totals).toEqual({
      workers: 2,
      completedCount: 3,
      jobPriceTotal: 23_000,
      serviceFeeTotal: 1_073, // 别的 Job 的 999 不计入
    });
  });

  it("同完成单数按显示名升序", () => {
    const input = base();
    input.workers = [
      worker("w-b", "Bravo"),
      worker("w-a", "Alpha"),
    ];
    input.assignments = [
      assignment({ id: "a-b", jobId: "j-a", workerId: "w-b" }),
      assignment({ id: "a-a", jobId: "j-b", workerId: "w-a" }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.displayName)).toEqual(["Alpha", "Bravo"]);
  });

  it("Tier 按 Tier 输入判档：certified 要有效 Credential，过期降到 senior", () => {
    const input = base();
    input.workers = [worker("w-top", "Top")];
    input.assignments = [
      assignment({ id: "a-top", jobId: "j-a", workerId: "w-top" }),
    ];
    input.tierInputs = [
      tierInput(
        "w-top",
        { completedJobs: 50, averageRating: 4.6, ratingCount: 20 },
        [
          {
            id: "cred-1",
            workerId: "w-top",
            typeId: "type-1",
            licenceNumber: "L-1",
            photoRef: "photo/1",
            status: "verified",
            expiresAt: new Date("2027-06-01T00:00:00.000Z"),
            submittedAt: IN_MONTH,
          },
        ],
      ),
    ];
    const { rows } = forAll(input);
    expect(rows[0]?.tier).toBe("certified");

    const expired = structuredClone(input);
    expired.now = new Date("2027-07-01T00:00:00.000Z");
    const { rows: expiredRows } = forAll(expired);
    expect(expiredRows[0]?.tier).toBe("senior");
  });

  it("条件 1 只违反这一条：当月没有完成单（验收在上个月）就被排除", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c1", "C1")];
    input.assignments = [
      ...input.assignments,
      assignment({
        id: "a-c1",
        jobId: "j-a",
        workerId: "w-c1",
        acceptedAt: IN_PREV_MONTH,
      }),
    ];
    const { rows, totals } = forAll(input);
    expect(rows.map((row) => row.workerId)).not.toContain("w-c1");
    expect(totals.workers).toBe(2);
  });

  it("条件 2 只违反这一条：当月判了 No-show 就被排除", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c2", "C2")];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c2", jobId: "j-a", workerId: "w-c2" }),
      assignment({
        id: "a-c2-noshow",
        jobId: "j-b",
        workerId: "w-c2",
        status: "withdrawn",
        acceptedAt: undefined,
        noShowAt: IN_MONTH,
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).not.toContain("w-c2");
  });

  it("条件 2 的例外：No-show 误判成立（noShowOverturned）后不再排除", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c2b", "C2B")];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c2b", jobId: "j-a", workerId: "w-c2b" }),
      assignment({
        id: "a-c2b-noshow",
        jobId: "j-b",
        workerId: "w-c2b",
        status: "withdrawn",
        acceptedAt: undefined,
        noShowAt: IN_MONTH,
      }),
    ];
    input.disputes = [
      ...input.disputes,
      dispute({
        assignmentId: "a-c2b-noshow",
        jobId: "j-b",
        kind: "noShow",
        noShowVerdict: "noShowOverturned",
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).toContain("w-c2b");
  });

  it("条件 2 的窄读来源：overturnedNoShowAssignmentIds 集合与扫 disputes 的集合取并集（#3620）", () => {
    const input = base();
    input.workers = [
      ...input.workers,
      worker("w-c2n", "C2N"),
      worker("w-c2s", "C2S"),
    ];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c2n", jobId: "j-a", workerId: "w-c2n" }),
      assignment({
        id: "a-c2n-noshow",
        jobId: "j-b",
        workerId: "w-c2n",
        status: "withdrawn",
        acceptedAt: undefined,
        noShowAt: IN_MONTH,
      }),
      assignment({ id: "a-c2s", jobId: "j-a", workerId: "w-c2s" }),
      assignment({
        id: "a-c2s-noshow",
        jobId: "j-b",
        workerId: "w-c2s",
        status: "withdrawn",
        acceptedAt: undefined,
        noShowAt: IN_MONTH,
      }),
    ];
    // 生产窄读（listFinanceConfirmedRefundsBetween，#3620）不带 noShow
    // 裁定：disputes 里扫不到误判成立的记录，撤销集合只能由
    // overturnedNoShowAssignmentIds 窄读方法给出。
    input.overturnedNoShowAssignmentIds = new Set(["a-c2n-noshow"]);

    // 对照：w-main 不受影响，rows 不是空的。
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).toContain("w-main");
    // 集合里的撤销算数：w-c2n 照常进名单。
    expect(rows.map((row) => row.workerId)).toContain("w-c2n");
    // 集合外的当月 No-show 照常排除（不是集合一给就全放行）。
    expect(rows.map((row) => row.workerId)).not.toContain("w-c2s");
  });

  it("条件 2 只看当月：No-show 在上个月不排除", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c2p", "C2P")];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c2p", jobId: "j-a", workerId: "w-c2p" }),
      assignment({
        id: "a-c2p-noshow",
        jobId: "j-b",
        workerId: "w-c2p",
        status: "withdrawn",
        acceptedAt: undefined,
        noShowAt: IN_PREV_MONTH,
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).toContain("w-c2p");
  });

  it("条件 3 只违反这一条：当月有 Abandonment（开工后放弃，任何档位）就被排除", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c3", "C3")];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c3", jobId: "j-a", workerId: "w-c3" }),
      assignment({
        id: "a-c3-abandoned",
        jobId: "j-b",
        workerId: "w-c3",
        status: "withdrawn",
        acceptedAt: undefined,
        abandonedAt: IN_MONTH,
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).not.toContain("w-c3");
  });

  it("条件 3 只看当月：Abandonment 在上个月不排除", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c3p", "C3P")];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c3p", jobId: "j-a", workerId: "w-c3p" }),
      assignment({
        id: "a-c3p-abandoned",
        jobId: "j-b",
        workerId: "w-c3p",
        status: "withdrawn",
        acceptedAt: undefined,
        abandonedAt: IN_PREV_MONTH,
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).toContain("w-c3p");
  });

  it("条件 4 只违反这一条：Acceptance 阶段 Dispute 全退 Requester 且当月确认就被排除", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c4", "C4")];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c4", jobId: "j-a", workerId: "w-c4" }),
    ];
    input.disputes = [
      ...input.disputes,
      dispute({
        assignmentId: "a-c4",
        jobId: "j-a",
        verdictKind: "refundRequester",
        submittedAt: IN_MONTH,
        confirmedAt: IN_MONTH,
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).not.toContain("w-c4");
  });

  it("条件 4 的例外：按比例拆分（split）的裁决不排除", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c4s", "C4S")];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c4s", jobId: "j-a", workerId: "w-c4s" }),
    ];
    input.disputes = [
      ...input.disputes,
      dispute({
        assignmentId: "a-c4s",
        jobId: "j-a",
        verdictKind: "split",
        workerBps: 5_000,
        submittedAt: IN_MONTH,
        confirmedAt: IN_MONTH,
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).toContain("w-c4s");
  });

  it("条件 4 只看确认时刻：全退在上个月确认、或提交了还没确认（confirmedAt 为空）都不排除", () => {
    const input = base();
    input.workers = [
      ...input.workers,
      worker("w-c4p", "C4P"),
      worker("w-c4u", "C4U"),
    ];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c4p", jobId: "j-a", workerId: "w-c4p" }),
      assignment({ id: "a-c4u", jobId: "j-b", workerId: "w-c4u" }),
    ];
    input.disputes = [
      ...input.disputes,
      dispute({
        assignmentId: "a-c4p",
        jobId: "j-a",
        verdictKind: "refundRequester",
        confirmedAt: IN_PREV_MONTH,
      }),
      dispute({
        assignmentId: "a-c4u",
        jobId: "j-b",
        verdictKind: "refundRequester",
        submittedAt: IN_MONTH,
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).toEqual(
      expect.arrayContaining(["w-c4p", "w-c4u"]),
    );
  });

  it("条件 4 的质保期一半：当月 GUARANTEE → REQUESTER:* 的赔付就排除该 Job 的 Worker", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c4g", "C4G")];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c4g", jobId: "j-g", workerId: "w-c4g", acceptedAt: IN_PREV_MONTH }),
    ];
    input.jobs = [...input.jobs, job({ id: "j-g", price: 6_000 })];
    input.ledgerEntries = [
      ...input.ledgerEntries,
      entry({
        id: "e-g",
        at: IN_MONTH,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        amount: 6_000,
        jobId: "j-g",
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).not.toContain("w-c4g");
  });

  it("条件 4 的质保期例外：GUARANTEE → PAYABLE:* 是另派返修费，不排除；赔付在上个月也不排除", () => {
    const input = base();
    input.workers = [
      ...input.workers,
      worker("w-c4r", "C4R"),
      worker("w-c4gp", "C4GP"),
    ];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c4r", jobId: "j-a", workerId: "w-c4r" }),
      assignment({ id: "a-c4gp", jobId: "j-g", workerId: "w-c4gp" }),
    ];
    input.jobs = [...input.jobs, job({ id: "j-g", price: 6_000 })];
    input.ledgerEntries = [
      ...input.ledgerEntries,
      // 另派返修费：GUARANTEE 出、PAYABLE 进，不针对 Requester。
      entry({
        id: "e-r",
        at: IN_MONTH,
        from: "GUARANTEE",
        to: "PAYABLE:w-c4r",
        amount: 1_000,
        jobId: "j-a",
      }),
      // 质保赔付但在上个月出账。
      entry({
        id: "e-gp",
        at: IN_PREV_MONTH,
        from: "GUARANTEE",
        to: "REQUESTER:requester-1",
        amount: 6_000,
        jobId: "j-g",
      }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).toEqual(
      expect.arrayContaining(["w-c4r", "w-c4gp"]),
    );
  });

  it("条件 5 之一：生效中的 Ban 排除", () => {
    const input = base();
    input.workers = [
      ...input.workers,
      worker("w-c5", "C5", activeBan),
    ];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c5", jobId: "j-a", workerId: "w-c5" }),
    ];
    const { rows } = forAll(input);
    expect(rows.map((row) => row.workerId)).not.toContain("w-c5");
  });

  it("条件 5 之一：停接单期间（grabBlock === suspended）排除", () => {
    const input = base();
    input.workers = [...input.workers, worker("w-c5s", "C5S")];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-c5s", jobId: "j-a", workerId: "w-c5s" }),
    ];
    const reliabilities = new Map([
      ["w-main", assessment(100)],
      ["w-other", assessment(100)],
      ["w-c5s", assessment(85, "suspended")],
    ]);
    const { rows } = bonusCandidatesFor({ ...input, reliabilities });
    expect(rows.map((row) => row.workerId)).not.toContain("w-c5s");
  });

  it("分数低（reliabilityLow）不排除，分数照常展示；读不到 Reliability 的候选保守排除", () => {
    const input = base();
    input.workers = [
      ...input.workers,
      worker("w-low", "Low"),
      worker("w-missing", "Missing"),
    ];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-low", jobId: "j-a", workerId: "w-low" }),
      assignment({ id: "a-missing", jobId: "j-b", workerId: "w-missing" }),
    ];
    const reliabilities = new Map([
      ["w-main", assessment(100)],
      ["w-other", assessment(100)],
      ["w-low", assessment(40, "reliabilityLow")],
      // w-missing 故意不配。
    ]);
    const { rows } = bonusCandidatesFor({ ...input, reliabilities });
    const low = rows.find((row) => row.workerId === "w-low");
    expect(low).toMatchObject({ reliabilityScore: 40 });
    expect(rows.map((row) => row.workerId)).not.toContain("w-missing");
  });

  it("月份边界：NZ 本地 11-30 23:30 的验收算 11 月，12-01 00:10 算 12 月", () => {
    const input = base();
    input.workers = [worker("w-nov", "Nov"), worker("w-dec", "Dec")];
    input.assignments = [
      // UTC 11-30 10:30 = NZ 11-30 23:30 → 11 月。
      assignment({
        id: "a-nov",
        jobId: "j-a",
        workerId: "w-nov",
        acceptedAt: new Date("2026-11-30T10:30:00.000Z"),
      }),
      // UTC 11-30 11:10 = NZ 12-01 00:10 → 12 月。
      assignment({
        id: "a-dec",
        jobId: "j-b",
        workerId: "w-dec",
        acceptedAt: new Date("2026-11-30T11:10:00.000Z"),
      }),
    ];

    const november = bonusCandidatesFor({
      ...input,
      month: "2026-11",
      reliabilities: new Map([
        ["w-nov", assessment(100)],
        ["w-dec", assessment(100)],
      ]),
    });
    expect(november.rows.map((row) => row.workerId)).toEqual(["w-nov"]);

    const december = bonusCandidatesFor({
      ...input,
      month: "2026-12",
      reliabilities: new Map([
        ["w-nov", assessment(100)],
        ["w-dec", assessment(100)],
      ]),
    });
    expect(december.rows.map((row) => row.workerId)).toEqual(["w-dec"]);
  });
});

describe("bonusCandidateWorkerIds（服务端预取 Reliability 的候选集合）", () => {
  it("返回通过条件 1–4 且未 Ban 的 id；停接单（条件 5）在这里不排除", () => {
    const input = base();
    input.workers = [
      ...input.workers,
      worker("w-banned", "Banned", activeBan),
      worker("w-noshow", "NoShow"),
      worker("w-susp", "Susp"),
    ];
    input.assignments = [
      ...input.assignments,
      assignment({ id: "a-banned", jobId: "j-a", workerId: "w-banned" }),
      assignment({ id: "a-susp", jobId: "j-a", workerId: "w-susp" }),
      assignment({ id: "a-noshow", jobId: "j-a", workerId: "w-noshow" }),
      assignment({
        id: "a-noshow-2",
        jobId: "j-b",
        workerId: "w-noshow",
        status: "withdrawn",
        acceptedAt: undefined,
        noShowAt: IN_MONTH,
      }),
    ];
    const ids = bonusCandidateWorkerIds(input);
    expect(ids).toEqual(expect.arrayContaining(["w-main", "w-other", "w-susp"]));
    expect(ids).not.toContain("w-banned");
    expect(ids).not.toContain("w-noshow");
  });
});

describe("parseBonusMonth × 恶意输入类别的单独接线", () => {
  // allMaliciousStrings 已在 parseBonusMonth 的 describe 里整组接过；
  // 这里按类别各留一条显式用例（空串、控制字符、反斜杠、近形字符），
  // 便于失败时按类别定位。
  it.each([
    ...emptyAndLong.slice(0, 2),
    ...controlChars.slice(0, 2),
    ...slashBackslash.slice(0, 2),
    ...nonAsciiLookalikes.slice(0, 2),
    ...protocolAndAt.slice(0, 2),
  ])("$label：返回 null", ({ value }) => {
    expect(parseBonusMonth(value, NOW)).toBeNull();
  });
});
