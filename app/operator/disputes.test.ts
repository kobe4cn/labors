// app/operator/disputes.ts 的行拼装规则（#1210，Dispute 7a/10）：列出
// 待处理的两类——disputed 且未结案（没有记录，或记录的 resolvedAt 为
// 空）、有 Rework 裁决还没结案（reworkOrderedAt 有值，resolvedAt 与
// acceptedAt 都为空、状态不是 withdrawn）。已结案的不列：资金类裁决经
// 财务确认后 Assignment 仍停在 disputed、只有 resolvedAt 有值。标题取
// 不到时回落 jobId。listDisputeRows 用计数替身测查库次数固定；质保期
// Dispute 并进同一张列表（#2027，#432 决定 2A）：Acceptance 行在前、
// 质保行在后，「已结案不列」用真 InMemory 存储测（替身绕过了过滤就不
// 算覆盖）。
import { describe, expect, it } from "vitest";

import type { DisputeRecord } from "../core/dispute";
import type { Assignment, AssignmentStatus } from "../core/ports";
import {
  InMemoryWarrantyClaimStore,
  type NewWarrantyDispute,
  type WarrantyClaim,
} from "../core/warranty-claim";
import { disputeOrigin, listDisputeRows, selectDisputeRows } from "./disputes";

/** 造一条最简 Assignment；未给的字段不出现（与存储读回一致）。 */
function assignment(
  id: string,
  overrides: Partial<Assignment> = {},
): Assignment {
  return {
    id,
    jobId: `job-${id}`,
    workerId: "worker-1",
    requesterId: "requester-1",
    status: "disputed",
    grabbedAt: new Date("2026-12-01T00:00:00Z"),
    variations: [],
    rejections: [],
    ...overrides,
  };
}

/** 造一条最简 Dispute 记录（ensure 惰性新建的形状）。 */
function record(
  assignmentId: string,
  overrides: Partial<DisputeRecord> = {},
): DisputeRecord {
  return {
    assignmentId,
    jobId: `job-${assignmentId}`,
    photoRefs: [],
    ...overrides,
  };
}

/** 造一条打回记录（只有条数参与来源判断）。 */
function rejection(at: string): Assignment["rejections"][number] {
  return {
    reason: { text: "Not finished.", lang: "en" },
    photoRefs: [],
    rejectedAt: new Date(at),
    evidencePhotoRefs: [],
  };
}

const TWO_REJECTIONS = [
  rejection("2026-12-02T00:00:00Z"),
  rejection("2026-12-03T00:00:00Z"),
];
const ONE_REJECTION = [rejection("2026-12-02T00:00:00Z")];

const RESOLVED = new Date("2026-12-10T00:00:00Z");
const REWORKED = new Date("2026-12-09T00:00:00Z");
const RAISED = new Date("2026-12-05T00:00:00Z");

describe("selectDisputeRows：在列表里的三种", () => {
  it("disputed 且没有 Dispute 记录（第二次打回自动进 disputed）", () => {
    const rows = selectDisputeRows(
      [assignment("asg-1", { rejections: TWO_REJECTIONS })],
      [],
      new Map(),
    );

    expect(rows).toEqual([
      {
        phase: "acceptance",
        assignmentId: "asg-1",
        jobId: "job-asg-1",
        title: "job-asg-1",
        status: "disputed",
        origin: "twoRejections",
      },
    ]);
  });

  it("disputed 且有记录但 resolvedAt 为空（已提交裁决、待财务确认）", () => {
    const rows = selectDisputeRows(
      [assignment("asg-1")],
      [record("asg-1", { verdictKind: "refundRequester" })],
      new Map(),
    );

    expect(rows.map((row) => row.assignmentId)).toEqual(["asg-1"]);
  });

  it("Rework 后未结案：rejected 等返工、evidenceSubmitted 等验收、escalate 回到 disputed 都列出", () => {
    const rows = selectDisputeRows(
      [
        assignment("asg-rejected", { status: "rejected" }),
        assignment("asg-evidence", { status: "evidenceSubmitted" }),
        assignment("asg-escalated"),
      ],
      [
        record("asg-rejected", { reworkOrderedAt: REWORKED }),
        record("asg-evidence", { reworkOrderedAt: REWORKED }),
        record("asg-escalated", { reworkOrderedAt: REWORKED }),
      ],
      new Map(),
    );

    // 三种状态各一行，顺序跟 assignments 一致。
    expect(rows.map((row) => [row.assignmentId, row.status])).toEqual([
      ["asg-rejected", "rejected"],
      ["asg-evidence", "evidenceSubmitted"],
      ["asg-escalated", "disputed"],
    ]);
  });

  it("escalate 回到 disputed（disputed + reworkOrderedAt 同时满足两条）：只出现一次", () => {
    const rows = selectDisputeRows(
      [assignment("asg-1")],
      [record("asg-1", { reworkOrderedAt: REWORKED })],
      new Map(),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]?.assignmentId).toBe("asg-1");
  });

  it("标题缺失时回落 jobId；有标题用 titles 里的", () => {
    const rows = selectDisputeRows(
      [assignment("asg-1", { jobId: "job-x" }), assignment("asg-2", { jobId: "job-y" })],
      [],
      new Map([["job-y", "Water-blast exterior walls"]]),
    );

    expect(rows.map((row) => [row.jobId, row.title])).toEqual([
      ["job-x", "job-x"],
      ["job-y", "Water-blast exterior walls"],
    ]);
  });
});

// No-show 申诉（#2559 的 disputes 行 kind = noShow）进队列（#2620）：
// 未裁定（noShowVerdict 为空）的列出、已裁定与 withdrawn 的 rejection
// 记录不列。判定 No-show 后 Assignment 是 withdrawn + noShowAt（D1），
// 不能因「withdrawn 不列」被挡在外面。
describe("selectDisputeRows：No-show 申诉（#2620）", () => {
  const NO_SHOW_AT = new Date("2026-12-08T00:00:00Z");
  const withdrawnNoShow = () =>
    assignment("asg-1", { status: "withdrawn", noShowAt: NO_SHOW_AT });

  it("kind = noShow 且 noShowVerdict 为空：列出，来源 noShow", () => {
    const rows = selectDisputeRows(
      [withdrawnNoShow()],
      [record("asg-1", { kind: "noShow" })],
      new Map(),
    );

    expect(rows).toEqual([
      {
        phase: "acceptance",
        assignmentId: "asg-1",
        jobId: "job-asg-1",
        title: "job-asg-1",
        status: "withdrawn",
        origin: "noShow",
      },
    ]);
  });

  it("已裁定（noShowVerdict 有值）：两种裁定都不列", () => {
    for (const verdict of ["noShowUpheld", "noShowOverturned"] as const) {
      const rows = selectDisputeRows(
        [withdrawnNoShow()],
        [record("asg-1", { kind: "noShow", noShowVerdict: verdict })],
        new Map(),
      );

      expect(rows, verdict).toEqual([]);
    }
  });

  it("withdrawn 的 rejection 记录（kind 缺省）：照旧不列", () => {
    const rows = selectDisputeRows(
      [assignment("asg-1", { status: "withdrawn" })],
      [record("asg-1")],
      new Map(),
    );

    expect(rows).toEqual([]);
  });

  it("disputeOrigin：kind = noShow 归 noShow，escalated 与两次打回都不算", () => {
    expect(
      disputeOrigin(withdrawnNoShow(), record("asg-1", { kind: "noShow" })),
    ).toBe("noShow");
    expect(
      disputeOrigin(
        assignment("asg-1", {
          status: "withdrawn",
          noShowAt: NO_SHOW_AT,
          rejections: TWO_REJECTIONS,
        }),
        record("asg-1", { kind: "noShow", escalatedAt: RESOLVED }),
      ),
    ).toBe("noShow");
  });
});

describe("disputeOrigin：Dispute 来源（#1351）", () => {
  it("escalatedAt 有值：Rework 后交终裁", () => {
    expect(
      disputeOrigin(
        assignment("asg-1", { rejections: TWO_REJECTIONS }),
        record("asg-1", {
          reworkOrderedAt: REWORKED,
          escalatedAt: RESOLVED,
          escalatedBy: "requester-1",
        }),
      ),
    ).toBe("escalated");
  });

  it("escalatedAt 有值但状态已不是 disputed（如结案前停在别的状态）：仍算交终裁", () => {
    expect(
      disputeOrigin(
        assignment("asg-1", { status: "evidenceSubmitted" }),
        record("asg-1", { reworkOrderedAt: REWORKED, escalatedAt: RESOLVED }),
      ),
    ).toBe("escalated");
  });

  it("老数据：disputed 且只有 reworkOrderedAt（没有 escalatedAt）也算交终裁", () => {
    expect(
      disputeOrigin(
        assignment("asg-1", { rejections: TWO_REJECTIONS }),
        record("asg-1", { reworkOrderedAt: REWORKED }),
      ),
    ).toBe("escalated");
  });

  it("Rework 已下达、还在返工（rejected / evidenceSubmitted）：不算交终裁，也不算两次打回", () => {
    for (const status of ["rejected", "evidenceSubmitted"] as const) {
      expect(
        disputeOrigin(
          assignment("asg-1", { status, rejections: TWO_REJECTIONS }),
          record("asg-1", { reworkOrderedAt: REWORKED }),
        ),
      ).toBe("other");
    }
  });

  it("两次打回、没有 Dispute 记录（seed-demo 的形状）：两次打回", () => {
    expect(
      disputeOrigin(
        assignment("asg-1", { rejections: TWO_REJECTIONS }),
        undefined,
      ),
    ).toBe("twoRejections");
  });

  it("两次打回、有空记录或已提交裁决但没有 Rework：两次打回", () => {
    expect(
      disputeOrigin(
        assignment("asg-1", { rejections: TWO_REJECTIONS }),
        record("asg-1", { verdictKind: "refundRequester" }),
      ),
    ).toBe("twoRejections");
  });

  it("Worker 发起（raisedBy 有值）：其他，即使打回条数 ≥ 2 也不算两次打回", () => {
    expect(
      disputeOrigin(
        assignment("asg-1", { rejections: ONE_REJECTION }),
        record("asg-1", { raisedBy: "worker-1" }),
      ),
    ).toBe("other");
    expect(
      disputeOrigin(
        assignment("asg-1", { rejections: TWO_REJECTIONS }),
        record("asg-1", { raisedBy: "worker-1" }),
      ),
    ).toBe("other");
  });

  it("一次打回后 48h 无人重交、自动转 Dispute（没有记录）：系统自动转入（#3327）", () => {
    expect(
      disputeOrigin(
        assignment("asg-1", { rejections: ONE_REJECTION }),
        undefined,
      ),
    ).toBe("autoAfterRejection");
  });

  it("selectDisputeRows 每行带上 origin，与 disputeOrigin 一致", () => {
    const rows = selectDisputeRows(
      [
        assignment("asg-esc"),
        assignment("asg-two", { rejections: TWO_REJECTIONS }),
        assignment("asg-worker", { rejections: ONE_REJECTION }),
        assignment("asg-auto", { rejections: ONE_REJECTION }),
      ],
      [
        record("asg-esc", { reworkOrderedAt: REWORKED, escalatedAt: RESOLVED }),
        record("asg-worker", { raisedBy: "worker-1" }),
      ],
      new Map(),
    );

    expect(rows.map((row) => [row.assignmentId, row.origin])).toEqual([
      ["asg-esc", "escalated"],
      ["asg-two", "twoRejections"],
      // Worker 自己发起的（raisedBy 有值）不算自动转入：其他。
      ["asg-worker", "other"],
      // 一次打回、没有记录：48h 到期规则自动转（#3327）。
      ["asg-auto", "autoAfterRejection"],
    ]);
  });
});

describe("selectDisputeRows：不在列表里的几种", () => {
  it("disputed 但 resolvedAt 有值：资金裁决已财务确认，结案", () => {
    const rows = selectDisputeRows(
      [assignment("asg-1")],
      [record("asg-1", { resolvedAt: RESOLVED })],
      new Map(),
    );

    expect(rows).toEqual([]);
  });

  it.each(
    [
      ["已 accepted（返工后 Requester 验收）", { status: "accepted" as AssignmentStatus, acceptedAt: RESOLVED }],
      ["withdrawn（免责退出）", { status: "withdrawn" as AssignmentStatus }],
    ],
  )("Rework 后%s：不列", (_label, overrides) => {
    const rows = selectDisputeRows(
      [assignment("asg-1", overrides)],
      [record("asg-1", { reworkOrderedAt: REWORKED })],
      new Map(),
    );

    expect(rows).toEqual([]);
  });

  // 防御性条件：Rework 裁决本身不写 resolvedAt，眼下到不了这个组合；
  // 但记录一旦结案（resolvedAt 有值），不论停在哪个状态都不该再列。
  it("Rework 后 resolvedAt 有值、状态不是 disputed：结案，不列", () => {
    const rows = selectDisputeRows(
      [assignment("asg-1", { status: "evidenceSubmitted" })],
      [record("asg-1", { reworkOrderedAt: REWORKED, resolvedAt: RESOLVED })],
      new Map(),
    );

    expect(rows).toEqual([]);
  });

  it("有记录但没 Rework、Assignment 也不是 disputed（ensure 建出的空记录）：不列", () => {
    const rows = selectDisputeRows(
      [assignment("asg-1", { status: "evidenceSubmitted" })],
      [record("asg-1")],
      new Map(),
    );

    expect(rows).toEqual([]);
  });

  it("没进 disputed 的普通 Assignment（rejected / accepted）也没有记录：不列", () => {
    const rows = selectDisputeRows(
      [
        assignment("asg-rejected", { status: "rejected" }),
        assignment("asg-accepted", { status: "accepted", acceptedAt: RESOLVED }),
      ],
      [],
      new Map(),
    );

    expect(rows).toEqual([]);
  });
});

/**
 * 计数替身：只数每个依赖被调几次。listAssignmentsByStatusOrIds 必须
 * 真的按状态 / id 过滤并记下参数——原样返回全部数据就测不出 ids 传错
 *（#3541）。fullTable 为 true 时模拟 #3541 之前的整表行为，只给语义
 * 等价用例做对照。
 */
function countingDeps(
  assignments: Assignment[],
  records: DisputeRecord[],
  openDisputes: NewWarrantyDispute[] = [],
  fullTable = false,
) {
  const calls = {
    listAssignmentsByStatusOrIds: 0,
    getJobTitles: 0,
    listAll: 0,
    listOpenDisputes: 0,
  };
  const titleIds: string[][] = [];
  const statusOrIdsQueries: Array<{
    statuses: AssignmentStatus[];
    ids: string[];
  }> = [];
  return {
    calls,
    titleIds,
    statusOrIdsQueries,
    repo: {
      async listAssignmentsByStatusOrIds(
        statuses: readonly AssignmentStatus[],
        ids: readonly string[],
      ) {
        calls.listAssignmentsByStatusOrIds += 1;
        statusOrIdsQueries.push({ statuses: [...statuses], ids: [...ids] });
        if (fullTable) {
          return assignments;
        }
        const wantedStatuses = new Set(statuses);
        const wantedIds = new Set(ids);
        return assignments.filter(
          (a) => wantedStatuses.has(a.status) || wantedIds.has(a.id),
        );
      },
      async getJobTitles(ids: readonly string[]) {
        calls.getJobTitles += 1;
        titleIds.push([...ids]);
        return new Map(ids.map((id) => [id, `title-${id}`]));
      },
    },
    disputes: {
      async listAll() {
        calls.listAll += 1;
        return records;
      },
    },
    warrantyClaims: {
      async listOpenDisputes() {
        calls.listOpenDisputes += 1;
        return openDisputes.map((dispute, index) => ({
          ...dispute,
          id: `dispute-${index}`,
        }));
      },
    },
  };
}

describe("listDisputeRows：查库次数固定", () => {
  const ASSIGNS = [
    assignment("asg-1"),
    assignment("asg-2", { status: "rejected" }),
    assignment("asg-3", { status: "evidenceSubmitted" }),
  ];

  it("listAssignmentsByStatusOrIds / listAll / listOpenDisputes 各 1 次、getJobTitles 1 次（两类行的标题并进同一次查询）", async () => {
    const { calls, titleIds, statusOrIdsQueries, repo, disputes, warrantyClaims } =
      countingDeps(
        ASSIGNS,
        [record("asg-1", { reworkOrderedAt: REWORKED })],
        [
          {
            claimId: "claim-1",
            assignmentId: "asg-w-1",
            jobId: "job-asg-1", // 与 Acceptance 行同一张 Job：去重后只查一次
            raisedBy: "requester-1",
            raisedAt: RAISED,
            statement: { text: "Still leaking", lang: "en" },
            photoRefs: [],
          },
          {
            claimId: "claim-2",
            assignmentId: "asg-w-2",
            jobId: "job-w-2",
            raisedBy: "requester-1",
            raisedAt: RAISED,
            statement: { text: "Broken again", lang: "en" },
            photoRefs: [],
          },
        ],
      );

    const rows = await listDisputeRows(repo, disputes, warrantyClaims);

    expect(calls).toEqual({
      listAssignmentsByStatusOrIds: 1,
      getJobTitles: 1,
      listAll: 1,
      listOpenDisputes: 1,
    });
    // 窄读（#3541）：disputed 的行加 Rework 未结案记录指向的 id；
    // asg-2 / asg-3 没有记录，只靠 disputed 状态命中不了也不需要
    expect(statusOrIdsQueries).toEqual([
      { statuses: ["disputed"], ids: ["asg-1"] },
    ]);
    // 只查选中行的标题：两类行的 jobId 去重合并（job-asg-1 只出现一次），
    // 没选中的 asg-2、asg-3 的 jobId 不在参数里。
    expect(titleIds).toEqual([["job-asg-1", "job-w-2"]]);
    // Acceptance 行在前（assignments 的顺序），质保行接在后面
    //（listOpenDisputes 的顺序）。
    expect(rows).toEqual([
      {
        phase: "acceptance",
        assignmentId: "asg-1",
        jobId: "job-asg-1",
        title: "title-job-asg-1",
        status: "disputed",
        origin: "escalated",
      },
      {
        phase: "warranty",
        claimId: "claim-1",
        jobId: "job-asg-1",
        title: "title-job-asg-1",
      },
      {
        phase: "warranty",
        claimId: "claim-2",
        jobId: "job-w-2",
        title: "title-job-w-2",
      },
    ]);
  });

  it("数据量变大：次数不变", async () => {
    const many = Array.from({ length: 50 }, (_, i) => assignment(`asg-${i}`));
    const records = many.map((a) => record(a.id));
    const manyDisputes = Array.from({ length: 30 }, (_, i) => ({
      claimId: `claim-${i}`,
      assignmentId: `asg-d-${i}`,
      jobId: `job-d-${i}`,
      raisedBy: "requester-1",
      raisedAt: RAISED,
      statement: { text: `Dispute ${i}`, lang: "en" },
      photoRefs: [],
    }));
    const { calls, repo, disputes, warrantyClaims } = countingDeps(
      [...ASSIGNS, ...many],
      records,
      manyDisputes,
    );

    await listDisputeRows(repo, disputes, warrantyClaims);

    expect(calls).toEqual({
      listAssignmentsByStatusOrIds: 1,
      getJobTitles: 1,
      listAll: 1,
      listOpenDisputes: 1,
    });
  });

  it("两类都没有待处理行时不调 getJobTitles", async () => {
    const { calls, repo, disputes, warrantyClaims } = countingDeps(
      [assignment("asg-1", { status: "accepted", acceptedAt: RESOLVED })],
      [],
    );

    const rows = await listDisputeRows(repo, disputes, warrantyClaims);

    expect(rows).toEqual([]);
    expect(calls).toEqual({
      listAssignmentsByStatusOrIds: 1,
      getJobTitles: 0,
      listAll: 1,
      listOpenDisputes: 1,
    });
  });

  it("只有质保行、没有 Acceptance 行：也查标题（getJobTitles 1 次）", async () => {
    const { calls, repo, disputes, warrantyClaims } = countingDeps(
      [assignment("asg-1", { status: "accepted", acceptedAt: RESOLVED })],
      [],
      [
        {
          claimId: "claim-1",
          assignmentId: "asg-w-1",
          jobId: "job-w-1",
          raisedBy: "requester-1",
          raisedAt: RAISED,
          statement: { text: "Still leaking", lang: "en" },
          photoRefs: [],
        },
      ],
    );

    const rows = await listDisputeRows(repo, disputes, warrantyClaims);

    expect(rows).toEqual([
      {
        phase: "warranty",
        claimId: "claim-1",
        jobId: "job-w-1",
        title: "title-job-w-1",
      },
    ]);
    expect(calls).toEqual({
      listAssignmentsByStatusOrIds: 1,
      getJobTitles: 1,
      listAll: 1,
      listOpenDisputes: 1,
    });
  });
});

describe("listDisputeRows：按 (disputed, ids) 窄读与整表读语义等价（#3541）", () => {
  it("withdrawn 的 noShow 记录、带 reworkOrderedAt 的 rejected / evidenceSubmitted 都不漏：窄读与整表读产出相同的行（含顺序）", async () => {
    const rows = [
      // disputed 未结案、还没有记录（第二次打回自动进 disputed）
      assignment("asg-disputed", { rejections: TWO_REJECTIONS }),
      // disputed 已结案（resolvedAt 有值）：查回来后被滤掉
      assignment("asg-resolved"),
      // Rework 中：rejected / evidenceSubmitted 等，靠记录的 id 命中
      assignment("asg-rejected", { status: "rejected" }),
      assignment("asg-evidence", { status: "evidenceSubmitted" }),
      // accepted 且已结案：靠 id 命中查回来，被滤掉
      assignment("asg-accepted", { status: "accepted", acceptedAt: RESOLVED }),
      // 未裁定的 No-show 申诉：Assignment 已 withdrawn（D1），只有
      // id 命中能取到
      assignment("asg-noshow", { status: "withdrawn", noShowAt: RAISED }),
      assignment("asg-noshow-done", { status: "withdrawn", noShowAt: RAISED }),
      // withdrawn 但没有 noShow 记录：不列
      assignment("asg-withdrawn", { status: "withdrawn" }),
    ];
    const records = [
      record("asg-disputed"),
      record("asg-resolved", {
        verdictKind: "refundRequester",
        resolvedAt: RESOLVED,
      }),
      record("asg-rejected", { reworkOrderedAt: REWORKED }),
      record("asg-evidence", { reworkOrderedAt: REWORKED }),
      record("asg-accepted", {
        reworkOrderedAt: REWORKED,
        verdictKind: "payWorker",
        resolvedAt: RESOLVED,
      }),
      record("asg-noshow", { kind: "noShow" }),
      record("asg-noshow-done", { kind: "noShow", noShowVerdict: "noShowUpheld" }),
    ];

    // 真过滤（新行为）与整表返回（#3541 旧行为）各跑一遍
    const honest = countingDeps(rows, records);
    const full = countingDeps(rows, records, [], true);
    const narrowRows = await listDisputeRows(
      honest.repo,
      honest.disputes,
      honest.warrantyClaims,
    );
    const fullRows = await listDisputeRows(
      full.repo,
      full.disputes,
      full.warrantyClaims,
    );

    // 两种读法产出同一批行、同一顺序
    expect(narrowRows).toEqual(fullRows);
    // 且不是两边都空转：三类「只有 ids 才取得到 / 状态才取得到」的行
    // 都在，已结案的都被滤掉
    expect(
      narrowRows.map((row) =>
        row.phase === "acceptance" ? row.assignmentId : row.claimId,
      ),
    ).toEqual(["asg-disputed", "asg-rejected", "asg-evidence", "asg-noshow"]);
    // 窄读参数：disputed 加记录里 Rework / noShow 指向的 id（按记录顺序去重）
    expect(honest.statusOrIdsQueries).toEqual([
      {
        statuses: ["disputed"],
        ids: [
          "asg-rejected",
          "asg-evidence",
          "asg-accepted",
          "asg-noshow",
          "asg-noshow-done",
        ],
      },
    ]);
  });
});

describe("listDisputeRows：质保期 Dispute（#2027）", () => {
  /** 在给定内存存储里插一条 refused Claim（Dispute 只能对 refused 发起）。 */
  async function insertRefusedClaim(
    store: InMemoryWarrantyClaimStore,
    assignmentId: string,
  ): Promise<WarrantyClaim> {
    const claim = await store.insert({
      assignmentId,
      jobId: `job-${assignmentId}`,
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Leaking again", lang: "en" },
      status: "open",
      raisedAt: RAISED,
    });
    const refused = await store.transition(claim.id, ["open"], {
      status: "refused",
      respondedAt: RAISED,
    });
    if (refused === undefined) {
      throw new Error("insertRefusedClaim: transition failed");
    }
    return refused;
  }

  function disputeOf(claim: WarrantyClaim): NewWarrantyDispute {
    return {
      claimId: claim.id,
      assignmentId: claim.assignmentId,
      jobId: claim.jobId,
      raisedBy: "requester-1",
      raisedAt: RAISED,
      statement: { text: "Refused but still leaking", lang: "en" },
      photoRefs: [],
    };
  }

  it("已结案的质保期 Dispute（resolvedAt 有值）不列：存储过滤后 listDisputeRows 不再列", async () => {
    // 用真 InMemory 存储而不是计数替身：替身返回什么列什么，测不出
    // 「结案的不列」。两条 Dispute 放进同一个存储，已结案那条确实在被查的
    // 存储里：存储不过滤 resolvedAt，这条就红。
    const store = new InMemoryWarrantyClaimStore();
    const openClaim = await insertRefusedClaim(store, "asg-open");
    const resolvedClaim = await insertRefusedClaim(store, "asg-resolved");
    const openDispute = await store.insertDispute(disputeOf(openClaim));
    await store.insertDispute({
      ...disputeOf(resolvedClaim),
      resolvedAt: RESOLVED,
    });

    const { repo, disputes } = countingDeps([], []);
    const rows = await listDisputeRows(repo, disputes, store);

    expect(rows).toEqual([
      {
        phase: "warranty",
        claimId: openDispute.claimId,
        jobId: "job-asg-open",
        title: "title-job-asg-open",
      },
    ]);
  });

  it("标题取不到时回落 jobId（Job 已删等脏数据不能让整页 500）", async () => {
    const { repo, disputes, warrantyClaims } = countingDeps(
      [],
      [],
      [
        {
          claimId: "claim-1",
          assignmentId: "asg-w-1",
          jobId: "job-deleted",
          raisedBy: "requester-1",
          raisedAt: RAISED,
          statement: { text: "Still leaking", lang: "en" },
          photoRefs: [],
        },
      ],
    );
    // getJobTitles 对不存在的 id 不返回条目（端口口径），标题回落 jobId。
    const rows = await listDisputeRows(
      {
        ...repo,
        async getJobTitles() {
          return new Map();
        },
      },
      disputes,
      warrantyClaims,
    );

    expect(rows).toEqual([
      {
        phase: "warranty",
        claimId: "claim-1",
        jobId: "job-deleted",
        title: "job-deleted",
      },
    ]);
  });
});
