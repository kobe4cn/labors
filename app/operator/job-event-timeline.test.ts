// jobEventTimeline 的业务规则（#2821/#2824，运营 Job 详情页「事件记录」；
// R5-03 补打回与验收、重新放出操作人，#3023）：一张 Job 全部 Assignment
// 的事件按时间正序合并成一条时间线，同一时刻按票面列出的顺序（Grab →
// Check-in → 完工凭证 → 打回 → 验收 → 放弃 → No-show → No-show 撤销 →
// 重新放出 → 取消）；放弃分档、自动 Grab 标注、自动验收标注、定位视图
// 原样带上（视图由调用方算好传入，本函数不算距离）。已取消的单从账本
// 推导出一条取消事件（#2824：谁取消、何时、退款与 Call-out 金额）。逐条
// 断言事件种类与顺序，不只断言长度。
import { describe, expect, it } from "vitest";

import type { LedgerEntry } from "../core/ledger";
import type { Assignment, Job, JobStatus } from "../core/ports";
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
  overrides: {
    reopenedAt?: Date;
    status?: JobStatus;
    publishedBy?: string;
  } = {},
  assignments: Assignment[] = [],
  ledger: readonly LedgerEntry[] = [],
  overturnedAtById: ReadonlyMap<string, Date> = new Map(),
  locationViews: ReadonlyMap<string, AssignmentLocationViews> = new Map(),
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

  it("两次打回：每条 rejection 一行，时间取 rejectedAt、按时间正序；相关人是该 Assignment 的 Worker", () => {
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
    expect(summarize(events)).toEqual([
      { kind: "grab", at: T_GRAB_1, workerId: "worker-1" },
      { kind: "rejected", at: T_REJECT_1, workerId: "worker-1" },
      { kind: "rejected", at: T_REJECT_2, workerId: "worker-1" },
      // 只记录最后一次重交，完工凭证行在打回之后。
      { kind: "evidence", at: new Date("2027-01-10T00:00:00Z"), workerId: "worker-1" },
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
