// Worker「我的工单」列表的分组纯函数（#300）：grabbed / checkedIn /
// evidenceSubmitted / rejected / disputed 算进行中，accepted 算已完成；
// 只留本人的 Assignment，标题按 jobId 从 jobs 里取（取不到跳过），
// 按 grabbedAt 倒序（最新抢的在最前）。#1063：行带 isDelivery（送货类
// 的 Check-in 是取货，徽章文案不同，见路由层）。
import { describe, expect, it } from "vitest";

import type {
  Assignment,
  AssignmentStatus,
  CategorySnapshot,
  Job,
} from "../core/ports";
import { isInProgress, workerAssignmentRows } from "./assignment-list";

/**
 * 一张标题固定的 Job（其他字段列表函数用不到，给个最小形状）。
 * category 不传时不写键（非送货单）；快照值照预置 delivery 类目
 * （app/core/category.ts 的 preset）。
 */
function job(id: string, title: string, category?: CategorySnapshot): Job {
  return {
    id,
    requesterId: "requester-1",
    title,
    description: { text: "x", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-11T20:00:00Z"),
      end: new Date("2027-01-11T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-10T08:00:00Z"),
    ...(category === undefined ? {} : { category }),
  };
}

/** 预置 delivery 类目的快照（#1063 的送货判定只看 categoryId）。 */
const DELIVERY_CATEGORY: CategorySnapshot = {
  categoryId: "delivery",
  callOutFee: 4_000,
  minPhotos: 2,
  warrantyDays: 0,
  serviceFeeRate: { bps: 500, fixed: 30 },
  evidenceType: "pickup-delivery",
};

/** worker-1 的 Assignment：grabbedAt 由调用方指定（排序断言用）。 */
function assignment(
  id: string,
  jobId: string,
  status: AssignmentStatus,
  grabbedAt: Date,
  workerId = "worker-1",
): Assignment {
  return {
    id,
    jobId,
    workerId,
    requesterId: "requester-1",
    status,
    grabbedAt,
    variations: [],
    rejections: [],
  };
}

describe("isInProgress", () => {
  it.each([
    ["grabbed", true],
    ["checkedIn", true],
    ["evidenceSubmitted", true],
    ["rejected", true],
    ["disputed", true],
    ["accepted", false],
    ["withdrawn", false],
  ])("%s → %s", (status, expected) => {
    expect(isInProgress(status as AssignmentStatus)).toBe(expected);
  });
});

describe("workerAssignmentRows：按状态分组", () => {
  const statuses: AssignmentStatus[] = [
    "grabbed",
    "checkedIn",
    "evidenceSubmitted",
    "rejected",
    "disputed",
    "accepted",
  ];
  const jobs = statuses.map((_, i) => job(`job-${i + 1}`, `Job ${i + 1}`));
  // 同一时刻创建，排除排序干扰，只看分组。
  const at = new Date("2027-01-11T08:00:00Z");
  const assignments = statuses.map((status, i) =>
    assignment(`a-${i + 1}`, `job-${i + 1}`, status, at),
  );

  it("grabbed / checkedIn / evidenceSubmitted / rejected / disputed 在进行中，accepted 在已完成", () => {
    const rows = workerAssignmentRows("worker-1", jobs, assignments);

    expect(rows.inProgress.map((row) => row.id)).toEqual([
      "a-1",
      "a-2",
      "a-3",
      "a-4",
      "a-5",
    ]);
    expect(rows.completed.map((row) => row.id)).toEqual(["a-6"]);
  });

  it("行带工单标题、原文语言与状态", () => {
    const rows = workerAssignmentRows("worker-1", jobs, assignments);

    expect(rows.inProgress[0]).toEqual({
      id: "a-1",
      title: "Job 1",
      titleLang: "en",
      status: "grabbed",
      isDelivery: false,
      noShow: false,
    });
    expect(rows.completed[0]).toEqual({
      id: "a-6",
      title: "Job 6",
      titleLang: "en",
      status: "accepted",
      isDelivery: false,
      noShow: false,
    });
  });
});

describe("workerAssignmentRows：Dispute 结案徽章（#3653）", () => {
  const at = (h: number) => new Date(`2027-01-11T0${h}:00:00Z`);

  it("disputed 且已结案的行归已完成、status 为 disputeResolved，未结案的 disputed 行仍在进行中、status 仍为 disputed", () => {
    const jobs = [
      job("job-1", "Resolved job"),
      job("job-2", "Unresolved job"),
      job("job-3", "Accepted job"),
    ];
    const assignments = [
      assignment("a-1", "job-1", "disputed", at(1)),
      assignment("a-2", "job-2", "disputed", at(2)),
      assignment("a-3", "job-3", "accepted", at(3)),
    ];

    const rows = workerAssignmentRows(
      "worker-1",
      jobs,
      assignments,
      // 只传已结案的 Assignment id（路由层按本页 disputed 行批量查回）。
      new Set(["a-1"]),
    );

    // 结案行进已完成组且仍按 grabbedAt 倒序（a-3 比 a-1 新，在前）；
    // 未结案 disputed 行不进已完成组。
    expect(rows.completed.map((row) => [row.id, row.status])).toEqual([
      ["a-3", "accepted"],
      ["a-1", "disputeResolved"],
    ]);
    expect(rows.inProgress.map((row) => [row.id, row.status])).toEqual([
      ["a-2", "disputed"],
    ]);
  });

  it("不传集合时行为不变：disputed 行仍在进行中、status 仍为 disputed", () => {
    const rows = workerAssignmentRows(
      "worker-1",
      [job("job-1", "Disputed job")],
      [assignment("a-1", "job-1", "disputed", at(1))],
    );

    expect(rows.inProgress.map((row) => [row.id, row.status])).toEqual([
      ["a-1", "disputed"],
    ]);
    expect(rows.completed).toEqual([]);
  });
});

describe("workerAssignmentRows：No-show 标记（#2551）", () => {
  // 同一时刻创建，排除排序干扰，只看 noShow。
  const at = new Date("2027-01-11T08:00:00Z");
  /** withdrawn 且可带 noShowAt / abandonedAt 的 Assignment。 */
  const withdrawnAssignment = (
    id: string,
    jobId: string,
    extra: Partial<Assignment> = {},
  ): Assignment => ({
    ...assignment(id, jobId, "withdrawn", at),
    ...extra,
  });

  it("noShowAt 有值的 withdrawn 行 noShow: true", () => {
    const rows = workerAssignmentRows(
      "worker-1",
      [job("job-1", "Never checked in")],
      [withdrawnAssignment("a-1", "job-1", { noShowAt: at })],
    );

    // 先确认这一行在已完成组且恰好一条（withdrawn 归已完成），
    // 再按行断言标记（#1101）。
    expect(rows.completed.map((row) => row.id)).toEqual(["a-1"]);
    expect(rows.completed[0]?.noShow).toBe(true);
  });

  it("只有 abandonedAt 的 withdrawn 行和 grabbed 行都是 noShow: false（普通 Abandonment 不标 No-show）", () => {
    const rows = workerAssignmentRows(
      "worker-1",
      [job("job-1", "Gave up in time"), job("job-2", "Still working")],
      [
        withdrawnAssignment("a-1", "job-1", { abandonedAt: at }),
        assignment("a-2", "job-2", "grabbed", at),
      ],
    );

    expect(rows.completed.map((row) => row.id)).toEqual(["a-1"]);
    expect(rows.completed[0]?.noShow).toBe(false);
    expect(rows.inProgress[0]?.noShow).toBe(false);
  });
});

describe("workerAssignmentRows：送货判定（#1063）", () => {
  // 同一时刻创建，排除排序干扰，只看 isDelivery。
  const at = new Date("2027-01-11T08:00:00Z");

  it("送货类 Job 的行带 isDelivery: true，非送货类与没类目的都 false", () => {
    const jobs = [
      job("job-d", "Delivery job", DELIVERY_CATEGORY),
      job("job-g", "Garden job", {
        ...DELIVERY_CATEGORY,
        categoryId: "gardening",
        evidenceType: "before-after",
      }),
      job("job-x", "No category job"),
    ];
    const assignments = [
      assignment("a-1", "job-d", "checkedIn", at),
      assignment("a-2", "job-g", "checkedIn", at),
      assignment("a-3", "job-x", "checkedIn", at),
    ];

    const rows = workerAssignmentRows("worker-1", jobs, assignments);

    expect(rows.inProgress.map((row) => [row.id, row.isDelivery])).toEqual([
      ["a-1", true],
      ["a-2", false],
      ["a-3", false],
    ]);
  });
});

describe("workerAssignmentRows：过滤与排序", () => {
  const at = (h: number) => new Date(`2027-01-11T0${h}:00:00Z`);

  it("只留本人的 Assignment，别人的单两组都不进", () => {
    const jobs = [job("job-1", "Mine"), job("job-2", "Theirs")];
    const assignments = [
      assignment("a-1", "job-1", "grabbed", at(1), "worker-1"),
      assignment("a-2", "job-2", "grabbed", at(2), "worker-2"),
      assignment("a-3", "job-2", "accepted", at(3), "worker-2"),
    ];

    const rows = workerAssignmentRows("worker-1", jobs, assignments);

    expect(rows.inProgress).toHaveLength(1);
    expect(rows.inProgress[0].id).toBe("a-1");
    expect(rows.completed).toEqual([]);
  });

  it("jobId 在 jobs 里取不到时跳过这一项（组内都不出现）", () => {
    const jobs = [job("job-1", "Known")];
    const assignments = [
      assignment("a-1", "job-1", "grabbed", at(1)),
      assignment("a-2", "missing-job", "accepted", at(2)),
    ];

    const rows = workerAssignmentRows("worker-1", jobs, assignments);

    expect(rows.inProgress.map((row) => row.id)).toEqual(["a-1"]);
    expect(rows.completed).toEqual([]);
  });

  it("两组各自按 grabbedAt 倒序（最新抢的在最前）", () => {
    const jobs = [job("job-1", "First"), job("job-2", "Second"), job("job-3", "Third")];
    const assignments = [
      assignment("a-1", "job-1", "grabbed", at(1)),
      assignment("a-2", "job-2", "grabbed", at(3)),
      assignment("a-3", "job-3", "accepted", at(2)),
    ];

    const rows = workerAssignmentRows("worker-1", jobs, assignments);

    expect(rows.inProgress.map((row) => row.id)).toEqual(["a-2", "a-1"]);
    expect(rows.completed.map((row) => row.id)).toEqual(["a-3"]);
  });

  it("没有本人的单时两组都为空", () => {
    const rows = workerAssignmentRows("worker-1", [job("job-1", "x")], []);

    expect(rows).toEqual({ inProgress: [], completed: [] });
  });
});
