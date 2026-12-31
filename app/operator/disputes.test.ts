// app/operator/disputes.ts 的行拼装规则（#1210，Dispute 7a/10；#3627 起
// 服务端分页）：Acceptance 段走 listPendingAcceptancePage（待处理口径与
// 三类选中行在 core/dispute 的 disputePendingPageContract 锁住，这里不
// 重复），质保段走 listOpenDisputesPage，两段按「Acceptance 在前、质保
// 在后」拼成一张分页列表。这里测拼段：offset 落在哪段就从哪段取、跨段
// 的页不重不漏、质保段 limit = 0 的页照常拿 total；标题取不到时回落
// jobId；查库次数用计数替身测固定。质保期「已结案不列」用真 InMemory
// 存储测（替身绕过了过滤就不算覆盖）。
import { describe, expect, it } from "vitest";

import {
  isPendingAcceptanceDispute,
  type DisputeRecord,
  type PendingAcceptanceDisputePageEntry,
} from "../core/dispute";
import type { Assignment, AssignmentStatus } from "../core/ports";
import {
  InMemoryWarrantyClaimStore,
  type NewWarrantyDispute,
  type WarrantyClaim,
} from "../core/warranty-claim";
import { disputeOrigin, listDisputeRowsPage } from "./disputes";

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

// 待处理口径（#1210 / #2620）：原 selectDisputeRows 的逐类用例，#3627
// 删掉整表读的 selectDisputeRows 后改测同一口径的纯函数（存储的
// listPendingAcceptancePage 只靠它过滤），在列 / 不在列的组合一条不丢。
describe("isPendingAcceptanceDispute：Acceptance 行进不进列表", () => {
  const NO_SHOW_AT = new Date("2026-12-08T00:00:00Z");
  it.each<[string, Partial<Assignment>, Partial<DisputeRecord> | undefined, boolean]>([
    ["disputed 且没有记录（第二次打回自动进 disputed）", {}, undefined, true],
    ["disputed 且记录 resolvedAt 为空（待财务确认）", {}, { verdictKind: "refundRequester" }, true],
    ["Rework 后返工中（rejected）", { status: "rejected" }, { reworkOrderedAt: REWORKED }, true],
    ["Rework 后等验收（evidenceSubmitted）", { status: "evidenceSubmitted" }, { reworkOrderedAt: REWORKED }, true],
    ["escalate 回到 disputed（disputed + reworkOrderedAt）", {}, { reworkOrderedAt: REWORKED }, true],
    ["未裁定的 No-show 申诉（withdrawn）", { status: "withdrawn", noShowAt: NO_SHOW_AT }, { kind: "noShow" }, true],
    ["No-show 已裁定 noShowUpheld", { status: "withdrawn", noShowAt: NO_SHOW_AT }, { kind: "noShow", noShowVerdict: "noShowUpheld" }, false],
    ["No-show 已裁定 noShowOverturned", { status: "withdrawn", noShowAt: NO_SHOW_AT }, { kind: "noShow", noShowVerdict: "noShowOverturned" }, false],
    ["withdrawn 的 rejection 记录（kind 缺省）", { status: "withdrawn" }, {}, false],
    ["disputed 但 resolvedAt 有值（资金裁决已确认）", {}, { resolvedAt: RESOLVED }, false],
    ["Rework 后已 accepted", { status: "accepted", acceptedAt: RESOLVED }, { reworkOrderedAt: REWORKED }, false],
    ["Rework 后 withdrawn", { status: "withdrawn" }, { reworkOrderedAt: REWORKED }, false],
    ["Rework 后 resolvedAt 有值、状态不是 disputed", { status: "evidenceSubmitted" }, { reworkOrderedAt: REWORKED, resolvedAt: RESOLVED }, false],
    ["ensure 建出的空记录、Assignment 不是 disputed", { status: "evidenceSubmitted" }, {}, false],
    ["没进 disputed 的 rejected、无记录", { status: "rejected" }, undefined, false],
    ["accepted、无记录", { status: "accepted", acceptedAt: RESOLVED }, undefined, false],
  ])("%s", (_label, a, r, expected) => {
    expect(
      isPendingAcceptanceDispute(
        assignment("asg-1", a),
        r === undefined ? undefined : record("asg-1", r),
      ),
    ).toBe(expected);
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

  it("No-show 申诉：kind = noShow 归 noShow，escalated 与两次打回都不算", () => {
    const NO_SHOW_AT = new Date("2026-12-08T00:00:00Z");
    const withdrawnNoShow = () =>
      assignment("asg-1", { status: "withdrawn", noShowAt: NO_SHOW_AT });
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

/**
 * 计数替身：只数每个依赖被调几次，并把两段的分页参数记下来（拼段的
 * offset / limit 换算对不对要看参数）。listPendingAcceptancePage /
 * listOpenDisputesPage 真的按 limit / offset 切页——原样返回全部数据
 * 就测不出跨段拼页错位。标题替身回 `title-<id>`，取不到回落 jobId 的
 * 行为用空 Map 的用例单独测。
 */
function countingDeps(
  pendingEntries: PendingAcceptanceDisputePageEntry[],
  openDisputes: NewWarrantyDispute[] = [],
) {
  const calls = {
    listPendingAcceptancePage: 0,
    listOpenDisputesPage: 0,
    getJobTitles: 0,
  };
  const acceptanceQueries: Array<{ limit: number; offset: number }> = [];
  const warrantyQueries: Array<{ limit: number; offset: number }> = [];
  const titleIds: string[][] = [];
  const warrantyRows: NewWarrantyDispute[] = openDisputes;
  return {
    calls,
    acceptanceQueries,
    warrantyQueries,
    titleIds,
    repo: {
      async getJobTitles(ids: readonly string[]) {
        calls.getJobTitles += 1;
        titleIds.push([...ids]);
        return new Map(ids.map((id) => [id, `title-${id}`]));
      },
    },
    disputes: {
      async listPendingAcceptancePage(params: {
        limit: number;
        offset: number;
      }) {
        calls.listPendingAcceptancePage += 1;
        acceptanceQueries.push({ ...params });
        return {
          entries: pendingEntries.slice(
            params.offset,
            params.offset + params.limit,
          ),
          total: pendingEntries.length,
        };
      },
    },
    warrantyClaims: {
      async listOpenDisputesPage(params: {
        limit: number;
        offset: number;
      }) {
        calls.listOpenDisputesPage += 1;
        warrantyQueries.push({ ...params });
        return {
          disputes: warrantyRows
            .slice(params.offset, params.offset + params.limit)
            .map((dispute, index) => ({
              ...dispute,
              id: `dispute-${params.offset + index}`,
            })),
          total: warrantyRows.length,
        };
      },
    },
  };
}

/** 造一条本页的 Acceptance 分页行（Assignment + 可选记录）。 */
function entry(
  id: string,
  overrides: Partial<Assignment> = {},
  recordOverrides?: Partial<DisputeRecord>,
): PendingAcceptanceDisputePageEntry {
  return recordOverrides === undefined
    ? { assignment: assignment(id, overrides) }
    : {
        assignment: assignment(id, overrides),
        record: record(id, recordOverrides),
      };
}

/** 造一条未结案的质保期 Dispute。 */
function openDispute(
  jobId: string,
  overrides: Partial<NewWarrantyDispute> = {},
): NewWarrantyDispute {
  return {
    claimId: `claim-${jobId}`,
    assignmentId: `asg-${jobId}`,
    jobId,
    raisedBy: "requester-1",
    raisedAt: RAISED,
    statement: { text: "Refused but still leaking", lang: "en" },
    photoRefs: [],
    ...overrides,
  };
}

/** 行的稳定标识：Acceptance 行按 Assignment、质保行按 Claim。 */
function rowKey(
  row: { phase: string } & (
    | { assignmentId: string }
    | { claimId: string }
  ),
): string {
  return "assignmentId" in row ? row.assignmentId : row.claimId;
}

describe("listDisputeRowsPage：查库次数固定", () => {
  it("listPendingAcceptancePage / listOpenDisputesPage 各 1 次、getJobTitles 1 次（两类行的标题并进同一次查询）", async () => {
    const deps = countingDeps(
      [entry("asg-1")],
      [
        // 与 Acceptance 行同一张 Job：去重后只查一次标题
        openDispute("job-asg-1", {
          claimId: "claim-1",
          assignmentId: "asg-w-1",
        }),
        openDispute("job-w-2", { claimId: "claim-2" }),
      ],
    );

    const { rows, total } = await listDisputeRowsPage(
      deps.repo,
      deps.disputes,
      deps.warrantyClaims,
      { limit: 50, offset: 0 },
    );

    expect(deps.calls).toEqual({
      listPendingAcceptancePage: 1,
      listOpenDisputesPage: 1,
      getJobTitles: 1,
    });
    // 两段的分页参数：Acceptance 段原样透传；质保段 offset = 0 − accTotal
    // 压回 0、limit = 50 − 本页 Acceptance 条数
    expect(deps.acceptanceQueries).toEqual([{ limit: 50, offset: 0 }]);
    expect(deps.warrantyQueries).toEqual([{ limit: 49, offset: 0 }]);
    // 只查本页行的标题：两类行的 jobId 去重合并（job-asg-1 只出现一次）
    expect(deps.titleIds).toEqual([["job-asg-1", "job-w-2"]]);
    // Acceptance 行在前（seq 升序），质保行接在后面（写入顺序）
    expect(rows).toEqual([
      {
        phase: "acceptance",
        assignmentId: "asg-1",
        jobId: "job-asg-1",
        title: "title-job-asg-1",
        status: "disputed",
        origin: "other",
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
    expect(total).toBe(3);
  });

  it("数据量变大：次数不变", async () => {
    const manyEntries = Array.from({ length: 50 }, (_, i) =>
      entry(`asg-${i}`),
    );
    const manyDisputes = Array.from({ length: 30 }, (_, i) =>
      openDispute(`job-d-${i}`),
    );
    const first = countingDeps(manyEntries, manyDisputes);
    await listDisputeRowsPage(
      first.repo,
      first.disputes,
      first.warrantyClaims,
      { limit: 50, offset: 0 },
    );
    expect(first.calls).toEqual({
      listPendingAcceptancePage: 1,
      listOpenDisputesPage: 1,
      getJobTitles: 1,
    });

    // 全部待处理行涨到 120：同样的 3 次（分页方法内部各自的 count /
    // 本页查库次数由存储契约锁，这里锁拼段只调两段各一次）
    const manyMoreEntries = Array.from({ length: 90 }, (_, i) =>
      entry(`asg-${i}`),
    );
    const manyMoreDisputes = Array.from({ length: 30 }, (_, i) =>
      openDispute(`job-d-${i}`),
    );
    const second = countingDeps(manyMoreEntries, manyMoreDisputes);
    await listDisputeRowsPage(
      second.repo,
      second.disputes,
      second.warrantyClaims,
      { limit: 50, offset: 0 },
    );
    expect(second.calls).toEqual(first.calls);
  });

  it("两类都没有待处理行时不调 getJobTitles", async () => {
    const deps = countingDeps([], []);

    const { rows, total } = await listDisputeRowsPage(
      deps.repo,
      deps.disputes,
      deps.warrantyClaims,
      { limit: 50, offset: 0 },
    );

    expect(rows).toEqual([]);
    expect(total).toBe(0);
    expect(deps.calls).toEqual({
      listPendingAcceptancePage: 1,
      listOpenDisputesPage: 1,
      getJobTitles: 0,
    });
  });

  it("只有质保行、没有 Acceptance 行：也查标题（getJobTitles 1 次）", async () => {
    const deps = countingDeps([], [openDispute("job-w-1")]);

    const { rows, total } = await listDisputeRowsPage(
      deps.repo,
      deps.disputes,
      deps.warrantyClaims,
      { limit: 50, offset: 0 },
    );

    expect(rows).toEqual([
      {
        phase: "warranty",
        claimId: "claim-job-w-1",
        jobId: "job-w-1",
        title: "title-job-w-1",
      },
    ]);
    expect(total).toBe(1);
    expect(deps.calls.getJobTitles).toBe(1);
  });

  it("标题取不到时回落 jobId（Job 已删等脏数据不能让整页 500）", async () => {
    const deps = countingDeps([entry("asg-1")], [openDispute("job-w-1")]);
    const titles = new Map<string, string>();
    deps.repo.getJobTitles = async () => titles;

    const { rows } = await listDisputeRowsPage(
      deps.repo,
      deps.disputes,
      deps.warrantyClaims,
      { limit: 50, offset: 0 },
    );

    expect(rows.map((row) => row.title)).toEqual(["job-asg-1", "job-w-1"]);
  });
});

describe("listDisputeRowsPage：Acceptance 行与质保行拼页（#3627）", () => {
  /** 3 条 Acceptance + 3 条质保：三页（页大小 2）覆盖跨段的两页。 */
  function six() {
    return countingDeps(
      [entry("asg-1"), entry("asg-2"), entry("asg-3")],
      [openDispute("job-w-1"), openDispute("job-w-2"), openDispute("job-w-3")],
    );
  }

  it("第 2 页跨段：1 条 Acceptance + 1 条质保，不重不漏", async () => {
    const deps = six();

    const page2 = await listDisputeRowsPage(
      deps.repo,
      deps.disputes,
      deps.warrantyClaims,
      { limit: 2, offset: 2 },
    );

    expect(page2.rows.map((row) => row.phase)).toEqual([
      "acceptance",
      "warranty",
    ]);
    expect(page2.rows.map(rowKey)).toEqual(["asg-3", "claim-job-w-1"]);
    expect(page2.total).toBe(6);
    // 质保段参数：offset = 2 − accTotal 3 压回 0，limit = 2 − 本页
    // Acceptance 条数 1
    expect(deps.warrantyQueries).toEqual([{ limit: 1, offset: 0 }]);
    // 标题只查本页两行，去重合并
    expect(deps.titleIds).toEqual([["job-asg-3", "job-w-1"]]);
  });

  it("第 3 页全是质保：质保段 offset 接在 Acceptance 段之后", async () => {
    const deps = six();

    const page3 = await listDisputeRowsPage(
      deps.repo,
      deps.disputes,
      deps.warrantyClaims,
      { limit: 2, offset: 4 },
    );

    expect(page3.rows.map((row) => row.phase)).toEqual(["warranty", "warranty"]);
    expect(page3.rows.map(rowKey)).toEqual(["claim-job-w-2", "claim-job-w-3"]);
    expect(page3.total).toBe(6);
    expect(deps.warrantyQueries).toEqual([{ limit: 2, offset: 1 }]);
  });

  it("页被 Acceptance 行占满：质保段 limit = 0 仍调一次拿 total（total 是两段合计）", async () => {
    const deps = countingDeps(
      [entry("asg-1"), entry("asg-2")],
      [openDispute("job-w-1"), openDispute("job-w-2"), openDispute("job-w-3")],
    );

    const page1 = await listDisputeRowsPage(
      deps.repo,
      deps.disputes,
      deps.warrantyClaims,
      { limit: 2, offset: 0 },
    );

    expect(page1.rows).toHaveLength(2);
    expect(page1.total).toBe(5);
    expect(deps.warrantyQueries).toEqual([{ limit: 0, offset: 0 }]);
    expect(deps.calls.getJobTitles).toBe(1);
  });

  it("offset 越过全部两段：行空、total 不变、不查标题", async () => {
    const deps = six();

    const beyond = await listDisputeRowsPage(
      deps.repo,
      deps.disputes,
      deps.warrantyClaims,
      { limit: 2, offset: 6 },
    );

    expect(beyond.rows).toEqual([]);
    expect(beyond.total).toBe(6);
    expect(deps.calls.getJobTitles).toBe(0);
    // 质保段 offset = 6 − 3 = 3（恰好落在质保段末尾），行空但 total 5
    expect(deps.warrantyQueries).toEqual([{ limit: 2, offset: 3 }]);
  });
});

describe("listDisputeRowsPage：质保期 Dispute（#2027）", () => {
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

  it("已结案的质保期 Dispute（resolvedAt 有值）不列：存储过滤后 listDisputeRowsPage 不再列", async () => {
    // 用真 InMemory 存储而不是计数替身：替身返回什么列什么，测不出
    // 「结案的不列」。两条 Dispute 放进同一个存储，已结案那条确实在被查的
    // 存储里：存储不过滤 resolvedAt，这条就红。
    const store = new InMemoryWarrantyClaimStore();
    const openClaim = await insertRefusedClaim(store, "asg-open");
    const resolvedClaim = await insertRefusedClaim(store, "asg-resolved");
    const openDisputeRecord = await store.insertDispute(disputeOf(openClaim));
    await store.insertDispute({
      ...disputeOf(resolvedClaim),
      resolvedAt: RESOLVED,
    });

    const deps = countingDeps([]);
    const { rows } = await listDisputeRowsPage(
      deps.repo,
      deps.disputes,
      store,
      { limit: 50, offset: 0 },
    );

    expect(rows).toEqual([
      {
        phase: "warranty",
        claimId: openDisputeRecord.claimId,
        jobId: openDisputeRecord.jobId,
        title: `title-${openDisputeRecord.jobId}`,
      },
    ]);
  });
});
