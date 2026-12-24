// requesterDisputeView 的纯函数单测（#824）：判定顺序（resolvedAt 优先于
// status）、几种 awaitingOperator 的来源、退款金额取 Requester 侧分录
//（拆分取 Requester 份额、全付为 0）。内存数据即可，不走 describePg。
import { describe, expect, it } from "vitest";

import { requesterDisputeView } from "./dispute-status";
import type { DisputeRecord } from "../core/dispute";
import type { LedgerEntry } from "../core/ledger";
import type { Assignment } from "../core/ports";

const AT = new Date("2027-01-10T08:00:00.000Z");

/** 最小可用的 Assignment：只填本函数读的字段，其余按需覆盖。 */
function assignment(
  overrides: Partial<
    Pick<
      Assignment,
      "status" | "disputedAt" | "requesterId" | "jobId" | "noShowAt"
    >
  > &
    Pick<Assignment, "status">,
): Assignment {
  return {
    id: "assignment-1",
    jobId: "job-1",
    workerId: "worker-1",
    requesterId: "requester-1",
    grabbedAt: AT,
    variations: [],
    rejections: [],
    ...overrides,
  };
}

/** 最小可用的 DisputeRecord：只填本函数读的字段，其余按需覆盖。 */
function record(
  overrides: Partial<
    Pick<
      DisputeRecord,
      | "resolvedAt"
      | "verdictKind"
      | "workerBps"
      | "reworkOrderedAt"
      | "kind"
      | "noShowVerdict"
    >
  >,
): DisputeRecord {
  return {
    assignmentId: "assignment-1",
    jobId: "job-1",
    photoRefs: [],
    ...overrides,
  };
}

/** 账本分录的捷径：默认汇给本单 Requester。 */
function entry(
  overrides: Partial<Pick<LedgerEntry, "to" | "amount" | "memo" | "jobId">> &
    Pick<LedgerEntry, "amount" | "memo">,
): LedgerEntry {
  return {
    id: `entry-${Math.random()}`,
    at: AT,
    from: "SECURED:job-1",
    to: "REQUESTER:requester-1",
    jobId: "job-1",
    ...overrides,
  };
}

describe("requesterDisputeView：判定顺序", () => {
  it("resolvedAt 有值 → resolved（即使 Assignment 仍停在 disputed）", () => {
    // 资金类裁决经财务确认后 Assignment 不动（#22 决定 2A）：结案只看
    // resolvedAt，这条必须排在 status 判断之前。
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      record({ verdictKind: "payWorker", resolvedAt: AT }),
      [],
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "payWorker",
      refundCents: 0,
    });
  });

  it("status 是 disputed 且没有记录 → awaitingOperator（第二次打回自动进 Dispute，不 ensure 记录）", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      undefined,
      [],
    );

    expect(view).toEqual({ kind: "awaitingOperator" });
  });

  it("资金裁决已提交但财务还没确认（无 resolvedAt）→ awaitingOperator", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      record({ verdictKind: "refundRequester" }),
      [],
    );

    expect(view).toEqual({ kind: "awaitingOperator" });
  });

  it("Rework 后又被打回（disputed、有 reworkOrderedAt）→ awaitingOperator", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      record({ reworkOrderedAt: AT }),
      [],
    );

    expect(view).toEqual({ kind: "awaitingOperator" });
  });

  it("rejected 且有 reworkOrderedAt → reworkOrdered", () => {
    const view = requesterDisputeView(
      assignment({ status: "rejected", disputedAt: AT }),
      record({ reworkOrderedAt: AT }),
      [],
    );

    expect(view).toEqual({ kind: "reworkOrdered" });
  });

  it("第一次打回（rejected、没有记录）→ none", () => {
    const view = requesterDisputeView(
      assignment({ status: "rejected" }),
      undefined,
      [],
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("evidenceSubmitted、disputedAt 与 reworkOrderedAt 都有 → reworkSubmitted", () => {
    const view = requesterDisputeView(
      assignment({ status: "evidenceSubmitted", disputedAt: AT }),
      record({ reworkOrderedAt: AT }),
      [],
    );

    expect(view).toEqual({ kind: "reworkSubmitted" });
  });

  it("evidenceSubmitted 但没有 Dispute 背景（首次交证据）→ none", () => {
    const view = requesterDisputeView(
      assignment({ status: "evidenceSubmitted" }),
      undefined,
      [],
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("evidenceSubmitted、有 disputedAt 但没有 Dispute 记录 → none（缺 reworkOrderedAt 不算重交，#944 验收补测）", () => {
    const view = requesterDisputeView(
      assignment({ status: "evidenceSubmitted", disputedAt: AT }),
      undefined,
      [],
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("evidenceSubmitted、有 reworkOrderedAt 但没有 disputedAt → none（#944 验收补测）", () => {
    const view = requesterDisputeView(
      assignment({ status: "evidenceSubmitted" }),
      record({ reworkOrderedAt: AT }),
      [],
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("resolvedAt 有值但 verdictKind 脏（rework 不结案）→ awaitingOperator", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      record({ verdictKind: "rework", resolvedAt: AT }),
      [],
    );

    expect(view).toEqual({ kind: "awaitingOperator" });
  });
});

// No-show 行不进资金类视图（#2734）：裁定写 resolvedAt（#2559 一步写
// 完），但 noShow 行读回时 verdictKind 是空的（noShowVerdict 才有值），
// 不按 kind 分流的话成立 / 维持都会掉进 awaitingOperator，页面渲染出
// 普通 Dispute 的「等待运营裁决」卡。No-show 不动钱，页面状态由
// No-show 卡片表达。
describe("requesterDisputeView：No-show 行（#2734）", () => {
  /** 已判 No-show 的当前 Assignment：withdrawn + noShowAt。 */
  function noShowAssignment(): Assignment {
    return assignment({
      status: "withdrawn",
      noShowAt: AT,
    });
  }

  it("误判成立（kind noShow、noShowVerdict noShowOverturned、resolvedAt 有值、无 verdictKind）→ none，不显示「等待运营裁决」", () => {
    const view = requesterDisputeView(
      noShowAssignment(),
      record({
        kind: "noShow",
        noShowVerdict: "noShowOverturned",
        resolvedAt: AT,
      }),
      [],
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("裁定维持（noShowUpheld、resolvedAt 有值）→ none", () => {
    const view = requesterDisputeView(
      noShowAssignment(),
      record({
        kind: "noShow",
        noShowVerdict: "noShowUpheld",
        resolvedAt: AT,
      }),
      [],
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("已申诉未裁定（无 noShowVerdict、无 resolvedAt）→ none", () => {
    const view = requesterDisputeView(
      noShowAssignment(),
      record({ kind: "noShow" }),
      [],
    );

    expect(view).toEqual({ kind: "none" });
  });
});

describe("requesterDisputeView：resolved 的退款金额", () => {
  it("全退：取本 Job 汇给 Requester 的 Refund Requester 分录", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      record({ verdictKind: "refundRequester", resolvedAt: AT }),
      [
        entry({ amount: 12000, memo: "Dispute: Refund Requester" }),
        // 别的 Job 的同名分录不算。
        entry({
          amount: 9900,
          memo: "Dispute: Refund Requester",
          jobId: "job-2",
        }),
      ],
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 12000,
    });
  });

  it("拆分：取 Requester 份额，不是 Worker 份额", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      record({ verdictKind: "split", workerBps: 4000, resolvedAt: AT }),
      [
        entry({
          amount: 4800,
          memo: "Dispute: Split Worker Share",
          to: "PAYABLE:worker-1",
        }),
        entry({ amount: 7200, memo: "Dispute: Split Requester Share" }),
      ],
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "split",
      refundCents: 7200,
    });
  });

  it("全付 Worker：没有给 Requester 的分录，金额为 0", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      record({ verdictKind: "payWorker", resolvedAt: AT }),
      [
        entry({
          amount: 12000,
          memo: "Dispute: Pay Worker",
          to: "PAYABLE:worker-1",
        }),
        // Service Fee 不退、不产生分录；发布时的 Service Fee 分录也不算。
        entry({ amount: 900, memo: "Service fee on publish", to: "FEE" }),
      ],
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "payWorker",
      refundCents: 0,
    });
  });

  it("同 Job、同 Requester 但不是 Dispute 的退款分录不算（只认两条 Dispute memo，#944 验收补测）", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      record({ verdictKind: "refundRequester", resolvedAt: AT }),
      [
        entry({ amount: 18000, memo: "Dispute: Refund Requester" }),
        entry({ amount: 18000, memo: "Refund Secured Amount" }),
        entry({ amount: 930, memo: "Refund Service Fee" }),
      ],
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 18000,
    });
  });

  it("给别的 Requester 的退款分录不算（to 要对上本单 requesterId）", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed", requesterId: "requester-1" }),
      record({ verdictKind: "refundRequester", resolvedAt: AT }),
      [
        entry({
          amount: 12000,
          memo: "Dispute: Refund Requester",
          to: "REQUESTER:requester-2",
        }),
      ],
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 0,
    });
  });
});
