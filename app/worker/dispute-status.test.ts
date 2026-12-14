// workerDisputeView 的纯函数单测（#1214，#430 拆 2/2）：判定顺序
//（resolvedAt 优先于 status）、几种 awaiting 的来源、Worker 份额取
// disputeSettlementEntries 的 PAYABLE 分录（拆分取 Worker 份额、全退
// 为 0）。内存数据即可，不走 describePg。
import { describe, expect, it } from "vitest";

import { disputeSettlementEntries } from "../core/dispute";
import type { DisputeRecord, MoneyVerdictKind } from "../core/dispute";
import type { Assignment, Job } from "../core/ports";
import { workerDisputeView } from "./dispute-status";

const AT = new Date("2027-01-10T08:00:00.000Z");
const PRICE_CENTS = 12_000;

/** 最小可用的 Assignment：只填本函数读的字段，其余按需覆盖。 */
function assignment(
  overrides: Partial<
    Pick<Assignment, "status" | "disputedAt" | "workerId" | "variations">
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

/** 最小可用的 Job：workerDisputeView 只读 price（拆分基数）。 */
function job(): Job {
  return {
    id: "job-1",
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Mow the lawn", lang: "en" },
    price: PRICE_CENTS,
    timeWindow: { start: AT, end: new Date(AT.getTime() + 7_200_000) },
    status: "open",
    publishedAt: AT,
  };
}

/** 最小可用的 DisputeRecord：只填本函数读的字段，其余按需覆盖。 */
function record(
  overrides: Partial<
    Pick<
      DisputeRecord,
      "resolvedAt" | "verdictKind" | "workerBps" | "reworkOrderedAt"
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

/** 财务确认后的记录：verdictKind 已提交、resolvedAt 已设。 */
function confirmed(
  verdict: MoneyVerdictKind,
  overrides: Partial<Pick<DisputeRecord, "workerBps" | "resolvedAt">> = {},
): DisputeRecord {
  return record({
    verdictKind: verdict,
    resolvedAt: AT,
    ...overrides,
  });
}

describe("workerDisputeView：判定顺序", () => {
  it.each([
    ["payWorker", undefined],
    ["refundRequester", undefined],
    ["split", 4000],
  ] as const)(
    "资金类裁决 %s 经财务确认 → resolved（即使 Assignment 仍停在 disputed）",
    (kind, workerBps) => {
      const view = workerDisputeView(
        assignment({ status: "disputed", disputedAt: AT }),
        confirmed(kind, { workerBps }),
        job(),
      );

      if (view?.kind !== "resolved") {
        expect.fail("confirmed money verdict should resolve");
      }
      expect(view.verdict).toBe(kind);
    },
  );

  it.each([
    ["payWorker", undefined],
    ["refundRequester", undefined],
    ["split", 4000],
  ] as const)(
    "资金类裁决 %s 已提交但财务还没确认（无 resolvedAt）→ awaiting，不提前露出结果",
    (kind, workerBps) => {
      const view = workerDisputeView(
        assignment({ status: "disputed", disputedAt: AT }),
        record({ verdictKind: kind, workerBps }),
        job(),
      );

      expect(view).toEqual({ kind: "awaiting" });
    },
  );

  it("resolvedAt 有值但 verdictKind 脏（rework 不结案）→ awaiting", () => {
    const view = workerDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      record({ verdictKind: "rework", resolvedAt: AT }),
      job(),
    );

    expect(view).toEqual({ kind: "awaiting" });
  });

  it("disputed 且没有 Dispute 记录 → awaiting（第二次打回自动进 Dispute，不 ensure 记录）", () => {
    const view = workerDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      undefined,
      job(),
    );

    expect(view).toEqual({ kind: "awaiting" });
  });

  it("rejected 且有 reworkOrderedAt → rework（disputedAt 保留）", () => {
    const view = workerDisputeView(
      assignment({ status: "rejected", disputedAt: AT }),
      record({ reworkOrderedAt: AT }),
      job(),
    );

    expect(view).toEqual({ kind: "rework" });
  });

  it("第一次打回（rejected、没有记录、没进过 Dispute）→ null", () => {
    const view = workerDisputeView(
      assignment({ status: "rejected" }),
      undefined,
      job(),
    );

    expect(view).toBeNull();
  });
});

describe("workerDisputeView：resolved 的 Worker 份额", () => {
  // 期望值一律现场调 disputeSettlementEntries 算（不手抄拆分公式）：
  // 视图取的就是它输出的 PAYABLE:<workerId> 分录金额。
  function payableShareCents(
    kind: MoneyVerdictKind,
    workerBps?: number,
  ): number {
    const entries = disputeSettlementEntries({
      kind,
      workerBps,
      job: job(),
      assignment: assignment({ status: "disputed", disputedAt: AT }),
      at: AT,
    });
    const entry = entries.find(
      (candidate) => candidate.to === "PAYABLE:worker-1",
    );
    return entry?.amount ?? 0;
  }

  it("全付 Worker：份额 = PAYABLE 分录的全额基数", () => {
    const view = workerDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      confirmed("payWorker"),
      job(),
    );

    expect(view).toEqual({
      kind: "resolved",
      verdict: "payWorker",
      workerAmountCents: payableShareCents("payWorker"),
    });
  });

  it("拆分：份额 = PAYABLE 分录的 Worker 份额（4000 bps，不是 Requester 份额）", () => {
    const view = workerDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      confirmed("split", { workerBps: 4000 }),
      job(),
    );
    if (view?.kind !== "resolved") {
      expect.fail("split verdict should resolve");
    }

    expect(view).toEqual({
      kind: "resolved",
      verdict: "split",
      workerAmountCents: payableShareCents("split", 4000),
    });
    // 拆分确实小于基数：这个断言锁住「取的是 Worker 份额不是全额」。
    expect(view.workerAmountCents).toBeLessThan(PRICE_CENTS);
  });

  it("全退 Requester：没有 PAYABLE 分录，Worker 份额为 0", () => {
    const view = workerDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      confirmed("refundRequester"),
      job(),
    );

    expect(view).toEqual({
      kind: "resolved",
      verdict: "refundRequester",
      workerAmountCents: 0,
    });
  });

  it("已批准 Variation 计入拆分基数（workerPayableOnAcceptance 的口径，不自己算）", () => {
    const withVariation = assignment({
      status: "disputed",
      disputedAt: AT,
      variations: [
        {
          amount: 3000,
          note: { text: "Extra hedge trimming", lang: "en" },
          proposedAt: AT,
          status: "approved",
          respondedAt: AT,
        },
      ],
    });
    const entries = disputeSettlementEntries({
      kind: "split",
      workerBps: 4000,
      job: job(),
      assignment: withVariation,
      at: AT,
    });
    const entry = entries.find(
      (candidate) => candidate.to === "PAYABLE:worker-1",
    );

    const view = workerDisputeView(
      withVariation,
      confirmed("split", { workerBps: 4000 }),
      job(),
    );
    if (view?.kind !== "resolved") {
      expect.fail("split verdict should resolve");
    }

    expect(view).toEqual({
      kind: "resolved",
      verdict: "split",
      workerAmountCents: entry?.amount ?? 0,
    });
    expect(view.workerAmountCents).toBe(6000);
  });
});
