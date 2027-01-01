// requesterDisputeView 的纯函数单测（#824）：判定顺序（resolvedAt 优先于
// status）、几种 awaitingOperator 的来源、退款金额取 Requester 侧分录
//（拆分取 Requester 份额、全付为 0）；全退的退款构成（#3773，ACC-018）：
// Service Fee / Payment Fee 不退的金额与「不收」的判定。内存数据即可，
// 不走 describePg。
import { describe, expect, it } from "vitest";

import { requesterDisputeView } from "./dispute-status";
import type { DisputeRecord } from "../core/dispute";
import { netForJob } from "../core/job-refund";
import type { LedgerEntry } from "../core/ledger";
import { PAYMENT_FEE_ACCOUNT } from "../core/payment-fee";
import type { Assignment, CategorySnapshot } from "../core/ports";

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

/** 账本分录的捷径：默认从本单托管账户汇给本单 Requester。 */
function entry(
  overrides: Partial<
    Pick<LedgerEntry, "from" | "to" | "amount" | "memo" | "jobId">
  > &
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

/** 最小可用的发布快照：只填本函数读的费率（发布时 Service Fee 5% +
 *  NZ$0.00、Payment Fee 2.5% + NZ$0.30，两项都收），其余按需覆盖；
 *  paymentFeeRate 传 undefined 即旧快照没有这个键。 */
function category(
  overrides: Partial<
    Pick<CategorySnapshot, "serviceFeeRate" | "paymentFeeRate">
  > = {},
): CategorySnapshot {
  return {
    categoryId: "category-1",
    callOutFee: 0,
    minPhotos: 1,
    warrantyDays: 7,
    evidenceType: "before-after",
    serviceFeeRate: { bps: 500, fixed: 0 },
    paymentFeeRate: { bps: 250, fixed: 30 },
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
      category(),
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
      category(),
    );

    expect(view).toEqual({ kind: "awaitingOperator" });
  });

  it("资金裁决已提交但财务还没确认（无 resolvedAt）→ awaitingOperator", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      record({ verdictKind: "refundRequester" }),
      [],
      category(),
    );

    expect(view).toEqual({ kind: "awaitingOperator" });
  });

  it("Rework 后又被打回（disputed、有 reworkOrderedAt）→ awaitingOperator", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      record({ reworkOrderedAt: AT }),
      [],
      category(),
    );

    expect(view).toEqual({ kind: "awaitingOperator" });
  });

  it("rejected 且有 reworkOrderedAt → reworkOrdered", () => {
    const view = requesterDisputeView(
      assignment({ status: "rejected", disputedAt: AT }),
      record({ reworkOrderedAt: AT }),
      [],
      category(),
    );

    expect(view).toEqual({ kind: "reworkOrdered" });
  });

  it("第一次打回（rejected、没有记录）→ none", () => {
    const view = requesterDisputeView(
      assignment({ status: "rejected" }),
      undefined,
      [],
      category(),
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("evidenceSubmitted、disputedAt 与 reworkOrderedAt 都有 → reworkSubmitted", () => {
    const view = requesterDisputeView(
      assignment({ status: "evidenceSubmitted", disputedAt: AT }),
      record({ reworkOrderedAt: AT }),
      [],
      category(),
    );

    expect(view).toEqual({ kind: "reworkSubmitted" });
  });

  it("evidenceSubmitted 但没有 Dispute 背景（首次交证据）→ none", () => {
    const view = requesterDisputeView(
      assignment({ status: "evidenceSubmitted" }),
      undefined,
      [],
      category(),
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("evidenceSubmitted、有 disputedAt 但没有 Dispute 记录 → none（缺 reworkOrderedAt 不算重交，#944 验收补测）", () => {
    const view = requesterDisputeView(
      assignment({ status: "evidenceSubmitted", disputedAt: AT }),
      undefined,
      [],
      category(),
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("evidenceSubmitted、有 reworkOrderedAt 但没有 disputedAt → none（#944 验收补测）", () => {
    const view = requesterDisputeView(
      assignment({ status: "evidenceSubmitted" }),
      record({ reworkOrderedAt: AT }),
      [],
      category(),
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("resolvedAt 有值但 verdictKind 脏（rework 不结案）→ awaitingOperator", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed", disputedAt: AT }),
      record({ verdictKind: "rework", resolvedAt: AT }),
      [],
      category(),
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
      category(),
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
      category(),
    );

    expect(view).toEqual({ kind: "none" });
  });

  it("已申诉未裁定（无 noShowVerdict、无 resolvedAt）→ none", () => {
    const view = requesterDisputeView(
      noShowAssignment(),
      record({ kind: "noShow" }),
      [],
      category(),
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
      category(),
    );

    // 全退多带两项费用的退回情况（#3773）：账本里没有费用分录时是不退 0。
    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 12000,
      serviceFee: { kind: "notRefunded", cents: 0 },
      paymentFee: { kind: "notRefunded", cents: 0 },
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
      category(),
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
      category(),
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
      category(),
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 18000,
      // 费用净额只认进出 FEE / PAYMENT_FEE 的分录，这条测试的分录都没碰
      // 这两个账户（捷径默认从托管账户出）。
      serviceFee: { kind: "notRefunded", cents: 0 },
      paymentFee: { kind: "notRefunded", cents: 0 },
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
      category(),
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 0,
      serviceFee: { kind: "notRefunded", cents: 0 },
      paymentFee: { kind: "notRefunded", cents: 0 },
    });
  });
});

// 全退的退款构成（#3773，ACC-018）：全退裁决只退 Job 金额（价格 + 已
// 批准 Variation），Service Fee 与 Payment Fee 留在 FEE / PAYMENT_FEE 不退
//（ADR 0004 边界 1，资金逻辑不改）。页面逐项列出，这里算出两项费用
// 「不退多少」或「发布时就不收」。
describe("requesterDisputeView：全退的退款构成（#3773）", () => {
  const refundRecord = () =>
    record({ verdictKind: "refundRequester", resolvedAt: AT });

  /** Requester 付款时的三笔分录（价格进托管、Service Fee 进 FEE、
   *  Payment Fee 进 PAYMENT_FEE），from 默认是托管账户，这里改回
   *  Requester。 */
  const paid = (
    overrides: Partial<
      Pick<LedgerEntry, "from" | "to" | "amount" | "memo" | "jobId">
    > &
      Pick<LedgerEntry, "amount" | "memo">,
  ): LedgerEntry => entry({ from: "REQUESTER:requester-1", ...overrides });

  it("两项费用都收：不退的金额取本 Job 账本的 FEE / PAYMENT_FEE 净额（含已批准 Variation 的费用），不按 job.price 重算", () => {
    const ledger: LedgerEntry[] = [
      // 发布付款：价格 12000 进托管，Service Fee 600、Payment Fee 390。
      paid({ amount: 12000, to: "SECURED:job-1", memo: "Secured Amount" }),
      paid({ amount: 600, to: "FEE", memo: "Service Fee" }),
      paid({ amount: 390, to: PAYMENT_FEE_ACCOUNT, memo: "Payment Fee" }),
      // 已批准的 Variation：追加 5000 进托管，另收 Service Fee 250、
      // Payment Fee 155（基数 = 追加金额 + 追加 Service Fee）。
      paid({ amount: 5000, to: "SECURED:job-1", memo: "Variation" }),
      paid({ amount: 250, to: "FEE", memo: "Variation Service Fee" }),
      paid({
        amount: 155,
        to: PAYMENT_FEE_ACCOUNT,
        memo: "Variation Payment Fee",
      }),
      // 裁决全退：只有一笔给 Requester，金额 = 价格 + 已批准 Variation；
      // 费用没有反向分录。
      entry({ amount: 17000, memo: "Dispute: Refund Requester" }),
      // 别的 Job 的费用分录不算。
      paid({ amount: 999, to: "FEE", memo: "Service Fee", jobId: "job-2" }),
      paid({
        amount: 99,
        to: PAYMENT_FEE_ACCOUNT,
        memo: "Payment Fee",
        jobId: "job-2",
      }),
    ];
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      refundRecord(),
      ledger,
      category(),
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 17000,
      serviceFee: { kind: "notRefunded", cents: 850 },
      paymentFee: { kind: "notRefunded", cents: 545 },
    });
    // 金额与账本实际一致：不退的恰好是账本里留在这两个账户的净额。
    const net = netForJob("job-1", ledger);
    expect(view).toMatchObject({
      serviceFee: { kind: "notRefunded", cents: net.feeNet },
      paymentFee: { kind: "notRefunded", cents: net.paymentFeeNet },
    });
  });

  it("Service Fee 费率 0/0（不收）：平台服务费一项是「不收」，不是金额；支付手续费照常不退", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      refundRecord(),
      [
        paid({ amount: 12000, to: "SECURED:job-1", memo: "Secured Amount" }),
        paid({ amount: 390, to: PAYMENT_FEE_ACCOUNT, memo: "Payment Fee" }),
        entry({ amount: 12000, memo: "Dispute: Refund Requester" }),
      ],
      category({ serviceFeeRate: { bps: 0, fixed: 0 } }),
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 12000,
      serviceFee: { kind: "notCharged" },
      paymentFee: { kind: "notRefunded", cents: 390 },
    });
  });

  it("支付手续费费率 0/0（不收，平台承担）：支付手续费一项是「不收」；平台服务费照常不退", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      refundRecord(),
      [
        paid({ amount: 12000, to: "SECURED:job-1", memo: "Secured Amount" }),
        paid({ amount: 600, to: "FEE", memo: "Service Fee" }),
        entry({ amount: 12000, memo: "Dispute: Refund Requester" }),
      ],
      category({ paymentFeeRate: { bps: 0, fixed: 0 } }),
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 12000,
      serviceFee: { kind: "notRefunded", cents: 600 },
      paymentFee: { kind: "notCharged" },
    });
  });

  it("旧快照没有 paymentFeeRate：按 0 处理（ADR 0033 §5），支付手续费一项是「不收」", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      refundRecord(),
      [entry({ amount: 12000, memo: "Dispute: Refund Requester" })],
      category({ paymentFeeRate: undefined }),
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 12000,
      serviceFee: { kind: "notRefunded", cents: 0 },
      paymentFee: { kind: "notCharged" },
    });
  });

  it("费率只收固定额或只收比例（不是 0/0）：照常按金额显示不退", () => {
    const ledger = [
      paid({ amount: 600, to: "FEE", memo: "Service Fee" }),
      paid({ amount: 30, to: PAYMENT_FEE_ACCOUNT, memo: "Payment Fee" }),
    ];

    const fixedOnly = requesterDisputeView(
      assignment({ status: "disputed" }),
      refundRecord(),
      ledger,
      category({
        serviceFeeRate: { bps: 0, fixed: 50 },
        paymentFeeRate: { bps: 0, fixed: 30 },
      }),
    );
    expect(fixedOnly).toMatchObject({
      serviceFee: { kind: "notRefunded", cents: 600 },
      paymentFee: { kind: "notRefunded", cents: 30 },
    });

    const bpsOnly = requesterDisputeView(
      assignment({ status: "disputed" }),
      refundRecord(),
      ledger,
      category({
        serviceFeeRate: { bps: 500, fixed: 0 },
        paymentFeeRate: { bps: 250, fixed: 0 },
      }),
    );
    expect(bpsOnly).toMatchObject({
      serviceFee: { kind: "notRefunded", cents: 600 },
      paymentFee: { kind: "notRefunded", cents: 30 },
    });
  });

  it("账本净额为 0 但快照费率不是 0（Coupon 单）：仍是「不退 0」，「不收」只看快照费率", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      refundRecord(),
      [entry({ amount: 12000, memo: "Dispute: Refund Requester" })],
      category(),
    );

    expect(view).toMatchObject({
      serviceFee: { kind: "notRefunded", cents: 0 },
      paymentFee: { kind: "notRefunded", cents: 0 },
    });
  });

  it("没有发布快照的旧单：平台服务费不知道费率，按账本净额显示不退；支付手续费按 0 处理", () => {
    const view = requesterDisputeView(
      assignment({ status: "disputed" }),
      refundRecord(),
      [paid({ amount: 600, to: "FEE", memo: "Service Fee" })],
      undefined,
    );

    expect(view).toEqual({
      kind: "resolved",
      verdictKind: "refundRequester",
      refundCents: 0,
      serviceFee: { kind: "notRefunded", cents: 600 },
      paymentFee: { kind: "notCharged" },
    });
  });

  it("全退之外的结果不带费用两项：全付 Worker 与拆分的视图形状不变", () => {
    const ledger = [
      paid({ amount: 600, to: "FEE", memo: "Service Fee" }),
      paid({ amount: 390, to: PAYMENT_FEE_ACCOUNT, memo: "Payment Fee" }),
    ];

    const payWorker = requesterDisputeView(
      assignment({ status: "disputed" }),
      record({ verdictKind: "payWorker", resolvedAt: AT }),
      ledger,
      category(),
    );
    expect(Object.keys(payWorker).sort()).toEqual(["kind", "refundCents", "verdictKind"]);

    const split = requesterDisputeView(
      assignment({ status: "disputed" }),
      record({ verdictKind: "split", workerBps: 4000, resolvedAt: AT }),
      ledger,
      category(),
    );
    expect(Object.keys(split).sort()).toEqual(["kind", "refundCents", "verdictKind"]);
  });
});
