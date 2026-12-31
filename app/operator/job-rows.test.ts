// operatorJobRows / parseStatusFilter 的业务规则（#839，运营人工核对 1a）：
// 列出全部 Job、按 publishedAt 倒序；筛选白名单外的值一律回落 all；
// hasWorker 看当前（未放弃）Assignment 且撤回不算；inProgress 只认
// Job 状态 grabbed 且当前 Assignment 在 IN_PROGRESS_STATUSES 里。
import { describe, expect, it } from "vitest";

import type { Assignment, Job } from "../core/ports";
import { operatorJobRows, parseStatusFilter } from "./job-rows";

/** 既有用例没有 Dispute 结案行：resolvedIds 传空集合。 */
const NO_RESOLVED = new Set<string>();

function job(overrides: Partial<Job> & { id: string }): Job {
  return {
    requesterId: "requester-1",
    title: `Job ${overrides.id}`,
    description: { text: "desc", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
    ...overrides,
  };
}

function assignment(
  overrides: Partial<Assignment> & { jobId: string; id: string },
): Assignment {
  return {
    workerId: "worker-1",
    requesterId: "requester-1",
    status: "grabbed",
    grabbedAt: new Date("2027-01-02T00:00:00Z"),
    variations: [],
    rejections: [],
    ...overrides,
  };
}

describe("parseStatusFilter", () => {
  it.each(["all", "open", "inProgress"] as const)(
    "白名单值 %s 原样返回",
    (value) => {
      expect(parseStatusFilter(value)).toBe(value);
    },
  );

  // 白名单外的值一律回落 all：包括大小写不同、空值和非字符串。
  it.each([
    ["bogus"],
    ["OPEN"],
    [undefined],
    [null],
    [["open"]],
    [""],
    [42],
    [{ status: "open" }],
  ])("非法值 %j 回落到 all", (raw) => {
    expect(parseStatusFilter(raw)).toBe("all");
  });
});

describe("operatorJobRows", () => {
  it("all：逐字段返回行，按 publishedAt 倒序", () => {
    const rows = operatorJobRows(
      [
        job({ id: "job-old", publishedAt: new Date("2027-01-01T00:00:00Z") }),
        job({ id: "job-new", publishedAt: new Date("2027-01-05T00:00:00Z") }),
      ],
      [],
      "all",
      NO_RESOLVED,
    );

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.id)).toEqual(["job-new", "job-old"]);
    const row = rows.find((row) => row.id === "job-old")!;
    expect(row.title).toBe("Job job-old");
    expect(row.categoryId).toBeUndefined();
    expect(row.addressSuburb).toBeUndefined();
    expect(row.addressCity).toBeUndefined();
    expect(row.timeWindow.start).toEqual(new Date("2027-01-08T20:00:00Z"));
    expect(row.price).toBe(12000);
    expect(row.status).toBe("open");
    expect(row.hasWorker).toBe(false);
  });

  it("publishedAt 相同（同秒发布）时按 id 排，保证稳定", () => {
    const at = new Date("2027-01-01T00:00:00Z");
    const rows = operatorJobRows(
      [
        job({ id: "job-b", publishedAt: at }),
        job({ id: "job-c", publishedAt: at }),
        job({ id: "job-a", publishedAt: at }),
      ],
      [],
      "all",
      NO_RESOLVED,
    );

    expect(rows.map((row) => row.id)).toEqual(["job-a", "job-b", "job-c"]);
  });

  it("有 Category 快照与地址时逐字段带出", () => {
    const rows = operatorJobRows(
      [
        job({
          id: "job-1",
          category: {
            categoryId: "plumbing",
            callOutFee: 0,
            minPhotos: 2,
            warrantyDays: 7,
            serviceFeeRate: { bps: 500, fixed: 0 },
            evidenceType: "before-after",
          },
          addressSuburb: "Parnell",
          addressCity: "Auckland",
        }),
      ],
      [],
      "all",
      NO_RESOLVED,
    );

    expect(rows[0]!.categoryId).toBe("plumbing");
    expect(rows[0]!.addressSuburb).toBe("Parnell");
    expect(rows[0]!.addressCity).toBe("Auckland");
  });

  it("open：只留 Job 状态 open 的", () => {
    const rows = operatorJobRows(
      [
        job({ id: "job-open", status: "open" }),
        job({ id: "job-grabbed", status: "grabbed" }),
        job({ id: "job-cancelled", status: "cancelled" }),
        job({ id: "job-expired", status: "expired" }),
      ],
      [],
      "open",
      NO_RESOLVED,
    );

    expect(rows.map((row) => row.id)).toEqual(["job-open"]);
  });

  it("inProgress：Job 状态 grabbed 且当前 Assignment 在 IN_PROGRESS_STATUSES 里", () => {
    const inProgress: Assignment["status"][] = [
      "grabbed",
      "checkedIn",
      "evidenceSubmitted",
      "rejected",
    ];
    const rows = operatorJobRows(
      [
        ...inProgress.map((status) =>
          job({ id: `job-${status}`, status: "grabbed" }),
        ),
        // Job 状态不是 grabbed：open / cancelled 不算进行中。
        job({ id: "job-open", status: "open" }),
        job({ id: "job-cancelled", status: "cancelled" }),
        // Job 是 grabbed 但当前 Assignment 已 accepted / disputed：不算进行中。
        job({ id: "job-accepted", status: "grabbed" }),
        job({ id: "job-disputed", status: "grabbed" }),
        // Job 是 grabbed 但没有任何 Assignment（构造数据）：不算进行中。
        job({ id: "job-none", status: "grabbed" }),
      ],
      [
        ...inProgress.map((status, i) =>
          assignment({ id: `a-${i}`, jobId: `job-${status}`, status }),
        ),
        assignment({
          id: "a-accepted",
          jobId: "job-accepted",
          status: "accepted",
        }),
        assignment({
          id: "a-disputed",
          jobId: "job-disputed",
          status: "disputed",
        }),
      ],
      "inProgress",
      NO_RESOLVED,
    );

    expect(rows.map((row) => row.id).sort()).toEqual(
      [
        "job-grabbed",
        "job-checkedIn",
        "job-evidenceSubmitted",
        "job-rejected",
      ].sort(),
    );
  });

  it("当前 Assignment withdrawn 且无 abandonedAt（#402 免责退出）：hasWorker false，也不在 inProgress 里", () => {
    const jobs = [job({ id: "job-1", status: "grabbed" })];
    const assignments = [
      assignment({ id: "a-1", jobId: "job-1", status: "withdrawn" }),
    ];

    const all = operatorJobRows(jobs, assignments, "all", NO_RESOLVED);
    expect(all.find((row) => row.id === "job-1")?.hasWorker).toBe(false);
    expect(operatorJobRows(jobs, assignments, "inProgress", NO_RESOLVED)).toEqual([]);
  });

  it("Job cancelled 且 Assignment withdrawn（Grab 后 Requester 取消，#632）：hasWorker false", () => {
    const rows = operatorJobRows(
      [job({ id: "job-1", status: "cancelled" })],
      [assignment({ id: "a-1", jobId: "job-1", status: "withdrawn" })],
      "all",
      NO_RESOLVED,
    );

    expect(rows.find((row) => row.id === "job-1")?.hasWorker).toBe(false);
  });

  it("既有已放弃的旧 Assignment 又有当前 Assignment（#629 放弃后重新 Grab）：取当前那条", () => {
    const jobs = [job({ id: "job-1", status: "grabbed" })];
    const assignments = [
      assignment({
        id: "a-old",
        jobId: "job-1",
        status: "withdrawn",
        abandonedAt: new Date("2027-01-03T00:00:00Z"),
      }),
      assignment({ id: "a-new", jobId: "job-1", status: "checkedIn" }),
    ];

    const all = operatorJobRows(jobs, assignments, "all", NO_RESOLVED);
    expect(all.find((row) => row.id === "job-1")?.hasWorker).toBe(true);
    // 当前那条在 IN_PROGRESS_STATUSES 里，进行中筛选也取它。
    expect(operatorJobRows(jobs, assignments, "inProgress", NO_RESOLVED)).toHaveLength(1);
  });

  // #2661：行的「当前 Assignment」与详情页 currentAssignmentForJob 同
  // 口径（取最后一条未 Abandon 的），只在 Job 回 open（重新放出、还没
  // 人再 Grab）时把 withdrawn + noShowAt 的旧行当没有——已判 No-show
  // 的 Worker 不再算当前 Worker。
  describe("No-show 之后的当前 Assignment（#2661）", () => {
    const noShowA1 = {
      id: "a-1",
      jobId: "job-1",
      status: "withdrawn" as const,
      noShowAt: new Date("2027-01-03T00:00:00Z"),
    };

    it("只判了 No-show、还没重新放出（Job 仍 grabbed）：hasWorker false，不在 inProgress", () => {
      const jobs = [job({ id: "job-1", status: "grabbed" })];
      const assignments = [assignment({ ...noShowA1 })];

      const all = operatorJobRows(jobs, assignments, "all", NO_RESOLVED);
      expect(all.find((row) => row.id === "job-1")?.hasWorker).toBe(false);
      expect(operatorJobRows(jobs, assignments, "inProgress", NO_RESOLVED)).toEqual([]);
    });

    it("已重新放出（Job 回 open、还没人再 Grab）：不把被判 No-show 的 Worker 当当前", () => {
      const jobs = [job({ id: "job-1", status: "open" })];
      const assignments = [assignment({ ...noShowA1 })];

      expect(
        operatorJobRows(jobs, assignments, "all", NO_RESOLVED).find(
          (row) => row.id === "job-1",
        )?.hasWorker,
      ).toBe(false);
    });

    it("重新放出后没人再 Grab、Job 过期（REF-012）：hasWorker false，行状态是 Job 的 expired", () => {
      // 过期规则只处理 open 的 Job，expired 只可能来自重新放出后到点
      // 没人 Grab——被判 No-show 的 A1 同样不该被当成当前 Worker。
      const jobs = [job({ id: "job-1", status: "expired" })];
      const assignments = [assignment({ ...noShowA1 })];

      const all = operatorJobRows(jobs, assignments, "all", NO_RESOLVED);
      expect(all.find((row) => row.id === "job-1")?.hasWorker).toBe(false);
      expect(all.find((row) => row.id === "job-1")?.status).toBe("expired");
      expect(operatorJobRows(jobs, assignments, "inProgress", NO_RESOLVED)).toEqual([]);
    });

    it("重新放出后又被另一个 Worker Grab：显示新 Worker——hasWorker true 且进 inProgress", () => {
      const jobs = [job({ id: "job-1", status: "grabbed" })];
      const assignments = [
        assignment({ ...noShowA1 }),
        assignment({
          id: "a-2",
          jobId: "job-1",
          workerId: "worker-2",
          grabbedAt: new Date("2027-01-04T00:00:00Z"),
        }),
      ];

      const all = operatorJobRows(jobs, assignments, "all", NO_RESOLVED);
      expect(all.find((row) => row.id === "job-1")?.hasWorker).toBe(true);
      expect(operatorJobRows(jobs, assignments, "inProgress", NO_RESOLVED)).toHaveLength(1);
    });
  });

  // #3654：disputed 行的展示 Status 不再显示 Job 停留的 grabbed，按
  // resolvedIds（调用方对本页 disputed 行批量查回的已结案集合）显示
  // disputed / disputeResolved；筛选仍按 Job 状态，不受影响。
  describe("Dispute 结案徽章（#3654，#3641 拆 4）", () => {
    const jobs = [job({ id: "job-1", status: "grabbed" })];
    const assignments = [
      assignment({ id: "a-1", jobId: "job-1", status: "disputed" }),
    ];

    it("未结案（id 不在 resolvedIds）：行 status 是 disputed", () => {
      const rows = operatorJobRows(jobs, assignments, "all", new Set());

      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("disputed");
    });

    it("已结案（id 在 resolvedIds）：行 status 是 disputeResolved", () => {
      const rows = operatorJobRows(
        jobs,
        assignments,
        "all",
        new Set(["a-1"]),
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("disputeResolved");
    });

    it("resolvedIds 只影响展示、不参与筛选：同一页数据换集合，行数与筛选结果不变", () => {
      // ?status=grabbed 在路由层回落 all（白名单外），disputed 行（Job
      // 仍 grabbed）照样出现；这里在纯函数层锁定同一件事：resolvedIds
      // 换成已结案集合，行数与行序都不变，只有 status 值换。
      const withResolved = operatorJobRows(
        jobs,
        assignments,
        "all",
        new Set(["a-1"]),
      );
      expect(withResolved.map((row) => row.id)).toEqual(["job-1"]);
      expect(withResolved[0]!.status).toBe("disputeResolved");
      // inProgress 白名单不看展示 status：disputed 已脱离「进行中」，
      // 行 status 换成 disputeResolved 也不进结果（语义不变）。
      expect(
        operatorJobRows(jobs, assignments, "inProgress", new Set(["a-1"])),
      ).toEqual([]);
    });
  });
});
