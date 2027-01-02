// jobEventTimeline 的业务规则（#2821/#2824/#3024，运营 Job 详情页「事件
// 记录」；R5-03 补打回与验收、重新放出操作人，#3023）：一张 Job 全部
// Assignment 的事件按时间正序合并成一条时间线，同一时刻按票面列出的顺序
//（Grab → Check-in → 完工凭证 → 打回 → 验收 → 放弃 → No-show → No-show
// 撤销 → Dispute 各动作 → 返修申请各动作 → 重新放出 → 取消）；放弃分档、
// 自动 Grab 标注、自动验收标注、定位视图原样带上（视图由调用方算好传入，
// 本函数不算距离）。已取消的单从账本推导出一条取消事件（#2824：谁取消、
// 何时、退款与 Call-out 金额）。逐条断言事件种类与顺序，不只断言长度。
import { describe, expect, it } from "vitest";

import { abandonmentVariationRefundEntries } from "../core/abandonment-variation-refund";
import type { DisputeRecord } from "../core/dispute";
import type { LedgerEntry } from "../core/ledger";
import type { Assignment, Job, JobStatus, TopUp } from "../core/ports";
import type { WarrantyClaim, WarrantyRepair } from "../core/warranty-claim";
import {
  jobEventTimeline,
  type AssignmentLocationViews,
  type CancelRefundOutcomes,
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
  overrides: {
    reopenedAt?: Date;
    status?: JobStatus;
    publishedBy?: string;
  } = {},
  assignments: Assignment[] = [],
  ledger: readonly LedgerEntry[] = [],
  overturnedAtById: ReadonlyMap<string, Date> = new Map(),
  locationViews: ReadonlyMap<string, AssignmentLocationViews> = new Map(),
  disputeById: ReadonlyMap<string, DisputeRecord> = new Map(),
  claimsById: ReadonlyMap<string, readonly WarrantyClaim[]> = new Map(),
  refundOutcomes?: CancelRefundOutcomes,
  repairs: readonly WarrantyRepair[] = [],
): OperatorJobEvent[] {
  return jobEventTimeline(
    {
      ...{
        id: "job-1",
        requesterId: "requester-1",
        publishedBy: undefined,
        reopenedAt: undefined,
        status: "grabbed" as JobStatus,
        timeWindow: TIME_WINDOW,
      },
      ...overrides,
    },
    assignments,
    ledger,
    overturnedAtById,
    locationViews,
    disputeById,
    claimsById,
    refundOutcomes,
    repairs,
  );
}

/** 只要种类、时刻、Worker 的精简视图，逐条断言用。打回 / 重新放出的
 * 相关人是发单方（byUserId），toEqual 忽略 undefined 键，两类共用。 */
function summarize(events: OperatorJobEvent[]) {
  return events.map((event) => ({
    kind: event.kind,
    at: event.at,
    workerId: "workerId" in event ? event.workerId : undefined,
    byUserId: "byUserId" in event ? event.byUserId : undefined,
  }));
}

/** #3024 的精简视图：种类、时刻、操作人（actor 行）或系统标记。 */
function actorSummarize(events: OperatorJobEvent[]) {
  return events.map((event) => ({
    kind: event.kind,
    at: event.at,
    actorId: "actorId" in event ? event.actorId : undefined,
    system: "system" in event ? true : undefined,
  }));
}

describe("jobEventTimeline", () => {
  it("放弃后重新放出再 Grab：事件按时间正序，两位 Worker 都在；重新放出是 Job 级事件、没有 workerId", () => {
    const events = timeline({ reopenedAt: T_REOPEN }, [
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
    ]);

    expect(summarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, workerId: "worker-1" },
      { kind: "abandon", at: T_ABANDON, workerId: "worker-1" },
      { kind: "reopened", at: T_REOPEN, workerId: undefined, byUserId: "requester-1" },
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
      [],
      new Map([["a-1", T_RESOLVED]]),
    );

    expect(summarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, workerId: "worker-1" },
      { kind: "noShow", at: T_NO_SHOW, workerId: "worker-1" },
      { kind: "noShowOverturned", at: T_RESOLVED, workerId: "worker-1" },
    ]);
  });

  it("No-show 没有撤销记录：只有 noShow 事件", () => {
    const events = timeline({}, [
      assignment({ id: "a-1", status: "withdrawn", noShowAt: T_NO_SHOW }),
    ]);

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
      [],
      new Map(),
      new Map<string, AssignmentLocationViews>([
        ["a-1", { checkIn: checkInView, evidence: evidenceView }],
      ]),
    );

    expect(
      withViews
        .filter(
          (event) => event.kind === "checkIn" || event.kind === "evidence",
        )
        .map((event) => ({ kind: event.kind, location: event.location })),
    ).toEqual([
      { kind: "checkIn", location: checkInView },
      { kind: "evidence", location: evidenceView },
    ]);

    // 同样的 Assignment、调用方没传视图（脏数据兜底）：事件照常，但不带 location。
    const withoutViews = timeline({}, [
      assignment({
        id: "a-1",
        checkedInAt: T_CHECK_IN,
        evidence: {
          photoRefs: ["photo-1"],
          note: { text: "Done", lang: "en" },
          submittedAt: T_EVIDENCE,
        },
      }),
    ]);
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
    const events = timeline({ reopenedAt: sameTime }, [
      assignment({
        id: "a-1",
        grabbedAt: sameTime,
        checkedInAt: sameTime,
        noShowAt: sameTime,
        status: "withdrawn",
      }),
    ]);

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

// R5-03（#3023）：打回与验收。两类都来自 Assignment 的字段（rejections[]
// 与 acceptedAt），手动 / 自动没有落库、按「距最近一次提交满 72 小时
// 窗口」推断；重新放出的操作人取发布人。
describe("jobEventTimeline 的验收与打回（R5-03，#3023）", () => {
  const evidence = (submittedAt: Date) => ({
    photoRefs: ["photo-1"],
    note: { text: "Done", lang: "en" as const },
    submittedAt,
  });

  it("验收：事件取 acceptedAt，超过 72 小时窗口标为自动验收，窗口内是手动", () => {
    // 提交后 1 小时就验收：在 72 小时窗口内，手动（相关人是发单方，由
    // 路由按下发数据取）。
    const manual = timeline({}, [
      assignment({
        id: "a-1",
        status: "accepted",
        evidence: evidence(T_EVIDENCE),
        acceptedAt: new Date("2027-01-09T01:00:00Z"),
      }),
    ]);
    expect(manual).toEqual([
      { at: T_GRAB_1, kind: "grab", workerId: "worker-1" },
      { at: T_EVIDENCE, kind: "evidence", workerId: "worker-1" },
      { at: new Date("2027-01-09T01:00:00Z"), kind: "accepted", auto: false },
    ]);

    // 提交后 73 小时（= 72 小时窗口 + 调度器一轮）：自动验收。
    const auto = timeline({}, [
      assignment({
        id: "a-1",
        status: "accepted",
        evidence: evidence(T_EVIDENCE),
        acceptedAt: new Date("2027-01-12T01:00:00Z"),
      }),
    ]);
    expect(auto.at(-1)).toEqual({
      at: new Date("2027-01-12T01:00:00Z"),
      kind: "accepted",
      auto: true,
    });

    // 恰好满 72 小时（调度器到期判定用 >=，推断同口径）也算自动。
    const exactlyDue = timeline({}, [
      assignment({
        id: "a-1",
        status: "accepted",
        evidence: evidence(T_EVIDENCE),
        acceptedAt: new Date("2027-01-12T00:00:00Z"),
      }),
    ]);
    expect(exactlyDue.at(-1)).toEqual({
      at: new Date("2027-01-12T00:00:00Z"),
      kind: "accepted",
      auto: true,
    });

    // evidence 缺失（脏数据）无从比时刻，按手动显示。
    const noEvidence = timeline({}, [
      assignment({
        id: "a-1",
        status: "accepted",
        acceptedAt: new Date("2027-01-12T01:00:00Z"),
      }),
    ]);
    expect(noEvidence).toEqual([
      { at: T_GRAB_1, kind: "grab", workerId: "worker-1" },
      { at: new Date("2027-01-12T01:00:00Z"), kind: "accepted", auto: false },
    ]);
  });

  it("两次打回：每条 rejection 一行，时间取 rejectedAt、按时间正序；相关人是发单方", () => {
    const T_REJECT_1 = new Date("2027-01-09T06:00:00Z");
    const T_REJECT_2 = new Date("2027-01-09T12:00:00Z");
    // 真实流程：提交 → 打回 → 重交（evidence 整个被最后一次覆盖）→
    // 再打回 → 再重交 → 验收。rejections 故意按倒序给，证明输出按
    // rejectedAt 排序而不是数组顺序。
    const events = timeline({}, [
      assignment({
        id: "a-1",
        status: "evidenceSubmitted",
        evidence: evidence(new Date("2027-01-10T00:00:00Z")),
        rejections: [
          {
            reason: { text: "Back yard not touched", lang: "en" },
            photoRefs: ["rejection-2"],
            rejectedAt: T_REJECT_2,
          },
          {
            reason: { text: "Hedge uneven", lang: "en" },
            photoRefs: ["rejection-1"],
            rejectedAt: T_REJECT_1,
          },
        ],
      }),
    ]);
    // 打回是发单方的动作（#3327）：相关人是发单方，不是 Worker——
    // 与验收行同口径；fixture 没设 publishedBy，回落 requesterId。
    expect(summarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, workerId: "worker-1" },
      { kind: "rejected", at: T_REJECT_1, byUserId: "requester-1" },
      { kind: "rejected", at: T_REJECT_2, byUserId: "requester-1" },
      // 只记录最后一次重交，完工凭证行在打回之后。
      { kind: "evidence", at: new Date("2027-01-10T00:00:00Z"), workerId: "worker-1" },
    ]);
    // 打回理由（#3319）随行下发：详情列显示原文，先断言两行都在，
    // 再逐行断言理由对应各自的 rejection（不是共用一条）。
    expect(events.filter((e) => e.kind === "rejected")).toEqual([
      {
        at: T_REJECT_1,
        kind: "rejected",
        byUserId: "requester-1",
        reason: "Hedge uneven",
      },
      {
        at: T_REJECT_2,
        kind: "rejected",
        byUserId: "requester-1",
        reason: "Back yard not touched",
      },
    ]);
  });

  it("打回带 rejectedBy 时 rejected 事件带同一个 actorId（#3797）；不带（旧数据）时事件上没有 actorId 键", () => {
    const T_REJECT_1 = new Date("2027-01-09T06:00:00Z");
    const T_REJECT_2 = new Date("2027-01-09T12:00:00Z");
    // 真实流程：提交 → 打回 → 重交 → 再打回 → 再重交。rejections 按
    // rejectedAt 正序给（与落库顺序一致）。
    const events = timeline({}, [
      assignment({
        id: "a-1",
        status: "evidenceSubmitted",
        evidence: evidence(new Date("2027-01-10T00:00:00Z")),
        rejections: [
          // 第一次打回是 #3796 之后落的库：记了动手的 Member（个人单是
          // 发单人本人），事件原样带出。
          {
            reason: { text: "Hedge uneven", lang: "en" },
            photoRefs: ["rejection-1"],
            rejectedAt: T_REJECT_1,
            rejectedBy: "member-a",
          },
          // 第二次打回是旧数据口径：没有 rejectedBy。
          {
            reason: { text: "Back yard not touched", lang: "en" },
            photoRefs: ["rejection-2"],
            rejectedAt: T_REJECT_2,
          },
        ],
      }),
    ]);
    // 直接看事件对象（summarize 只摘 workerId / byUserId，看不到 actorId）：
    // 先断言两行都在，再逐行比对。
    const rejected = events.filter((e) => e.kind === "rejected");
    expect(rejected).toHaveLength(2);
    expect(rejected[0]).toEqual({
      at: T_REJECT_1,
      kind: "rejected",
      byUserId: "requester-1",
      reason: "Hedge uneven",
      actorId: "member-a",
    });
    expect(rejected[1]).toEqual({
      at: T_REJECT_2,
      kind: "rejected",
      byUserId: "requester-1",
      reason: "Back yard not touched",
    });
    // toEqual 把值为 undefined 的键和没有这个键看成相等，键在不在要单独断言。
    expect("actorId" in rejected[0]!).toBe(true);
    expect("actorId" in rejected[1]!).toBe(false);
  });

  it("返工后每次提交完工凭证都出行：打回快照补上历史行、按时间正序；历史行不带定位（#3327）", () => {
    const T_SUBMIT_1 = new Date("2027-01-09T00:00:00Z");
    const T_SUBMIT_2 = new Date("2027-01-10T00:00:00Z");
    const T_REJECT = new Date("2027-01-09T06:00:00Z");
    const events = timeline(
      {},
      [
        assignment({
          id: "a-1",
          status: "evidenceSubmitted",
          // 重交覆盖：当前 evidence 已是第二次提交。
          evidence: evidence(T_SUBMIT_2),
          rejections: [
            {
              reason: { text: "Hedge uneven", lang: "en" },
              photoRefs: ["rejection-1"],
              rejectedAt: T_REJECT,
              // 打回时快照的那一版提交时刻：第一次提交在 00:00。
              evidenceSubmittedAt: T_SUBMIT_1,
            },
          ],
        }),
      ],
      [],
      new Map(),
      new Map<string, AssignmentLocationViews>([
        [
          "a-1",
          { evidence: { kind: "estimate", km: "<1" } as const },
        ],
      ]),
    );
    // 第一次提交（打回快照）→ 打回 → 第二次提交（当前 evidence），
    // 按时间正序：两次提交都在时间线上。
    expect(summarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, workerId: "worker-1" },
      { kind: "evidence", at: T_SUBMIT_1, workerId: "worker-1" },
      { kind: "rejected", at: T_REJECT, byUserId: "requester-1" },
      { kind: "evidence", at: T_SUBMIT_2, workerId: "worker-1" },
    ]);
    // 历史行没有定位可核（evidence 已被覆盖，打回快照只有提交时刻）：
    // 即使调用方传了视图也不带 location；当前提交那行照常带。
    expect(
      events.filter((event) => event.kind === "evidence").map(
        (event) => ({ location: event.location }),
      ),
    ).toEqual([{ location: undefined }, { location: { kind: "estimate", km: "<1" } }]);
  });

  it("快照时刻等于当前提交（打回后未重交的脏数据）：只出一行，不重复", () => {
    const T_SUBMIT = new Date("2027-01-09T00:00:00Z");
    const T_REJECT = new Date("2027-01-09T06:00:00Z");
    const events = timeline({}, [
      assignment({
        id: "a-1",
        // 打回后还没重交：evidence 还是被打回的那一版，快照时刻与它相同。
        status: "rejected",
        evidence: evidence(T_SUBMIT),
        rejections: [
          {
            reason: { text: "Hedge uneven", lang: "en" },
            photoRefs: ["rejection-1"],
            rejectedAt: T_REJECT,
            evidenceSubmittedAt: T_SUBMIT,
          },
        ],
      }),
    ]);
    // 完工凭证行只有一行（当前 evidence），不会和快照行重复。
    expect(events.filter((event) => event.kind === "evidence")).toEqual([
      { at: T_SUBMIT, kind: "evidence", workerId: "worker-1" },
    ]);
    expect(summarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, workerId: "worker-1" },
      { kind: "evidence", at: T_SUBMIT, workerId: "worker-1" },
      { kind: "rejected", at: T_REJECT, byUserId: "requester-1" },
    ]);
  });

  it("旧数据打回没有快照时刻（evidenceSubmittedAt 缺失）：只有当前提交一行（#3327）", () => {
    const T_SUBMIT_2 = new Date("2027-01-10T00:00:00Z");
    const T_REJECT = new Date("2027-01-09T06:00:00Z");
    const events = timeline({}, [
      assignment({
        id: "a-1",
        status: "evidenceSubmitted",
        evidence: evidence(T_SUBMIT_2),
        rejections: [
          {
            reason: { text: "Hedge uneven", lang: "en" },
            photoRefs: ["rejection-1"],
            rejectedAt: T_REJECT,
            // 旧数据没有这个键，被覆盖的提交时刻补不回。
          },
        ],
      }),
    ]);
    expect(summarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, workerId: "worker-1" },
      { kind: "rejected", at: T_REJECT, byUserId: "requester-1" },
      { kind: "evidence", at: T_SUBMIT_2, workerId: "worker-1" },
    ]);
  });

  // 多次提交标序号（#3422）：同一 Assignment 的提交（当前 evidence +
  // 打回快照补出的历史提交）按提交时刻升序编 submissionNo 1..n，方便
  // 运营看出是第几次；只提交一次不加序号，序号按 Assignment 编而不是
  // 整张 Job 编。
  it("同一 Assignment 两次提交按提交时刻编 submissionNo 1、2（#3422）", () => {
    const T_SUBMIT_1 = new Date("2027-01-09T00:00:00Z");
    const T_SUBMIT_2 = new Date("2027-01-10T00:00:00Z");
    const T_REJECT = new Date("2027-01-09T06:00:00Z");
    const events = timeline({}, [
      assignment({
        id: "a-1",
        status: "evidenceSubmitted",
        evidence: evidence(T_SUBMIT_2),
        rejections: [
          {
            reason: { text: "Hedge uneven", lang: "en" },
            photoRefs: ["rejection-1"],
            rejectedAt: T_REJECT,
            evidenceSubmittedAt: T_SUBMIT_1,
          },
        ],
      }),
    ]);
    // 历史行（快照）是第 1 次、当前提交是第 2 次：toEqual 全字段比对，
    // submissionNo 缺失或编错都会红。
    expect(events.filter((event) => event.kind === "evidence")).toEqual([
      { at: T_SUBMIT_1, kind: "evidence", workerId: "worker-1", submissionNo: 1 },
      { at: T_SUBMIT_2, kind: "evidence", workerId: "worker-1", submissionNo: 2 },
    ]);
  });

  // 同刻并列按业务先后排（#3934，#3917 拆 2）：打回与下一次提交落在同一
  // 毫秒时，只看票面顺序（完工凭证在打回之前）会把第 2 次提交排到打回
  // 前面——同一个 Assignment 的凭证行与打回行先比业务序号（第 n 次提交
  // 2n−1、第 n 次打回 2n），第 n 次打回一定在第 n+1 次提交之前。
  /** 种类 + 提交序号的精简视图：断言整条时间线的先后用。 */
  const order = (events: OperatorJobEvent[]) =>
    events.map((event) =>
      event.kind === "evidence" && event.submissionNo !== undefined
        ? `evidence #${event.submissionNo}`
        : event.kind,
    );
  /** 一条带快照的打回：rejectedAt 与被它覆盖的那版提交时刻。 */
  const rejection = (rejectedAt: Date, evidenceSubmittedAt: Date) => ({
    reason: { text: "Hedge uneven", lang: "en" as const },
    photoRefs: ["rejection-1"],
    rejectedAt,
    evidenceSubmittedAt,
  });

  it("打回与第 2 次提交凭证同一毫秒时，打回在前、第 1 次凭证在最前（#3934）", () => {
    const T_SUBMIT_1 = new Date("2027-01-09T00:00:00Z");
    const T_SAME = new Date("2027-01-10T00:00:00Z");
    const events = timeline({}, [
      assignment({
        id: "a-1",
        status: "evidenceSubmitted",
        evidence: evidence(T_SAME),
        rejections: [
          {
            reason: { text: "Hedge uneven", lang: "en" },
            photoRefs: ["rejection-1"],
            rejectedAt: T_SAME,
            evidenceSubmittedAt: T_SUBMIT_1,
          },
        ],
      }),
    ]);
    // toEqual 全字段比对：打回与第 2 次提交的时刻是同一个值、顺序却是
    // 打回在前，时刻改了或顺序反了都会红。
    expect(events).toEqual([
      { at: T_GRAB_1, kind: "grab", workerId: "worker-1" },
      { at: T_SUBMIT_1, kind: "evidence", workerId: "worker-1", submissionNo: 1 },
      {
        at: T_SAME,
        kind: "rejected",
        byUserId: "requester-1",
        reason: "Hedge uneven",
      },
      { at: T_SAME, kind: "evidence", workerId: "worker-1", submissionNo: 2 },
    ]);
  });

  it("两次打回各与相邻的提交同刻：第 n 次打回都排在第 n+1 次提交之前（#3934）", () => {
    const T_SUBMIT_1 = new Date("2027-01-09T00:00:00Z");
    const T_SUBMIT_2 = new Date("2027-01-10T00:00:00Z");
    const T_SUBMIT_3 = new Date("2027-01-11T00:00:00Z");
    const events = timeline({}, [
      assignment({
        id: "a-1",
        status: "evidenceSubmitted",
        evidence: evidence(T_SUBMIT_3),
        rejections: [
          rejection(T_SUBMIT_2, T_SUBMIT_1),
          rejection(T_SUBMIT_3, T_SUBMIT_2),
        ],
      }),
    ]);
    // 第 1 次打回与第 2 次提交同刻、第 2 次打回与第 3 次提交同刻：整条
    // 时间线按 提交 → 打回 → 提交 → 打回 → 提交 交替。
    expect(order(events)).toEqual([
      "grab",
      "evidence #1",
      "rejected",
      "evidence #2",
      "rejected",
      "evidence #3",
    ]);
  });

  it("不同 Assignment 的凭证与打回同一毫秒时不比业务序号，仍按票面顺序凭证在前（#3934）", () => {
    const T_SAME = new Date("2027-01-10T00:00:00Z");
    const events = timeline({}, [
      assignment({
        id: "a-1",
        status: "evidenceSubmitted",
        evidence: evidence(T_SAME),
        rejections: [
          {
            reason: { text: "Hedge uneven", lang: "en" },
            photoRefs: ["rejection-1"],
            rejectedAt: new Date("2027-01-09T06:00:00Z"),
            evidenceSubmittedAt: new Date("2027-01-09T00:00:00Z"),
          },
        ],
      }),
      assignment({
        id: "a-2",
        workerId: "worker-2",
        status: "rejected",
        rejections: [
          {
            reason: { text: "Edge not trimmed", lang: "en" },
            photoRefs: ["rejection-2"],
            rejectedAt: T_SAME,
            evidenceSubmittedAt: new Date("2027-01-08T00:00:00Z"),
          },
        ],
      }),
    ]);
    // 序号按 Assignment 编（#3422）：a-1 的第 2 次提交（序号 3）与 a-2
    // 的第 1 次打回（序号 2）同刻时不比序号，按票面顺序凭证在前。
    expect(order(events)).toEqual([
      "grab",
      "grab",
      "evidence",
      "evidence #1",
      "rejected",
      "evidence #2",
      "rejected",
    ]);
  });

  it("提交与打回它自己的那一次同刻：第 n 次打回排在第 n 次提交之后（#3934）", () => {
    const T_SUBMIT_1 = new Date("2027-01-09T00:00:00Z");
    const T_SUBMIT_2 = new Date("2027-01-10T00:00:00Z");
    const T_SUBMIT_3 = new Date("2027-01-11T00:00:00Z");
    const events = timeline({}, [
      assignment({
        id: "a-1",
        status: "evidenceSubmitted",
        evidence: evidence(T_SUBMIT_3),
        // 第 1 次打回与第 1 次提交同刻、第 2 次打回与第 2 次提交同刻。
        rejections: [
          rejection(T_SUBMIT_1, T_SUBMIT_1),
          rejection(T_SUBMIT_2, T_SUBMIT_2),
        ],
      }),
    ]);
    // 与上一条合起来锁住整条链：第 n 次提交 < 第 n 次打回 < 第 n+1 次
    // 提交；打回序号不随下标走（都按第 1 次算）时第 2 次打回会跑到第 2
    // 次提交前面。
    expect(order(events)).toEqual([
      "grab",
      "evidence #1",
      "rejected",
      "evidence #2",
      "rejected",
      "evidence #3",
    ]);
  });

  it("单次提交的 Assignment 不带 submissionNo（#3422）", () => {
    const T_SUBMIT = new Date("2027-01-09T00:00:00Z");
    const events = timeline({}, [
      assignment({
        id: "a-1",
        status: "evidenceSubmitted",
        evidence: evidence(T_SUBMIT),
      }),
    ]);
    expect(events.filter((event) => event.kind === "evidence")).toEqual([
      { at: T_SUBMIT, kind: "evidence", workerId: "worker-1" },
    ]);
  });

  it("两个 Assignment 各提交一次：各编各的，都不带 submissionNo（#3422）", () => {
    const T_SUBMIT_1 = new Date("2027-01-09T00:00:00Z");
    const T_SUBMIT_2 = new Date("2027-01-11T00:00:00Z");
    const events = timeline({ reopenedAt: T_REOPEN }, [
      assignment({
        id: "a-1",
        status: "withdrawn",
        abandonedAt: T_ABANDON,
        evidence: evidence(T_SUBMIT_1),
      }),
      assignment({
        id: "a-2",
        workerId: "worker-2",
        grabbedAt: T_GRAB_2,
        status: "evidenceSubmitted",
        evidence: evidence(T_SUBMIT_2),
      }),
    ]);
    // 第二个 Worker 的第一次提交仍是第 1 次：序号不跨 Assignment 累计。
    expect(events.filter((event) => event.kind === "evidence")).toEqual([
      { at: T_SUBMIT_1, kind: "evidence", workerId: "worker-1" },
      { at: T_SUBMIT_2, kind: "evidence", workerId: "worker-2" },
    ]);
  });

  it("重新放出：操作人取发布人（publishedBy 优先，普通单回落 requesterId）", () => {
    const org = timeline({ reopenedAt: T_REOPEN, publishedBy: "member-9" }, []);
    expect(org).toEqual([
      { at: T_REOPEN, kind: "reopened", byUserId: "member-9" },
    ]);
    const plain = timeline({ reopenedAt: T_REOPEN }, []);
    expect(plain).toEqual([
      { at: T_REOPEN, kind: "reopened", byUserId: "requester-1" },
    ]);
  });

  // #3318：验收方式落库后按落库值显示；只有旧数据（无键）才按 72h
  // 窗口推断——边界期手动验收不再被标成自动。
  it("验收方式落库：acceptanceMethod 优先于 72h 窗口推断，缺失时仍推断", () => {
    // 落库 manual、但已超过 72 小时窗口（旧推断的已知边界）：按手动
    // 显示，这是本票要修的行为。
    const manualBeyondWindow = timeline({}, [
      assignment({
        id: "a-1",
        status: "accepted",
        evidence: evidence(T_EVIDENCE),
        acceptedAt: new Date("2027-01-12T01:00:00Z"),
        acceptanceMethod: "manual",
      }),
    ]);
    expect(manualBeyondWindow.at(-1)).toEqual({
      at: new Date("2027-01-12T01:00:00Z"),
      kind: "accepted",
      auto: false,
    });

    // 落库 auto、但还在窗口内（自动推进也落库）：按自动显示。
    const autoWithinWindow = timeline({}, [
      assignment({
        id: "a-1",
        status: "accepted",
        evidence: evidence(T_EVIDENCE),
        acceptedAt: new Date("2027-01-09T01:00:00Z"),
        acceptanceMethod: "auto",
      }),
    ]);
    expect(autoWithinWindow.at(-1)).toEqual({
      at: new Date("2027-01-09T01:00:00Z"),
      kind: "accepted",
      auto: true,
    });

    // 旧数据没有 acceptanceMethod：仍按 72h 窗口推断（超窗 → 自动）。
    const legacyBeyondWindow = timeline({}, [
      assignment({
        id: "a-1",
        status: "accepted",
        evidence: evidence(T_EVIDENCE),
        acceptedAt: new Date("2027-01-12T01:00:00Z"),
      }),
    ]);
    expect(legacyBeyondWindow.at(-1)).toEqual({
      at: new Date("2027-01-12T01:00:00Z"),
      kind: "accepted",
      auto: true,
    });
  });

  // #3797 拆 2（ACC-021）：手动验收的操作成员（acceptedBy，#3796 落库）
  // 随验收行带出，路由显示「成员名 · 企业名」。键在不在要和存储一致：
  // toEqual 把值为 undefined 的键和没有这个键看成相等，逐个单独断言。
  it("手动验收带 acceptedBy 时 accepted 事件带同一个 actorId（#3797 拆 2）；没有（旧数据）时事件上没有 actorId 键", () => {
    const T_ACCEPTED = new Date("2027-01-12T01:00:00Z");
    const acceptedEvent = (overrides: Partial<Assignment>) =>
      timeline({}, [
        assignment({
          id: "a-1",
          status: "accepted",
          evidence: evidence(T_EVIDENCE),
          acceptedAt: T_ACCEPTED,
          ...overrides,
        }),
      ]).at(-1);

    // #3796 之后手动验收落的库：带动手的 Member，事件原样带出。
    const manual = acceptedEvent({
      acceptanceMethod: "manual",
      acceptedBy: "member-b",
    });
    expect(manual).toEqual({
      at: T_ACCEPTED,
      kind: "accepted",
      auto: false,
      actorId: "member-b",
    });
    expect(Object.hasOwn(manual!, "actorId")).toBe(true);

    // 旧数据没有 acceptedBy：只带 auto，没有这个键（路由回落企业名）。
    const legacy = acceptedEvent({ acceptanceMethod: "manual" });
    expect(legacy).toEqual({ at: T_ACCEPTED, kind: "accepted", auto: false });
    expect(Object.hasOwn(legacy!, "actorId")).toBe(false);
  });

  it("自动验收行不带操作成员（#3797 拆 2）：落库 auto 或按窗口推断为自动时事件上都没有 actorId 键，即便 assignment 上留着 acceptedBy", () => {
    const T_ACCEPTED = new Date("2027-01-12T01:00:00Z");
    const acceptedEvent = (overrides: Partial<Assignment>) =>
      timeline({}, [
        assignment({
          id: "a-1",
          status: "accepted",
          evidence: evidence(T_EVIDENCE),
          acceptedAt: T_ACCEPTED,
          ...overrides,
        }),
      ]).at(-1);

    // 72h 自动验收不写 acceptedBy：没有这个键。
    const auto = acceptedEvent({ acceptanceMethod: "auto" });
    expect(auto).toEqual({ at: T_ACCEPTED, kind: "accepted", auto: true });
    expect(Object.hasOwn(auto!, "actorId")).toBe(false);

    // 自动验收行上一律不带成员（相关人是「System」）：assignment 上即使
    // 留着 acceptedBy 也不带出去。
    const autoWithLeftover = acceptedEvent({
      acceptanceMethod: "auto",
      acceptedBy: "member-b",
    });
    expect(autoWithLeftover).toEqual({
      at: T_ACCEPTED,
      kind: "accepted",
      auto: true,
    });
    expect(Object.hasOwn(autoWithLeftover!, "actorId")).toBe(false);

    // 旧数据没有 acceptanceMethod、超窗推断为自动：同样不带。
    const inferredAuto = acceptedEvent({ acceptedBy: "member-b" });
    expect(inferredAuto).toEqual({
      at: T_ACCEPTED,
      kind: "accepted",
      auto: true,
    });
    expect(Object.hasOwn(inferredAuto!, "actorId")).toBe(false);
  });

  // #3318：每轮重新放出各一行。时刻落在被放出的 No-show Assignment
  // 上；job.reopenedAt 与任何一条的 reopenedAt 相等时不再重复推。
  it("重新放出两次：两条 Assignment 各带 reopenedAt 推两行；job.reopenedAt 等于其中一轮时不重复；旧数据只有 job.reopenedAt 时一行", () => {
    const T_REOPEN_1 = new Date("2027-01-03T06:00:00Z");
    const T_REOPEN_2 = new Date("2027-01-05T06:00:00Z");
    const noShowOf = (id: string, noShowAt: Date, reopenedAt?: Date) =>
      assignment({
        id,
        workerId: id === "a-1" ? "worker-1" : "worker-2",
        status: "withdrawn",
        noShowAt,
        ...(reopenedAt === undefined ? {} : { reopenedAt }),
      });

    // 新数据两轮：job.reopenedAt 等于第二轮（最后一轮）的时刻，
    // 不重复推——只显示两条 Assignment 的行。
    const twoRounds = timeline(
      { reopenedAt: T_REOPEN_2, status: "open" },
      [noShowOf("a-1", T_NO_SHOW, T_REOPEN_1), noShowOf("a-2", T_NO_SHOW, T_REOPEN_2)],
    );
    expect(
      twoRounds.filter((event) => event.kind === "reopened"),
    ).toEqual([
      { at: T_REOPEN_1, kind: "reopened", byUserId: "requester-1" },
      { at: T_REOPEN_2, kind: "reopened", byUserId: "requester-1" },
    ]);

    // 旧数据：Assignment 都没有 reopenedAt，只有 job.reopenedAt——
    // 照旧推一行，不报错。
    const legacy = timeline(
      { reopenedAt: T_REOPEN_1, status: "open" },
      [noShowOf("a-1", T_NO_SHOW)],
    );
    expect(legacy.filter((event) => event.kind === "reopened")).toEqual([
      { at: T_REOPEN_1, kind: "reopened", byUserId: "requester-1" },
    ]);
  });
});

// #2824：已取消 Job 的「取消」事件——谁取消、何时、退款与 Call-out 金额
// 全部从账本与 Assignment 推导（不加字段、不加迁移）。五种取消组合 +
// 降价 / 放弃 memo 的排除，逐条断言 by / at / refundCents / callOutCents /
// fullRefund。
describe("jobEventTimeline 的取消事件（#2824）", () => {
  const T_CANCEL = new Date("2027-01-08T21:00:00Z");
  const T_NO_SHOW = new Date("2027-01-08T20:30:00Z");
  // 自动取消时限 = min(判定 + 2h, Time Window 结束)：这里结束 22:00 更早。
  const T_AUTO_CANCEL = new Date("2027-01-08T22:00:00Z");
  const T_PRE_GRAB_CANCEL = new Date("2027-01-08T18:00:00Z");

  /** 取消会写的分录（默认形状 = 整单退给 Requester 那条）。 */
  function entry(
    overrides: Partial<LedgerEntry> & { id: string; memo: string },
  ): LedgerEntry {
    return {
      at: T_CANCEL,
      from: "SECURED:job-1",
      to: "REQUESTER:requester-1",
      amount: 12_000,
      jobId: "job-1",
      ...overrides,
    };
  }

  function cancelOf(
    events: OperatorJobEvent[],
  ): Extract<OperatorJobEvent, { kind: "cancel" }> {
    const cancel = events.find((event) => event.kind === "cancel");
    if (cancel === undefined) {
      throw new Error("fixture：这张 Job 应有取消事件");
    }
    return cancel;
  }

  it("Grab 前取消：Requester、价格与 Service Fee 全退，没有 Call-out", () => {
    // 账本三笔退款分录（含支付手续费，ADR 0033）：12000 + 600 + 370
    // = 12970，全额退款判定按三项合计（#2996）。
    const events = timeline(
      { status: "cancelled" },
      [],
      [
        entry({
          id: "l-1",
          memo: "Refund Secured Amount",
          at: T_PRE_GRAB_CANCEL,
        }),
        entry({
          id: "l-2",
          memo: "Refund Service Fee",
          amount: 600,
          from: "FEE",
          at: T_PRE_GRAB_CANCEL,
        }),
        entry({
          id: "l-3",
          memo: "Refund Payment Fee",
          amount: 370,
          from: "PAYMENT_FEE",
          at: T_PRE_GRAB_CANCEL,
        }),
      ],
    );

    expect(cancelOf(events)).toEqual({
      at: T_PRE_GRAB_CANCEL,
      kind: "cancel",
      by: "requester",
      refundCents: 12_970,
      callOutCents: 0,
      fullRefund: true,
      // 没传网关退款结果时维持旧行为：按已退显示（#3327）。
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });
  });

  it("Grab 前取消：事件时刻按 FULL_REFUND_MEMOS 取，含 Refund Payment Fee（#2996）", () => {
    const later = new Date(T_PRE_GRAB_CANCEL.getTime() + 1_000);
    const events = timeline(
      { status: "cancelled" },
      [],
      [
        entry({
          id: "l-1",
          memo: "Refund Secured Amount",
          at: T_PRE_GRAB_CANCEL,
        }),
        entry({
          id: "l-2",
          memo: "Refund Payment Fee",
          amount: 370,
          from: "PAYMENT_FEE",
          at: later,
        }),
      ],
    );
    expect(cancelOf(events)).toMatchObject({ at: later, refundCents: 12_370 });
  });

  it("Check-in 后 Requester 取消：退款 + Call-out Fee，不是全额退款", () => {
    const events = timeline(
      { status: "cancelled" },
      [assignment({ id: "a-1", status: "withdrawn" })],
      [
        entry({
          id: "l-1",
          memo: "Call-out Fee",
          amount: 3_000,
          to: "PAYABLE:worker-1",
        }),
        entry({ id: "l-2", memo: "Refund", amount: 9_000 }),
      ],
    );

    expect(cancelOf(events)).toEqual({
      at: T_CANCEL,
      kind: "cancel",
      by: "requester",
      refundCents: 9_000,
      callOutCents: 3_000,
      fullRefund: false,
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });
  });

  it("No-show 后到点自动取消：系统自动取消、全额退款；截止前 Requester 手动取消仍显示 Requester", () => {
    const judged = assignment({
      id: "a-1",
      status: "withdrawn",
      noShowAt: T_NO_SHOW,
    });
    // 账本三笔退款分录（含支付手续费，ADR 0033）：全额退款按三项合计
    // 12970（#2996）。
    const entries = [
      entry({ id: "l-1", memo: "Refund Secured Amount", at: T_AUTO_CANCEL }),
      entry({
        id: "l-2",
        memo: "Refund Service Fee",
        amount: 600,
        from: "FEE",
        at: T_AUTO_CANCEL,
      }),
      entry({
        id: "l-3",
        memo: "Refund Payment Fee",
        amount: 370,
        from: "PAYMENT_FEE",
        at: T_AUTO_CANCEL,
      }),
    ];

    // 到点（时限 22:00）：系统自动取消。
    expect(
      cancelOf(timeline({ status: "cancelled" }, [judged], entries)),
    ).toEqual({
      at: T_AUTO_CANCEL,
      kind: "cancel",
      by: "system",
      refundCents: 12_970,
      callOutCents: 0,
      fullRefund: true,
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });

    // 截止前 Requester 手动取消（同一资金路径，同为全额退款，ADR 0022）。
    const manual = entries.map((e) => ({ ...e, at: T_CANCEL }));
    expect(
      cancelOf(timeline({ status: "cancelled" }, [judged], manual)),
    ).toEqual({
      at: T_CANCEL,
      kind: "cancel",
      by: "requester",
      refundCents: 12_970,
      callOutCents: 0,
      fullRefund: true,
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });
  });

  it("Worker 免责退出：by 是 worker、workerId 是该 Assignment 的 Worker（分录与 Requester 取消完全相同）", () => {
    const events = timeline(
      { status: "cancelled" },
      [
        assignment({
          id: "a-1",
          status: "withdrawn",
          variations: [
            {
              amount: 2_000,
              status: "rejected",
              note: { text: "More work", lang: "en" },
              proposedAt: T_GRAB_1,
              respondedAt: T_CANCEL,
              withdrawnAt: T_CANCEL,
            },
          ],
        }),
      ],
      [
        entry({
          id: "l-1",
          memo: "Call-out Fee",
          amount: 3_000,
          to: "PAYABLE:worker-1",
        }),
        entry({ id: "l-2", memo: "Refund", amount: 9_000 }),
      ],
    );

    expect(cancelOf(events)).toEqual({
      at: T_CANCEL,
      kind: "cancel",
      by: "worker",
      workerId: "worker-1",
      refundCents: 9_000,
      callOutCents: 3_000,
      fullRefund: false,
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });
  });

  it("先降价后取消：退款取两种 memo 各自的最后一条，不含降价那笔", () => {
    const events = timeline(
      { status: "cancelled" },
      [],
      [
        entry({
          id: "l-0",
          memo: "Refund Secured Amount",
          amount: 2_000,
          at: T_ABANDON,
        }),
        entry({
          id: "l-1",
          memo: "Refund Secured Amount",
          at: T_PRE_GRAB_CANCEL,
        }),
        entry({
          id: "l-2",
          memo: "Refund Service Fee",
          amount: 600,
          from: "FEE",
          at: T_PRE_GRAB_CANCEL,
        }),
      ],
    );

    expect(cancelOf(events)).toEqual({
      at: T_PRE_GRAB_CANCEL,
      kind: "cancel",
      by: "requester",
      refundCents: 12_600,
      callOutCents: 0,
      fullRefund: true,
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });
  });

  it("放弃的退款分录（Abandonment memo）不算取消：时间未记录、金额为 0、固定排最后", () => {
    const events = timeline(
      { status: "cancelled" },
      [assignment({ id: "a-1", status: "withdrawn", abandonedAt: T_ABANDON })],
      [
        entry({
          id: "l-1",
          memo: "Refund Secured Amount (Abandonment)",
          at: T_ABANDON,
        }),
      ],
    );

    expect(cancelOf(events)).toEqual({
      at: null,
      kind: "cancel",
      by: "requester",
      refundCents: 0,
      callOutCents: 0,
      fullRefund: false,
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });
    // at 未知的取消不参与时刻排序，固定排在最后。
    expect(events.map((event) => event.kind)).toEqual([
      "grab",
      "abandon",
      "cancel",
    ]);
  });

  it("已取消但一条匹配分录都没有：at 为 null、金额为 0（脏数据兜底，不报错）", () => {
    const events = timeline({ status: "cancelled" }, [
      assignment({ id: "a-1" }),
    ]);

    expect(events.at(-1)).toEqual({
      at: null,
      kind: "cancel",
      by: "requester",
      refundCents: 0,
      callOutCents: 0,
      fullRefund: false,
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });
  });

  // LEDG-005（#3327）：取消行按网关退款的实际状态显示，与资金流水同一
  // 函数（refundStatusFor）、同一口径。三种情况：全部失败、部分失败、
  // 处理中（pending 待派发）。调用方没传结果时维持「已退」显示（上面
  // 各用例已锁）。
  describe("取消行的网关退款状态（#3327，LEDG-005）", () => {
    const T_REFUND = T_PRE_GRAB_CANCEL;

    /** 整单退款的三笔分录（12000 + 600 + 370 = 12970，全额退款）。 */
    function fullRefundEntries(): LedgerEntry[] {
      return [
        entry({
          id: "l-1",
          memo: "Refund Secured Amount",
          at: T_REFUND,
        }),
        entry({
          id: "l-2",
          memo: "Refund Service Fee",
          amount: 600,
          from: "FEE",
          at: T_REFUND,
        }),
        entry({
          id: "l-3",
          memo: "Refund Payment Fee",
          amount: 370,
          from: "PAYMENT_FEE",
          at: T_REFUND,
        }),
      ];
    }

    /** 给指定分录各挂一条网关退款记录（形状同 job-ledger.test.ts）。 */
    function outcomesFor(
      statuses: ReadonlyArray<{
        ledgerEntryId: string;
        amount: number;
        gatewayStatus: "succeeded" | "failed" | "pending";
      }>,
    ): CancelRefundOutcomes {
      return {
        outcomes: {
          refunds: statuses.map((s) => ({
            ledgerEntryId: s.ledgerEntryId,
            jobId: "job-1",
            paymentIntentId: "pi_1",
            amount: s.amount,
            reference: `re_${s.ledgerEntryId}`,
            gatewayStatus: s.gatewayStatus,
          })),
          shortfalls: [],
          parts: [],
          offlineTransfers: [],
        },
        externalRefundIds: new Set(),
      };
    }

    it("退款全部失败：取消行按「退款失败」显示合计，不接全额退款", () => {
      const events = timeline(
        { status: "cancelled" },
        [],
        fullRefundEntries(),
        undefined,
        undefined,
        undefined,
        undefined,
        outcomesFor([
          { ledgerEntryId: "l-1", amount: 12_000, gatewayStatus: "failed" },
          { ledgerEntryId: "l-2", amount: 600, gatewayStatus: "failed" },
          { ledgerEntryId: "l-3", amount: 370, gatewayStatus: "failed" },
        ]),
      );

      expect(cancelOf(events)).toEqual({
        at: T_REFUND,
        kind: "cancel",
        by: "requester",
        refundCents: 12_970,
        callOutCents: 0,
        fullRefund: true,
        refundState: "failed",
        refundedCents: 0,
        failedCents: 12_970,
        processingCents: 0,
      });
    });

    it("部分失败：已退与失败分开算，还有处理中的再进处理中", () => {
      const events = timeline(
        { status: "cancelled" },
        [],
        fullRefundEntries(),
        undefined,
        undefined,
        undefined,
        undefined,
        outcomesFor([
          { ledgerEntryId: "l-1", amount: 12_000, gatewayStatus: "succeeded" },
          { ledgerEntryId: "l-2", amount: 600, gatewayStatus: "failed" },
          { ledgerEntryId: "l-3", amount: 370, gatewayStatus: "pending" },
        ]),
      );

      expect(cancelOf(events)).toEqual({
        at: T_REFUND,
        kind: "cancel",
        by: "requester",
        refundCents: 12_970,
        callOutCents: 0,
        fullRefund: true,
        refundState: "partialFailed",
        refundedCents: 12_000,
        failedCents: 600,
        processingCents: 370,
      });
    });

    it("全部待派发（pending）：取消行按「退款处理中」显示", () => {
      const events = timeline(
        { status: "cancelled" },
        [],
        fullRefundEntries(),
        undefined,
        undefined,
        undefined,
        undefined,
        outcomesFor([
          { ledgerEntryId: "l-1", amount: 12_000, gatewayStatus: "pending" },
          { ledgerEntryId: "l-2", amount: 600, gatewayStatus: "pending" },
          { ledgerEntryId: "l-3", amount: 370, gatewayStatus: "pending" },
        ]),
      );

      expect(cancelOf(events)).toEqual({
        at: T_REFUND,
        kind: "cancel",
        by: "requester",
        refundCents: 12_970,
        callOutCents: 0,
        fullRefund: true,
        refundState: "processing",
        refundedCents: 0,
        failedCents: 0,
        processingCents: 12_970,
      });
    });

    it("Grab 后取消的 Refund 分录也按网关状态显示：失败时退款失败、Call-out 照旧", () => {
      const events = timeline(
        { status: "cancelled" },
        [assignment({ id: "a-1", status: "withdrawn" })],
        [
          entry({
            id: "l-1",
            memo: "Call-out Fee",
            amount: 3_000,
            to: "PAYABLE:worker-1",
          }),
          entry({ id: "l-2", memo: "Refund", amount: 9_000 }),
        ],
        undefined,
        undefined,
        undefined,
        undefined,
        outcomesFor([
          { ledgerEntryId: "l-2", amount: 9_000, gatewayStatus: "failed" },
        ]),
      );

      expect(cancelOf(events)).toEqual({
        at: T_CANCEL,
        kind: "cancel",
        by: "requester",
        refundCents: 9_000,
        callOutCents: 3_000,
        fullRefund: false,
        refundState: "failed",
        refundedCents: 0,
        failedCents: 9_000,
        processingCents: 0,
      });
    });
  });

  it("没有取消的 Job 不产出取消事件（有 Refund 分录也不行）", () => {
    const events = timeline(
      { status: "open" },
      [],
      [entry({ id: "l-1", memo: "Refund", at: T_CANCEL })],
    );

    expect(events.filter((event) => event.kind === "cancel")).toEqual([]);
  });
});

// #3795（CAN-025/CAN-042）：无人抢单到点过期的单，时间线补「已过期」
// 与过期全额退款两行——判定只看 job.status === "expired" 且不是开工后
// 放弃（abandonedAfterStart，#631 的那种过期 Service Fee 不退，ADR 0004，
// 不加这两行）；金额照取消行的整单路径取（expiredRefundAmounts 三项
// 合计，ADR 0022 / ADR 0033），时刻从 FULL_REFUND_MEMOS 分录推导（Job
// 上没有 expiredAt 字段）。
describe("jobEventTimeline 的过期事件（#3795）", () => {
  const T_EXPIRE = new Date("2027-01-08T22:00:00Z");

  /** 到期整单退款会写的三条分录（refundEntriesForJob：价格 + Service
   * Fee + 支付手续费，ADR 0022 / ADR 0033）。 */
  function expiredEntries(at: Date = T_EXPIRE): LedgerEntry[] {
    return [
      {
        id: "l-1",
        at,
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 12_000,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      },
      {
        id: "l-2",
        at,
        from: "FEE",
        to: "REQUESTER:requester-1",
        amount: 600,
        jobId: "job-1",
        memo: "Refund Service Fee",
      },
      {
        id: "l-3",
        at,
        from: "PAYMENT_FEE",
        to: "REQUESTER:requester-1",
        amount: 370,
        jobId: "job-1",
        memo: "Refund Payment Fee",
      },
    ];
  }

  /** 过期单时间线的最后两行（已过期在前、过期退款在后）。 */
  function lastTwo(events: OperatorJobEvent[]): [
    Extract<OperatorJobEvent, { kind: "expired" }>,
    Extract<OperatorJobEvent, { kind: "expiredRefund" }>,
  ] {
    const expired = events.at(-2);
    const refund = events.at(-1);
    if (expired?.kind !== "expired" || refund?.kind !== "expiredRefund") {
      throw new Error("fixture：时间线末尾应有 expired 与 expiredRefund 两行");
    }
    return [expired, refund];
  }

  it("无人抢单过期：产出「已过期」与过期退款两行，金额是 expiredRefundAmounts 三项合计", () => {
    const events = timeline({ status: "expired" }, [], expiredEntries());

    expect(events.map((event) => event.kind).slice(-2)).toEqual([
      "expired",
      "expiredRefund",
    ]);
    const [expired, refund] = lastTwo(events);
    expect(expired).toEqual({ at: T_EXPIRE, kind: "expired" });
    // 12_000 + 600 + 370 = 12_970；无 Call-out，价格与 Service Fee 全退
    //（fullRefund），没传网关读数时按已退显示（#3327 同取消行）。
    expect(refund).toEqual({
      at: T_EXPIRE,
      kind: "expiredRefund",
      refundCents: 12_970,
      callOutCents: 0,
      fullRefund: true,
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });
  });

  it("未过期的单不产出这两行（同样的账本分录、status 不是 expired）", () => {
    const events = timeline({ status: "open" }, [], expiredEntries());

    expect(events.some((event) => event.kind === "expired")).toBe(false);
    expect(events.some((event) => event.kind === "expiredRefund")).toBe(false);
  });

  it("开工后放弃导致过期（abandonedAfterStart）的单不产出这两行", () => {
    const events = timeline(
      { status: "expired" },
      [
        assignment({
          id: "a-1",
          status: "withdrawn",
          checkedInAt: T_CHECK_IN,
          abandonedAt: new Date("2027-01-08T20:30:00Z"),
        }),
      ],
      expiredEntries(),
    );

    expect(events.some((event) => event.kind === "expired")).toBe(false);
    expect(events.some((event) => event.kind === "expiredRefund")).toBe(false);
  });

  it("开工前放弃后无人再 Grab 的过期单照常产出（abandonedAt 在窗口开始之前）", () => {
    const events = timeline(
      { status: "expired" },
      [
        assignment({
          id: "a-1",
          status: "withdrawn",
          abandonedAt: new Date("2027-01-02T00:00:00Z"),
        }),
      ],
      expiredEntries(),
    );

    const [expired, refund] = lastTwo(events);
    expect(expired.kind).toBe("expired");
    expect(refund.refundCents).toBe(12_970);
  });

  it("No-show 后重新放出再过期：按无人抢单过期处理（No-show 行不写 abandonedAt）", () => {
    const events = timeline(
      { status: "expired" },
      [
        assignment({
          id: "a-1",
          status: "withdrawn",
          noShowAt: new Date("2027-01-08T20:30:00Z"),
          reopenedAt: new Date("2027-01-08T21:00:00Z"),
        }),
      ],
      expiredEntries(),
    );

    const [expired, refund] = lastTwo(events);
    expect(expired.kind).toBe("expired");
    expect(refund.refundCents).toBe(12_970);
  });

  it("降过价的单：退款金额取各 memo 最后一条（过期整单那笔），不含降价写的那笔", () => {
    const entries = [
      {
        id: "l-0",
        at: new Date("2027-01-02T00:00:00Z"),
        from: "SECURED:job-1",
        to: "REQUESTER:requester-1",
        amount: 3_000,
        jobId: "job-1",
        memo: "Refund Secured Amount",
      },
      ...expiredEntries(),
    ];
    const events = timeline({ status: "expired" }, [], entries);

    const [, refund] = lastTwo(events);
    expect(refund.refundCents).toBe(12_970);
  });

  it("没有退款分录的过期单（脏数据兜底）：两行照出、at 为 null、金额为 0", () => {
    const events = timeline({ status: "expired" }, [], []);

    const [expired, refund] = lastTwo(events);
    expect(expired).toEqual({ at: null, kind: "expired" });
    expect(refund).toEqual({
      at: null,
      kind: "expiredRefund",
      refundCents: 0,
      callOutCents: 0,
      fullRefund: true,
      refundState: "refunded",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 0,
    });
  });

  it("取消的单不产出过期两行（有整单退款分录也不行）", () => {
    const events = timeline({ status: "cancelled" }, [], expiredEntries());

    expect(events.some((event) => event.kind === "expired")).toBe(false);
    expect(events.some((event) => event.kind === "expiredRefund")).toBe(false);
  });
});

// #3050：开始前放弃事件的 Variation 退款——#3048 退给发单方的三项与
// 合计从账本推导（不加字段、不加迁移），按 jobId + 分录 at 归到该次
// 放弃事件。分录用 abandonmentVariationRefundEntries 造（与生产写入同
// memo、同形状），覆盖：三项齐全、支付手续费为 0 不写分录、无退款无
// 此键、两次放弃各归各、at 对不上不归属、别的 Job 不计入、开工后放弃
// 的旧 memo 不算。
describe("jobEventTimeline 的放弃事件 Variation 退款（#3050）", () => {
  const T_ABANDON_A = new Date("2027-01-02T00:00:00Z");
  const T_ABANDON_B = new Date("2027-01-03T00:00:00Z");

  /** 一组已付 Variation（三项各按入参）在 at 落下的退款分录。 */
  function refundEntries(
    at: Date,
    topUp: Partial<Extract<TopUp, { kind: "variation" }>> = {},
    assignmentId = "a-1",
  ): LedgerEntry[] {
    const applied: Extract<TopUp, { kind: "variation" }> = {
      id: "tu-1",
      jobId: "job-1",
      kind: "variation",
      assignmentId,
      variationIndex: 0,
      amount: 2_500,
      fee: 125,
      paymentFee: 30,
      status: "applied",
      createdAt: new Date("2027-01-01T00:00:00Z"),
      updatedAt: new Date("2027-01-01T00:00:00Z"),
      ...topUp,
    };
    return abandonmentVariationRefundEntries({
      topUps: [applied],
      assignmentId,
      requesterId: "requester-1",
      jobId: "job-1",
      at,
    }).map((entry, index) => ({ ...entry, id: `l-${at.getTime()}-${index}` }));
  }

  function abandonOf(
    events: OperatorJobEvent[],
  ): Extract<OperatorJobEvent, { kind: "abandon" }> {
    const abandon = events.find((event) => event.kind === "abandon");
    if (abandon === undefined) {
      throw new Error("fixture：这张 Job 应有放弃事件");
    }
    return abandon;
  }

  it("三项退款分录都在：variationRefund 带三项与合计，其余字段照旧", () => {
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", abandonedAt: T_ABANDON_A })],
      refundEntries(T_ABANDON_A),
    );

    const abandon = abandonOf(events);
    expect(abandon).toEqual({
      at: T_ABANDON_A,
      kind: "abandon",
      workerId: "worker-1",
      abandonSeverity: "light",
      variationRefund: {
        amount: 2_500,
        serviceFee: 125,
        paymentFee: 30,
        total: 2_655,
      },
    });
  });

  it("支付手续费为 0 没写分录：paymentFee 是 0，合计只算两项", () => {
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", abandonedAt: T_ABANDON_A })],
      refundEntries(T_ABANDON_A, { paymentFee: 0 }),
    );

    expect(abandonOf(events).variationRefund).toEqual({
      amount: 2_500,
      serviceFee: 125,
      paymentFee: 0,
      total: 2_625,
    });
  });

  it("同一 memo 多笔（两次放弃同一时刻的脏数据）分别求和，不互相覆盖", () => {
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", abandonedAt: T_ABANDON_A })],
      [
        ...refundEntries(T_ABANDON_A, { amount: 1_000, fee: 50, paymentFee: 10 }),
        ...refundEntries(T_ABANDON_A, { amount: 2_000, fee: 100, paymentFee: 20 }),
      ],
    );

    expect(abandonOf(events).variationRefund).toEqual({
      amount: 3_000,
      serviceFee: 150,
      paymentFee: 30,
      total: 3_180,
    });
  });

  it("三项取分录金额、不按费率重算（服务费不是金额的 5%）", () => {
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", abandonedAt: T_ABANDON_A })],
      refundEntries(T_ABANDON_A, { amount: 2_500, fee: 133, paymentFee: 47 }),
    );

    expect(abandonOf(events).variationRefund).toEqual({
      amount: 2_500,
      serviceFee: 133,
      paymentFee: 47,
      total: 2_680,
    });
  });

  it("没有退款分录：事件没有 variationRefund 键", () => {
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", abandonedAt: T_ABANDON_A })],
      [],
    );

    const abandon = abandonOf(events);
    expect("variationRefund" in abandon).toBe(false);
    expect(abandon).toEqual({
      at: T_ABANDON_A,
      kind: "abandon",
      workerId: "worker-1",
      abandonSeverity: "light",
    });
  });

  it("两次放弃（at 错开）：退款按分录 at 各归各，金额不串", () => {
    const events = timeline(
      { reopenedAt: T_REOPEN },
      [
        assignment({ id: "a-1", status: "withdrawn", abandonedAt: T_ABANDON_A }),
        assignment({
          id: "a-2",
          workerId: "worker-2",
          status: "withdrawn",
          grabbedAt: T_GRAB_2,
          abandonedAt: T_ABANDON_B,
        }),
      ],
      [
        ...refundEntries(T_ABANDON_A, {
          amount: 1_000,
          fee: 50,
          paymentFee: 10,
        }),
        ...refundEntries(
          T_ABANDON_B,
          { id: "tu-2", amount: 2_000, fee: 100, paymentFee: 0 },
          "a-2",
        ),
      ],
    );

    const abandons = events.filter(
      (event): event is Extract<OperatorJobEvent, { kind: "abandon" }> =>
        event.kind === "abandon",
    );
    expect(abandons).toHaveLength(2);
    expect(
      abandons.find((event) => event.at.getTime() === T_ABANDON_A.getTime())
        ?.variationRefund,
    ).toEqual({ amount: 1_000, serviceFee: 50, paymentFee: 10, total: 1_060 });
    expect(
      abandons.find((event) => event.at.getTime() === T_ABANDON_B.getTime())
        ?.variationRefund,
    ).toEqual({ amount: 2_000, serviceFee: 100, paymentFee: 0, total: 2_100 });
  });

  it("分录 at 不等于任何 abandonedAt：不归属，事件没有 variationRefund 键", () => {
    const otherTime = new Date("2027-01-02T12:00:00Z");
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", abandonedAt: T_ABANDON_A })],
      refundEntries(otherTime),
    );

    expect("variationRefund" in abandonOf(events)).toBe(false);
  });

  it("别的 Job 的同 memo 分录（at 恰好相同）不计入", () => {
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", abandonedAt: T_ABANDON_A })],
      refundEntries(T_ABANDON_A).map((entry) => ({
        ...entry,
        jobId: "job-2",
      })),
    );

    expect("variationRefund" in abandonOf(events)).toBe(false);
  });

  it("开工后放弃的 Secured Amount 退款（旧 Abandonment memo）不算 Variation 退款", () => {
    const afterStart = new Date("2027-01-08T21:00:00Z");
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", abandonedAt: afterStart })],
      [
        {
          id: "l-1",
          at: afterStart,
          from: "SECURED:job-1",
          to: "REQUESTER:requester-1",
          amount: 12_000,
          jobId: "job-1",
          memo: "Refund Secured Amount (Abandonment)",
        },
      ],
    );

    const abandon = abandonOf(events);
    expect(abandon.abandonSeverity).toBe("afterStart");
    expect("variationRefund" in abandon).toBe(false);
  });
});

// #3024：Dispute 与返修申请的事件行——一行一个留痕动作，相关人取记录上
// 的操作人；没有操作人的系统行（打回到期自动转 disputed、返修申请超时
// 关闭）不带 actorId。逐条断言种类、时刻、操作人。
describe("jobEventTimeline 的 Dispute 与返修事件（#3024）", () => {
  const T_RAISE = new Date("2027-01-09T02:00:00Z");
  const T_RESPOND = new Date("2027-01-09T04:00:00Z");
  const T_REWORK = new Date("2027-01-09T06:00:00Z");
  const T_SUBMIT = new Date("2027-01-09T10:00:00Z");
  const T_REPAIR = new Date("2027-01-09T11:00:00Z");
  const T_CONFIRM = new Date("2027-01-09T12:00:00Z");
  const T_CLOSE = new Date("2027-01-09T14:00:00Z");

  /** DisputeRecord 的最小形状（调用方从 disputes.get 拿到什么就传什么）。 */
  function dispute(overrides: Partial<DisputeRecord> = {}): DisputeRecord {
    return {
      assignmentId: "a-1",
      jobId: "job-1",
      photoRefs: [],
      ...overrides,
    };
  }

  /** WarrantyClaim 的最小形状（status 缺省 open）。 */
  function claim(
    overrides: Partial<WarrantyClaim> & { id: string },
  ): WarrantyClaim {
    return {
      assignmentId: "a-1",
      jobId: "job-1",
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Broken hinge", lang: "en" },
      status: "open",
      raisedAt: T_RAISE,
      repairPhotoRefs: [],
      ...overrides,
    };
  }

  function warrantyTimeline(
    claims: readonly WarrantyClaim[],
    overrides: Partial<Assignment> = {},
    repairs: readonly WarrantyRepair[] = [],
  ): OperatorJobEvent[] {
    return timeline(
      {},
      [assignment({ id: "a-1", ...overrides })],
      [],
      new Map(),
      new Map(),
      new Map(),
      new Map([["a-1", claims]]),
      undefined,
      repairs,
    );
  }

  function disputeTimeline(record: DisputeRecord): OperatorJobEvent[] {
    return timeline(
      {},
      [assignment({ id: "a-1", disputedAt: T_RAISE })],
      [],
      new Map(),
      new Map(),
      new Map([["a-1", record]]),
    );
  }

  it("Warranty Claim 提出、响应、提交返修、关闭四行按时间排，相关人分别是发单方、Worker、Worker、发单方", () => {
    const events = warrantyTimeline([
      claim({
        id: "w-1",
        status: "closed",
        respondedAt: T_RESPOND,
        repairSubmittedAt: T_REPAIR,
        closedAt: T_CLOSE,
      }),
    ]);

    expect(actorSummarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, actorId: undefined, system: undefined },
      {
        kind: "warrantyRaised",
        at: T_RAISE,
        actorId: "requester-1",
        system: undefined,
      },
      {
        kind: "warrantyResponded",
        at: T_RESPOND,
        actorId: "worker-1",
        system: undefined,
      },
      {
        kind: "warrantyRepairSubmitted",
        at: T_REPAIR,
        actorId: "worker-1",
        system: undefined,
      },
      {
        kind: "warrantyClosed",
        at: T_CLOSE,
        actorId: "requester-1",
        system: undefined,
      },
    ]);
  });

  it("返修申请被拒（refused）：响应行在、没有关闭行（结束时刻就是响应时刻）", () => {
    const events = warrantyTimeline([
      claim({ id: "w-1", status: "refused", respondedAt: T_RESPOND }),
    ]);

    // 先确认响应行存在，再断言没有关闭行（否定断言不空过，#1101）。
    expect(events.some((e) => e.kind === "warrantyResponded")).toBe(true);
    expect(events.filter((e) => e.kind === "warrantyClosed")).toEqual([]);
  });

  it("返修申请超时（timedOut）关闭：关闭行的相关人是系统行、没有 actorId", () => {
    const events = warrantyTimeline([
      claim({ id: "w-1", status: "timedOut", closedAt: T_CLOSE }),
    ]);

    const closed = events.find((e) => e.kind === "warrantyClosed");
    expect(closed).toEqual({
      at: T_CLOSE,
      kind: "warrantyClosed",
      system: true,
    });
    expect(closed).not.toHaveProperty("actorId");
  });

  it("先超时、另派返修后被确认（closed + timedOutAt）：两行 warrantyClosed，超时行是系统行、确认行是发单方（#3319）", () => {
    const T_CONFIRM = new Date("2027-01-20T10:00:00Z");
    const events = warrantyTimeline([
      claim({
        id: "w-1",
        status: "closed",
        closedAt: T_CONFIRM,
        timedOutAt: T_CLOSE,
        respondedAt: T_RESPOND,
        repairSubmittedAt: T_REPAIR,
      }),
    ]);

    // 先断言两行都在（否定断言不空过，#1101），再逐行断言时刻与相关人：
    // 超时关闭行取 timedOutAt、系统行；确认关闭行取 closedAt、发单方。
    const closed = events.filter((e) => e.kind === "warrantyClosed");
    expect(closed).toEqual([
      { at: T_CLOSE, kind: "warrantyClosed", system: true },
      { at: T_CONFIRM, kind: "warrantyClosed", actorId: "requester-1" },
    ]);
    expect(closed[0]).not.toHaveProperty("actorId");
  });

  it("旧数据 closed 无 timedOutAt：只有确认一行（不报错、不补超时行）", () => {
    const events = warrantyTimeline([
      claim({
        id: "w-1",
        status: "closed",
        closedAt: T_CLOSE,
        respondedAt: T_RESPOND,
        repairSubmittedAt: T_REPAIR,
      }),
    ]);

    const closed = events.filter((e) => e.kind === "warrantyClosed");
    expect(closed).toEqual([
      { at: T_CLOSE, kind: "warrantyClosed", actorId: "requester-1" },
    ]);
    expect(closed[0]).not.toHaveProperty("system");
  });

  it("超时后赔付（guaranteed）保留超时时刻的 closedAt：关闭行恰好一条，是系统行、没有 actorId", () => {
    const events = warrantyTimeline([
      claim({ id: "w-1", status: "guaranteed", closedAt: T_CLOSE }),
    ]);

    const closed = events.filter((e) => e.kind === "warrantyClosed");
    expect(closed).toEqual([
      { at: T_CLOSE, kind: "warrantyClosed", system: true },
    ]);
    expect(closed[0]).not.toHaveProperty("actorId");
  });

  it("资金类裁决：财务确认与裁决生效同刻时确认排前；裁决生效的相关人是确认裁决的 finance 运营（R5-19，#3366）", () => {
    const events = disputeTimeline(
      dispute({
        raisedBy: "worker-1",
        verdictKind: "refundRequester",
        submittedBy: "op-1",
        submittedAt: T_SUBMIT,
        confirmedBy: "fin-1",
        confirmedAt: T_CONFIRM,
        resolvedAt: T_CONFIRM,
      }),
    );

    expect(actorSummarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, actorId: undefined, system: undefined },
      {
        kind: "disputeRaised",
        at: T_RAISE,
        actorId: "worker-1",
        system: undefined,
      },
      {
        kind: "verdictSubmitted",
        at: T_SUBMIT,
        actorId: "op-1",
        system: undefined,
      },
      {
        kind: "verdictConfirmed",
        at: T_CONFIRM,
        actorId: "fin-1",
        system: undefined,
      },
      {
        kind: "disputeResolved",
        at: T_CONFIRM,
        actorId: "fin-1",
        system: undefined,
      },
    ]);
  });

  it("裁决生效的相关人回落：confirmedBy 缺失（脏数据）时显示提交人，不空行（#3366）", () => {
    const events = disputeTimeline(
      dispute({
        raisedBy: "worker-1",
        verdictKind: "refundRequester",
        submittedBy: "op-1",
        submittedAt: T_SUBMIT,
        // confirmedAt / resolvedAt 有值但 confirmedBy 缺失：正常流程两笔
        // 同写，缺失只会是旧数据或脏数据。
        confirmedAt: T_CONFIRM,
        resolvedAt: T_CONFIRM,
      }),
    );

    const resolved = events.filter((e) => e.kind === "disputeResolved");
    expect(resolved).toEqual([
      { at: T_CONFIRM, kind: "disputeResolved", actorId: "op-1" },
    ]);
  });

  it("Rework 裁决不动钱：有返工指令与裁决提交行，没有财务确认与裁决生效行", () => {
    const events = disputeTimeline(
      dispute({
        raisedBy: "worker-1",
        reworkOrderedBy: "op-2",
        reworkOrderedAt: T_REWORK,
        verdictKind: "rework",
        submittedBy: "op-1",
        submittedAt: T_SUBMIT,
      }),
    );

    // 先确认提交行恰好一条，再断言两行不在（否定断言不空过，#1101）。
    expect(events.filter((e) => e.kind === "verdictSubmitted")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "verdictConfirmed")).toEqual([]);
    expect(events.filter((e) => e.kind === "disputeResolved")).toEqual([]);
  });

  it("资金类裁决待财务确认（没有 confirmedAt / resolvedAt）：只有裁决提交行，没有财务确认与裁决生效行", () => {
    const events = disputeTimeline(
      dispute({
        raisedBy: "worker-1",
        verdictKind: "refundRequester",
        submittedBy: "op-1",
        submittedAt: T_SUBMIT,
      }),
    );

    // 先确认提交行恰好一条，再断言两行不在（否定断言不空过，#1101）。
    expect(events.filter((e) => e.kind === "verdictSubmitted")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "verdictConfirmed")).toEqual([]);
    expect(events.filter((e) => e.kind === "disputeResolved")).toEqual([]);
  });

  it("Rework 后发单方交终裁：交终裁行排在返工指令之后，相关人是 escalatedBy", () => {
    const events = disputeTimeline(
      dispute({
        raisedBy: "worker-1",
        reworkOrderedBy: "op-2",
        reworkOrderedAt: T_REWORK,
        escalatedBy: "requester-1",
        escalatedAt: T_SUBMIT,
      }),
    );

    const kinds = events.map((e) => e.kind).filter((k) => k !== "grab");
    expect(kinds).toEqual([
      "disputeRaised",
      "reworkOrdered",
      "disputeEscalated",
    ]);
    expect(events.find((e) => e.kind === "disputeEscalated")).toEqual({
      at: T_SUBMIT,
      kind: "disputeEscalated",
      actorId: "requester-1",
    });
  });

  it("打回到期自动转 disputed（没有发起人留痕）：Dispute 提交行是系统行", () => {
    const events = disputeTimeline(dispute({}));

    const raised = events.find((e) => e.kind === "disputeRaised");
    expect(raised).toEqual({ at: T_RAISE, kind: "disputeRaised", system: true });
    expect(raised).not.toHaveProperty("actorId");
  });

  it("No-show 申诉记录（kind = noShow）不生成 Dispute 事件行：判定与撤销已由 noShow / noShowOverturned 表达", () => {
    const events = timeline(
      {},
      [assignment({ id: "a-1", status: "withdrawn", noShowAt: T_NO_SHOW })],
      [],
      new Map([["a-1", T_RESOLVED]]),
      new Map(),
      new Map([
        [
          "a-1",
          dispute({
            kind: "noShow",
            raisedBy: "worker-1",
            noShowVerdict: "noShowOverturned",
            submittedBy: "op-1",
            submittedAt: T_SUBMIT,
            resolvedAt: T_RESOLVED,
          }),
        ],
      ]),
    );

    expect(events.map((e) => e.kind)).toEqual([
      "grab",
      "noShow",
      "noShowOverturned",
    ]);
  });
});

// #3671：另派返修（WarrantyRepair）的事件行——一张 Claim 被财务另派
// 返修后，返修单上的留痕动作也进运营事件记录：另派（相关人是另派的
// finance Operator）、另派 Worker 提交（相关人是返修单上的 Worker，
// 不是 Claim 存的原 Worker）、取消（cancelledBy 有值才出，超时结束
// 没有 cancelledBy）。一张 Claim 先另派、取消、再另派时两张单的事件都在。
describe("jobEventTimeline 的另派返修事件（#3671）", () => {
  const T_RAISE = new Date("2027-01-09T02:00:00Z");
  const T_RESPOND = new Date("2027-01-09T04:00:00Z");
  const T_TIMEOUT = new Date("2027-01-14T04:00:00Z");
  const T_ASSIGN_1 = new Date("2027-01-15T10:00:00Z");
  const T_CANCEL_1 = new Date("2027-01-16T10:00:00Z");
  const T_ASSIGN_2 = new Date("2027-01-17T10:00:00Z");
  const T_RESUBMIT = new Date("2027-01-18T10:00:00Z");
  const T_CLOSE = new Date("2027-01-19T10:00:00Z");

  /** WarrantyClaim 的最小形状（status 缺省 timedOut——被另派的 Claim）。 */
  function claim(
    overrides: Partial<WarrantyClaim> & { id: string },
  ): WarrantyClaim {
    return {
      assignmentId: "a-1",
      jobId: "job-1",
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Broken hinge", lang: "en" },
      status: "timedOut",
      raisedAt: T_RAISE,
      repairPhotoRefs: [],
      ...overrides,
    };
  }

  /** WarrantyRepair 的最小形状（status 缺省 submitted）。 */
  function repair(
    overrides: Partial<WarrantyRepair> & { id: string },
  ): WarrantyRepair {
    return {
      claimId: "w-1",
      jobId: "job-1",
      workerId: "worker-2",
      fee: 1000,
      status: "submitted",
      assignedBy: "operator-finance",
      assignedAt: T_ASSIGN_1,
      ...overrides,
    };
  }

  /** 单 Assignment 时间线（写法同上方 #3024 describe 的 warrantyTimeline），带返修单。 */
  function warrantyTimeline(
    claims: readonly WarrantyClaim[],
    repairs: readonly WarrantyRepair[] = [],
  ): OperatorJobEvent[] {
    return timeline(
      {},
      [assignment({ id: "a-1" })],
      [],
      new Map(),
      new Map(),
      new Map(),
      new Map([["a-1", claims]]),
      undefined,
      repairs,
    );
  }

  it("另派 + 提交：另派行相关人是另派的 Operator、提交行相关人是返修单上的 Worker（不是 Claim 的原 Worker）", () => {
    const events = warrantyTimeline(
      [claim({ id: "w-1", status: "reassigned" })],
      [repair({ id: "r-1", submittedAt: T_RESUBMIT })],
    );

    const rows = events.filter(
      (e) =>
        e.kind === "warrantyRepairAssigned" ||
        e.kind === "warrantyReassignedRepairSubmitted",
    );
    expect(rows).toEqual([
      {
        at: T_ASSIGN_1,
        kind: "warrantyRepairAssigned",
        actorId: "operator-finance",
      },
      {
        at: T_RESUBMIT,
        kind: "warrantyReassignedRepairSubmitted",
        actorId: "worker-2",
      },
    ]);
    // 原申请的提交行（warrantyRepairSubmitted，相关人原 Worker）不重复
    // 出行：另派后的提交只写返修单 submittedAt，不写 claim.repairSubmittedAt。
    expect(events.filter((e) => e.kind === "warrantyRepairSubmitted")).toEqual(
      [],
    );
  });

  it("另派、取消、再另派、提交：两张返修单的事件都在、按时间正序排", () => {
    const events = warrantyTimeline(
      [claim({ id: "w-1", status: "reassigned" })],
      [
        repair({
          id: "r-old",
          status: "cancelled",
          assignedAt: T_ASSIGN_1,
          endedAt: T_CANCEL_1,
          cancelledBy: "operator-finance",
        }),
        repair({ id: "r-new", assignedAt: T_ASSIGN_2, submittedAt: T_RESUBMIT }),
      ],
    );

    const repairRows = events
      .filter(
        (e) =>
          e.kind.startsWith("warrantyRepair") ||
          e.kind === "warrantyReassignedRepairSubmitted",
      )
      .map((e) => ({
        kind: e.kind,
        at: e.at,
        actorId: "actorId" in e ? e.actorId : undefined,
      }));
    expect(repairRows).toEqual([
      {
        at: T_ASSIGN_1,
        kind: "warrantyRepairAssigned",
        actorId: "operator-finance",
      },
      {
        at: T_CANCEL_1,
        kind: "warrantyRepairCancelled",
        actorId: "operator-finance",
      },
      {
        at: T_ASSIGN_2,
        kind: "warrantyRepairAssigned",
        actorId: "operator-finance",
      },
      {
        at: T_RESUBMIT,
        kind: "warrantyReassignedRepairSubmitted",
        actorId: "worker-2",
      },
    ]);
  });

  it("同一时刻并列按 KIND_ORDER：另派行排在取消行之前（assigned < cancelled）", () => {
    const T_SAME = new Date("2027-01-16T10:00:00Z");
    const events = warrantyTimeline(
      [claim({ id: "w-1", status: "reassigned" })],
      [
        repair({
          id: "r-old",
          status: "cancelled",
          assignedAt: T_ASSIGN_1,
          endedAt: T_SAME,
          cancelledBy: "operator-finance",
        }),
        repair({ id: "r-new", assignedAt: T_SAME }),
      ],
    );

    const sameInstant = events.filter(
      (e) => e.at !== null && e.at.getTime() === T_SAME.getTime(),
    );
    expect(sameInstant.map((e) => e.kind)).toEqual([
      "warrantyRepairAssigned",
      "warrantyRepairCancelled",
    ]);
  });

  it("返修单超时结束（有 endedAt、没有 cancelledBy）：不出取消行", () => {
    const events = warrantyTimeline(
      [claim({ id: "w-1", status: "reassigned" })],
      [
        repair({
          id: "r-1",
          status: "timedOut",
          assignedAt: T_ASSIGN_1,
          endedAt: T_CANCEL_1,
        }),
      ],
    );

    expect(
      events.filter((e) => e.kind === "warrantyRepairAssigned"),
    ).toHaveLength(1);
    expect(events.filter((e) => e.kind === "warrantyRepairCancelled")).toEqual(
      [],
    );
  });

  it("完成闭环：另派、提交、Requester 确认关闭（completedAt 与 closedAt 同刻）不额外出行，关闭行只有 warrantyClosed 一条", () => {
    const events = warrantyTimeline(
      [
        claim({
          id: "w-1",
          status: "closed",
          respondedAt: T_RESPOND,
          timedOutAt: T_TIMEOUT,
          closedAt: T_CLOSE,
        }),
      ],
      [
        repair({
          id: "r-1",
          status: "completed",
          assignedAt: T_ASSIGN_2,
          submittedAt: T_RESUBMIT,
          completedAt: T_CLOSE,
        }),
      ],
    );

    const kinds = events
      .filter((e) => e.kind !== "grab")
      .map((e) => ({ kind: e.kind, at: e.at, actorId: "actorId" in e ? e.actorId : undefined }));
    expect(kinds).toEqual([
      { kind: "warrantyRaised", at: T_RAISE, actorId: "requester-1" },
      { kind: "warrantyResponded", at: T_RESPOND, actorId: "worker-1" },
      { kind: "warrantyClosed", at: T_TIMEOUT, actorId: undefined },
      { kind: "warrantyRepairAssigned", at: T_ASSIGN_2, actorId: "operator-finance" },
      { kind: "warrantyReassignedRepairSubmitted", at: T_RESUBMIT, actorId: "worker-2" },
      { kind: "warrantyClosed", at: T_CLOSE, actorId: "requester-1" },
    ]);
  });
});
