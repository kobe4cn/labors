// Worker「我的工单」列表的分组纯函数（#300）：grabbed / checkedIn /
// evidenceSubmitted / rejected / disputed 算进行中，accepted 算已完成；
// 只留本人的 Assignment，标题按 jobId 从 jobs 里取（取不到跳过），
// 按 grabbedAt 倒序（最新抢的在最前）。
import { describe, expect, it } from "vitest";

import type {
  Assignment,
  AssignmentStatus,
  Job,
} from "../core/ports";
import { isInProgress, workerAssignmentRows } from "./assignment-list";

/** 一张标题固定的 Job（其他字段列表函数用不到，给个最小形状）。 */
function job(id: string, title: string): Job {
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
  };
}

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
    });
    expect(rows.completed[0]).toEqual({
      id: "a-6",
      title: "Job 6",
      titleLang: "en",
      status: "accepted",
    });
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
