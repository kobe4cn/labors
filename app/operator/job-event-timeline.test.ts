// jobEventTimeline 的业务规则（#2821，运营 Job 详情页「事件记录」）：一张
// Job 全部 Assignment 的事件按时间正序合并成一条时间线，同一时刻按票面
// 列出的顺序（Grab → Check-in → 完工凭证 → 放弃 → No-show → No-show 撤销
// → 重新放出）；放弃分档、自动 Grab 标注、定位视图原样带上（视图由调用方
// 算好传入，本函数不算距离）。逐条断言事件种类与顺序，不只断言长度。
import { describe, expect, it } from "vitest";

import type { Assignment, Job } from "../core/ports";
import {
  jobEventTimeline,
  type AssignmentLocationViews,
  type OperatorJobEvent,
} from "./job-event-timeline";

const T_GRAB_1 = new Date("2027-01-02T00:00:00Z");
const T_ABANDON = new Date("2027-01-03T00:00:00Z");
const T_REOPEN = new Date("2027-01-03T06:00:00Z");
const T_GRAB_2 = new Date("2027-01-04T00:00:00Z");
const T_CHECK_IN = new Date("2027-01-08T19:30:00Z");
const T_EVIDENCE = new Date("2027-01-09T00:00:00Z");
const T_NO_SHOW = new Date("2027-01-10T05:00:00Z");
const T_RESOLVED = new Date("2027-01-12T22:00:00Z");

const TIME_WINDOW = {
  start: new Date("2027-01-08T20:00:00Z"),
  end: new Date("2027-01-08T22:00:00Z"),
};

function assignment(
  overrides: Partial<Assignment> & { id: string },
): Assignment {
  return {
    jobId: "job-1",
    workerId: "worker-1",
    requesterId: "requester-1",
    status: "grabbed",
    grabbedAt: T_GRAB_1,
    variations: [],
    rejections: [],
    ...overrides,
  };
}

function timeline(
  overrides: { reopenedAt?: Date } = {},
  assignments: Assignment[] = [],
  overturnedAtById: ReadonlyMap<string, Date> = new Map(),
  locationViews: ReadonlyMap<string, AssignmentLocationViews> = new Map(),
): OperatorJobEvent[] {
  return jobEventTimeline(
    { ...{ reopenedAt: undefined, timeWindow: TIME_WINDOW }, ...overrides },
    assignments,
    overturnedAtById,
    locationViews,
  );
}

/** 只要种类、时刻、Worker 的精简视图，逐条断言用。 */
function summarize(events: OperatorJobEvent[]) {
  return events.map((event) => ({
    kind: event.kind,
    at: event.at,
    workerId: "workerId" in event ? event.workerId : undefined,
  }));
}

describe("jobEventTimeline", () => {
  it("放弃后重新放出再 Grab：事件按时间正序，两位 Worker 都在；重新放出是 Job 级事件、没有 workerId", () => {
    const events = timeline(
      { reopenedAt: T_REOPEN },
      [
        assignment({
          id: "a-1",
          status: "withdrawn",
          abandonedAt: T_ABANDON,
        }),
        assignment({
          id: "a-2",
          workerId: "worker-2",
          grabbedAt: T_GRAB_2,
        }),
      ],
    );

    expect(summarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, workerId: "worker-1" },
      { kind: "abandon", at: T_ABANDON, workerId: "worker-1" },
      { kind: "reopened", at: T_REOPEN, workerId: undefined },
      { kind: "grab", at: T_GRAB_2, workerId: "worker-2" },
    ]);
    // 放弃分档：距 Time Window 开始 5 天，≥24 小时是 light。
    const abandon = events[1];
    expect(abandon?.kind).toBe("abandon");
    expect(
      abandon?.kind === "abandon" ? abandon.abandonSeverity : undefined,
    ).toBe("light");
  });

  it("开工前的最后 24 小时内放弃是 heavy、开工后放弃是 afterStart", () => {
    const within24h = new Date("2027-01-08T08:00:00Z"); // 开始前 12 小时
    const afterStart = new Date("2027-01-08T21:00:00Z"); // 开始后 1 小时
    const events = timeline({}, [
      assignment({ id: "a-1", status: "withdrawn", abandonedAt: within24h }),
      assignment({
        id: "a-2",
        status: "withdrawn",
        abandonedAt: afterStart,
        grabbedAt: T_GRAB_2,
      }),
    ]);

    expect(
      events
        .filter(
          (event): event is Extract<OperatorJobEvent, { kind: "abandon" }> =>
            event.kind === "abandon",
        )
        .map((event) => event.abandonSeverity),
    ).toEqual(["heavy", "afterStart"]);
  });

  it("No-show 后撤销：noShow 与 noShowOverturned 都在，撤销取传入的裁定时刻", () => {
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", noShowAt: T_NO_SHOW })],
      new Map([["a-1", T_RESOLVED]]),
    );

    expect(summarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, workerId: "worker-1" },
      { kind: "noShow", at: T_NO_SHOW, workerId: "worker-1" },
      { kind: "noShowOverturned", at: T_RESOLVED, workerId: "worker-1" },
    ]);
  });

  it("No-show 没有撤销记录：只有 noShow 事件", () => {
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", noShowAt: T_NO_SHOW })],
    );

    expect(events.map((event) => event.kind)).toEqual(["grab", "noShow"]);
  });

  it("Check-in 与完工凭证带调用方传入的定位视图；调用方没传时事件不带 location", () => {
    const checkInView = {
      kind: "exact",
      meters: 120,
      mismatch: false,
    } as const;
    const evidenceView = { kind: "estimate", km: "<1" } as const;
    const withViews = timeline(
      {},
      [
        assignment({
          id: "a-1",
          checkedInAt: T_CHECK_IN,
          evidence: {
            photoRefs: ["photo-1"],
            note: { text: "Done", lang: "en" },
            submittedAt: T_EVIDENCE,
          },
        }),
      ],
      new Map(),
      new Map<string, AssignmentLocationViews>([
        ["a-1", { checkIn: checkInView, evidence: evidenceView }],
      ]),
    );

    expect(
      withViews
        .filter((event) => event.kind === "checkIn" || event.kind === "evidence")
        .map((event) => ({ kind: event.kind, location: event.location })),
    ).toEqual([
      { kind: "checkIn", location: checkInView },
      { kind: "evidence", location: evidenceView },
    ]);

    // 同样的 Assignment、调用方没传视图（脏数据兜底）：事件照常，但不带 location。
    const withoutViews = timeline(
      {},
      [
        assignment({
          id: "a-1",
          checkedInAt: T_CHECK_IN,
          evidence: {
            photoRefs: ["photo-1"],
            note: { text: "Done", lang: "en" },
            submittedAt: T_EVIDENCE,
          },
        }),
      ],
    );
    for (const event of withoutViews) {
      expect(event).not.toHaveProperty("location");
    }
  });

  it("自动 Grab：时刻取 autoGrabbedAt 并带 autoGrab 标注；手动 Grab 没有标注", () => {
    const events = timeline({}, [
      assignment({ id: "a-1", autoGrabbedAt: T_GRAB_1 }),
      assignment({ id: "a-2", workerId: "worker-2", grabbedAt: T_GRAB_2 }),
    ]);

    expect(events[0]).toEqual({
      at: T_GRAB_1,
      kind: "grab",
      workerId: "worker-1",
      autoGrab: true,
    });
    expect(events[1]).toEqual({
      at: T_GRAB_2,
      kind: "grab",
      workerId: "worker-2",
    });
  });

  it("同一时刻并列：按票面列出的顺序（grab → checkIn → noShow → reopened）", () => {
    const sameTime = new Date("2027-01-08T20:00:00Z");
    const events = timeline(
      { reopenedAt: sameTime },
      [
        assignment({
          id: "a-1",
          grabbedAt: sameTime,
          checkedInAt: sameTime,
          noShowAt: sameTime,
          status: "withdrawn",
        }),
      ],
    );

    expect(events.map((event) => event.kind)).toEqual([
      "grab",
      "checkIn",
      "noShow",
      "reopened",
    ]);
  });

  it("没有 Assignment 也没有重新放出：空时间线", () => {
    expect(timeline()).toEqual([]);
  });
});
