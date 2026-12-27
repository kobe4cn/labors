// postGrabCancelAmounts 的纯函数单测（#893）：金额全部取自账本分录，
// 按 memo 精确匹配——Abandonment（"Refund Secured Amount (Abandonment)"）
// 与 Grab 前退款（"Refund Secured Amount" / "Refund Service Fee"）的
// memo 都不含 "Refund" 精确匹配，不会混进来。内存数据即可，不走
// describePg；核对总数可用 netForJob（app/core/job-refund.ts）。
import { describe, expect, it } from "vitest";

import {
  abandonedAfterStart,
  abandonmentRefundLine,
  abandonmentVariationRefundGroups,
  expiredRefundAmounts,
  postGrabCancelAmounts,
  refundCardAmounts,
} from "./cancel-settlement";
import {
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "../core/abandonment-variation-refund";
import { netForJob } from "../core/job-refund";
import { PAYMENT_FEE_ACCOUNT } from "../core/payment-fee";
import type { LedgerEntry } from "../core/ledger";
import type { Assignment, Job } from "../core/ports";

const AT = new Date("2027-01-10T08:00:00.000Z");

/** 账本分录的捷径：默认从本单托管账户出、退给本单 Requester。 */
function entry(
  overrides: Partial<
    Pick<
      LedgerEntry,
      "id" | "from" | "to" | "amount" | "memo" | "jobId" | "at"
    >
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

/** Job 的捷径（写法同 job-rows.test.ts）。 */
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

/** Assignment 的捷径（写法同 job-rows.test.ts）。 */
function assignment(
  overrides: Partial<Assignment> & { jobId: string },
): Assignment {
  return {
    id: `assignment-${overrides.jobId}`,
    workerId: "worker-1",
    requesterId: "requester-1",
    status: "grabbed",
    grabbedAt: new Date("2027-01-02T00:00:00Z"),
    variations: [],
    rejections: [],
    ...overrides,
  };
}

describe("postGrabCancelAmounts", () => {
  it("只有 Refund 时：退回该金额、Call-out Fee 为 0", () => {
    const ledger = [
      entry({
        amount: 8000,
        from: "REQUESTER:requester-1",
        to: "SECURED:job-1",
        memo: "Fund Secured Amount",
      }),
      entry({ amount: 530, to: "FEE", from: "REQUESTER:requester-1", memo: "Service Fee" }),
      entry({ id: "refund-1", amount: 8000, memo: "Refund" }),
    ];
    expect(postGrabCancelAmounts("job-1", ledger)).toEqual({
      refundCents: 8000,
      callOutFeeCents: 0,
      // 退款行带分录 id（#1876）：供 loader 按网关结果对账。
      refundLines: [{ cents: 8000, ledgerEntryId: "refund-1" }],
    });
  });

  it("Refund 与 Call-out Fee 都有时分别加总（#19 plumbing 的数字）", () => {
    // 托管入账：Job 价格进 SECURED，Service Fee 直接进 FEE（不经过
    // SECURED）。
    const funding = [
      entry({
        amount: 10000,
        from: "REQUESTER:requester-1",
        to: "SECURED:job-1",
        memo: "Fund Secured Amount",
      }),
      entry({ amount: 530, to: "FEE", from: "REQUESTER:requester-1", memo: "Service Fee" }),
    ];
    const ledger = [
      ...funding,
      entry({ amount: 8000, to: "PAYABLE:worker-1", memo: "Call-out Fee" }),
      entry({ id: "refund-2", amount: 2000, memo: "Refund" }),
    ];
    const amounts = postGrabCancelAmounts("job-1", ledger);
    expect(amounts).toEqual({
      refundCents: 2000,
      callOutFeeCents: 8000,
      refundLines: [{ cents: 2000, ledgerEntryId: "refund-2" }],
    });
    // 退回 + Call-out Fee 应等于取消前一刻的托管净额（验收标准的核对
    // 方式；结算分录写完后 SECURED 清空，所以用取消前的账本算）。
    const { securedNet } = netForJob("job-1", funding);
    expect(amounts.refundCents + amounts.callOutFeeCents).toBe(securedNet);
  });

  it("别的 Job 的分录不计入（同名 memo、同前缀账户）", () => {
    const ledger = [
      entry({ id: "refund-1", amount: 8000, memo: "Refund" }),
      entry({ amount: 9999, memo: "Refund", jobId: "job-2" }),
      entry({
        amount: 9999,
        to: "PAYABLE:worker-1",
        memo: "Call-out Fee",
        jobId: "job-2",
      }),
    ];
    expect(postGrabCancelAmounts("job-1", ledger)).toEqual({
      refundCents: 8000,
      callOutFeeCents: 0,
      refundLines: [{ cents: 8000, ledgerEntryId: "refund-1" }],
    });
  });

  it("多条 Refund 分录各成一行（不合并），行按账本顺序（#1876）", () => {
    const ledger = [
      entry({ id: "refund-1", amount: 2000, memo: "Refund" }),
      entry({ id: "refund-2", amount: 3000, memo: "Refund" }),
    ];
    expect(postGrabCancelAmounts("job-1", ledger)).toEqual({
      refundCents: 5000,
      callOutFeeCents: 0,
      refundLines: [
        { cents: 2000, ledgerEntryId: "refund-1" },
        { cents: 3000, ledgerEntryId: "refund-2" },
      ],
    });
  });

  it("Abandonment 与 Grab 前退款的 memo 不计入（按 memo 精确匹配）", () => {
    const ledger = [
      // Abandonment 退回：memo 不同、且从 GUARANTEE 出。
      entry({
        amount: 7000,
        from: "GUARANTEE",
        memo: "Refund Secured Amount (Abandonment)",
      }),
      // Grab 前整单退款：Job 价格与 Service Fee 两笔。
      entry({ amount: 8000, memo: "Refund Secured Amount" }),
      entry({
        amount: 530,
        from: "FEE",
        memo: "Refund Service Fee",
      }),
    ];
    expect(postGrabCancelAmounts("job-1", ledger)).toEqual({
      refundCents: 0,
      callOutFeeCents: 0,
      refundLines: [],
    });
  });

  it("memo 相同但账户不对的分录不计入：to 不是 REQUESTER:/PAYABLE:、from 不是本单托管账户、近似 memo（#981 验收补测）", () => {
    const ledger = [
      entry({ id: "refund-1", amount: 2000, memo: "Refund" }),
      entry({ amount: 8000, to: "PAYABLE:worker-1", memo: "Call-out Fee" }),
      // memo 对、to 不对
      entry({ amount: 111, to: "FEE", memo: "Refund" }),
      entry({ amount: 222, to: "GUARANTEE", memo: "Call-out Fee" }),
      // memo 对、from 不是本单托管账户
      entry({ amount: 333, from: "GUARANTEE", memo: "Refund" }),
      entry({
        amount: 444,
        from: "FEE",
        to: "PAYABLE:worker-1",
        memo: "Call-out Fee",
      }),
      // 近似 memo
      entry({
        amount: 555,
        to: "PAYABLE:worker-1",
        memo: "Call-out Fee (Abandonment)",
      }),
    ];
    expect(postGrabCancelAmounts("job-1", ledger)).toEqual({
      refundCents: 2000,
      callOutFeeCents: 8000,
      refundLines: [{ cents: 2000, ledgerEntryId: "refund-1" }],
    });
  });

  it("没有分录时结果为 0、退款行列表为空", () => {
    expect(postGrabCancelAmounts("job-1", [])).toEqual({
      refundCents: 0,
      callOutFeeCents: 0,
      refundLines: [],
    });
  });
});

describe("abandonmentRefundLine（#1876）", () => {
  it("开工后放弃的退回分录：金额与分录 id（memo 完整等于 Refund Secured Amount (Abandonment)）", () => {
    const ledger = [
      entry({
        id: "fund-1",
        amount: 12000,
        from: "REQUESTER:requester-1",
        to: "SECURED:job-1",
        memo: "Secured Amount",
      }),
      entry({
        id: "abandon-1",
        amount: 12000,
        memo: "Refund Secured Amount (Abandonment)",
      }),
    ];
    expect(abandonmentRefundLine("job-1", ledger)).toEqual({
      cents: 12000,
      ledgerEntryId: "abandon-1",
    });
  });

  it("降价与 Grab 后取消的退款分录不算：memo 必须完整等于，不能前缀匹配", () => {
    // 降过价再开工后放弃：账本里有降价写的 "Refund Secured Amount"
    // （金额 1000），Grab 后取消写的是 "Refund"——都不该被当成放弃退款。
    const ledger = [
      entry({ id: "drop-1", amount: 1000, memo: "Refund Secured Amount" }),
      entry({ id: "refund-1", amount: 2000, memo: "Refund" }),
      entry({
        id: "abandon-1",
        amount: 11000,
        memo: "Refund Secured Amount (Abandonment)",
      }),
    ];
    expect(abandonmentRefundLine("job-1", ledger)).toEqual({
      cents: 11000,
      ledgerEntryId: "abandon-1",
    });
    expect(
      abandonmentRefundLine("job-1", [
        entry({ id: "drop-1", amount: 1000, memo: "Refund Secured Amount" }),
        entry({ id: "refund-1", amount: 2000, memo: "Refund" }),
      ]),
    ).toBeNull();
  });

  it("账户形状不对的不算：from 不是本单托管、to 不是 REQUESTER:、别的 Job 的分录", () => {
    const ledger = [
      entry({
        id: "guarantee-1",
        amount: 111,
        from: "GUARANTEE",
        memo: "Refund Secured Amount (Abandonment)",
      }),
      entry({
        id: "fee-1",
        amount: 222,
        to: "FEE",
        memo: "Refund Secured Amount (Abandonment)",
      }),
      entry({
        id: "other-1",
        amount: 333,
        jobId: "job-2",
        memo: "Refund Secured Amount (Abandonment)",
      }),
    ];
    expect(abandonmentRefundLine("job-1", ledger)).toBeNull();
  });

  it("同 memo 多条取最后一条（同 lastRefundEntry 口径）；没有分录（空账本）为 null", () => {
    const ledger = [
      entry({
        id: "abandon-1",
        amount: 100,
        memo: "Refund Secured Amount (Abandonment)",
      }),
      entry({
        id: "abandon-2",
        amount: 200,
        memo: "Refund Secured Amount (Abandonment)",
      }),
    ];
    expect(abandonmentRefundLine("job-1", ledger)).toEqual({
      cents: 200,
      ledgerEntryId: "abandon-2",
    });
    expect(abandonmentRefundLine("job-1", [])).toBeNull();
  });
});

describe("abandonmentVariationRefundGroups（#3049）", () => {
  // 一次开始前放弃的三条退款分录（#3048 用同一个 now 写，AT 同一刻）。
  const ABANDON_AT = new Date("2027-01-10T08:00:00.000Z");

  it("三条 Abandonment Variation 退款分录分成一组：三项各带金额与分录 id", () => {
    const ledger = [
      entry({
        id: "fund-1",
        amount: 3000,
        from: "REQUESTER:requester-1",
        to: "SECURED:job-1",
        memo: "Secured Amount",
        at: ABANDON_AT,
      }),
      entry({
        id: "var-amount-1",
        amount: 3000,
        memo: ABANDONMENT_VARIATION_MEMO,
        at: ABANDON_AT,
      }),
      entry({
        id: "var-service-fee-1",
        amount: 150,
        from: "FEE",
        memo: ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
        at: ABANDON_AT,
      }),
      entry({
        id: "var-payment-fee-1",
        amount: 85,
        from: PAYMENT_FEE_ACCOUNT,
        memo: ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
        at: ABANDON_AT,
      }),
    ];
    expect(abandonmentVariationRefundGroups("job-1", ledger)).toEqual([
      {
        at: ABANDON_AT,
        amount: { cents: 3000, ledgerEntryId: "var-amount-1" },
        serviceFee: { cents: 150, ledgerEntryId: "var-service-fee-1" },
        paymentFee: { cents: 85, ledgerEntryId: "var-payment-fee-1" },
      },
    ]);
  });

  it("支付手续费分录没有（该项为 0 不写，#3048）：paymentFee 为 null，其余两项照常", () => {
    const ledger = [
      entry({
        id: "var-amount-1",
        amount: 2000,
        memo: ABANDONMENT_VARIATION_MEMO,
        at: ABANDON_AT,
      }),
      entry({
        id: "var-service-fee-1",
        amount: 100,
        from: "FEE",
        memo: ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
        at: ABANDON_AT,
      }),
    ];
    expect(abandonmentVariationRefundGroups("job-1", ledger)).toEqual([
      {
        at: ABANDON_AT,
        amount: { cents: 2000, ledgerEntryId: "var-amount-1" },
        serviceFee: { cents: 100, ledgerEntryId: "var-service-fee-1" },
        paymentFee: null,
      },
    ]);
  });

  it("两次放弃按分录 at 分成两组，组按 at 升序排列", () => {
    const FIRST_AT = new Date("2027-01-10T08:00:00.000Z");
    const SECOND_AT = new Date("2027-01-10T09:00:00.000Z");
    const ledger = [
      entry({
        id: "var-amount-2",
        amount: 5000,
        memo: ABANDONMENT_VARIATION_MEMO,
        at: SECOND_AT,
      }),
      entry({
        id: "var-amount-1",
        amount: 3000,
        memo: ABANDONMENT_VARIATION_MEMO,
        at: FIRST_AT,
      }),
      entry({
        id: "var-service-fee-1",
        amount: 150,
        from: "FEE",
        memo: ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
        at: FIRST_AT,
      }),
    ];
    expect(abandonmentVariationRefundGroups("job-1", ledger)).toEqual([
      {
        at: FIRST_AT,
        amount: { cents: 3000, ledgerEntryId: "var-amount-1" },
        serviceFee: { cents: 150, ledgerEntryId: "var-service-fee-1" },
        paymentFee: null,
      },
      {
        at: SECOND_AT,
        amount: { cents: 5000, ledgerEntryId: "var-amount-2" },
        serviceFee: null,
        paymentFee: null,
      },
    ]);
  });

  it("取消退款与开工后放弃的分录不算：memo 必须精确等于三个 Abandonment Variation memo", () => {
    const ledger = [
      entry({ id: "refund-1", amount: 12000, memo: "Refund" }),
      entry({ id: "secured-1", amount: 12000, memo: "Refund Secured Amount" }),
      entry({ id: "fee-1", amount: 600, memo: "Refund Service Fee" }),
      entry({ id: "pay-fee-1", amount: 370, memo: "Refund Payment Fee" }),
      entry({
        id: "abandon-secured-1",
        amount: 12000,
        memo: "Refund Secured Amount (Abandonment)",
      }),
      entry({
        id: "var-amount-1",
        amount: 3000,
        memo: ABANDONMENT_VARIATION_MEMO,
        at: ABANDON_AT,
      }),
    ];
    expect(abandonmentVariationRefundGroups("job-1", ledger)).toEqual([
      {
        at: ABANDON_AT,
        amount: { cents: 3000, ledgerEntryId: "var-amount-1" },
        serviceFee: null,
        paymentFee: null,
      },
    ]);
  });

  it("别的 Job 的分录不计入", () => {
    const ledger = [
      entry({
        id: "other-1",
        amount: 3000,
        memo: ABANDONMENT_VARIATION_MEMO,
        jobId: "job-2",
        at: ABANDON_AT,
      }),
    ];
    expect(abandonmentVariationRefundGroups("job-1", ledger)).toEqual([]);
  });

  it("没有分录（账本为空）返回空数组", () => {
    expect(abandonmentVariationRefundGroups("job-1", [])).toEqual([]);
  });
});

describe("expiredRefundAmounts（#1574）", () => {
  /** 发布时的入账两笔（写法同 refundEntriesForJob 的测试）。 */
  const funding = [
    entry({
      amount: 12000,
      from: "REQUESTER:requester-1",
      to: "SECURED:job-1",
      memo: "Secured Amount",
    }),
    entry({
      amount: 630,
      from: "REQUESTER:requester-1",
      to: "FEE",
      memo: "Service Fee",
    }),
  ];

  it("到点过期：Job 价格与 Service Fee 取两条退款分录的金额", () => {
    const ledger = [
      ...funding,
      entry({ amount: 12000, memo: "Refund Secured Amount" }),
      entry({ amount: 630, from: "FEE", memo: "Refund Service Fee" }),
    ];
    expect(expiredRefundAmounts("job-1", ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 0,
    });
  });

  it("到点过期：支付手续费也退时取第三条退款分录的金额，三行之和等于账本三笔退款分录之和（ADR 0033，#2996）", () => {
    // 12000 + 600 + 370 = 12970，写法照 refundEntriesForJob 的三笔分录。
    const ledger = [
      ...funding,
      entry({
        amount: 370,
        from: "REQUESTER:requester-1",
        to: "PAYMENT_FEE",
        memo: "Payment Fee",
      }),
      entry({ amount: 12000, memo: "Refund Secured Amount" }),
      entry({ amount: 600, from: "FEE", memo: "Refund Service Fee" }),
      entry({ amount: 370, from: "PAYMENT_FEE", memo: "Refund Payment Fee" }),
    ];
    const amounts = expiredRefundAmounts("job-1", ledger);
    expect(amounts).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 600,
      paymentFeeCents: 370,
    });
    expect(
      amounts!.jobPriceCents + amounts!.serviceFeeCents + amounts!.paymentFeeCents,
    ).toBe(12_970);
    expect(
      ledger
        .filter((e) => e.memo.startsWith("Refund"))
        .reduce((sum, e) => sum + e.amount, 0),
    ).toBe(12_970);
  });

  it("到点过期：没有支付手续费退款分录（旧单）时 paymentFeeCents 是 0（#2996）", () => {
    const ledger = [
      ...funding,
      entry({ amount: 12000, memo: "Refund Secured Amount" }),
      entry({ amount: 630, from: "FEE", memo: "Refund Service Fee" }),
    ];
    expect(expiredRefundAmounts("job-1", ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 0,
    });
  });

  it("降价后过期：各取最后一条（过期那笔），不把同 memo 的分录加总", () => {
    const ledger = [
      ...funding,
      // 降价到 11000：先退价差 1000 与 Service Fee 差额 50。
      entry({ amount: 1000, memo: "Refund Secured Amount" }),
      entry({ amount: 50, from: "FEE", memo: "Refund Service Fee" }),
      // 到点过期：剩下的 11000 与 580。
      entry({ amount: 11000, memo: "Refund Secured Amount" }),
      entry({ amount: 580, from: "FEE", memo: "Refund Service Fee" }),
    ];
    expect(expiredRefundAmounts("job-1", ledger)).toEqual({
      jobPriceCents: 11000,
      serviceFeeCents: 580,
      paymentFeeCents: 0,
    });
  });

  it("没有整单退款分录时为 null：账本为空、只有入账、只有开工后 Abandonment 的退回", () => {
    expect(expiredRefundAmounts("job-1", [])).toBeNull();
    expect(expiredRefundAmounts("job-1", funding)).toBeNull();
    // 开工后放弃：memo 带 "(Abandonment)" 后缀（按 memo 精确匹配不算），
    // 且 Service Fee 不退——不能显示成两行都退。
    expect(
      expiredRefundAmounts("job-1", [
        ...funding,
        entry({ amount: 12000, memo: "Refund Secured Amount (Abandonment)" }),
      ]),
    ).toBeNull();
    // 只有 Service Fee 的退款分录（没退 Job 价格）同样不算。
    expect(
      expiredRefundAmounts("job-1", [
        ...funding,
        entry({ amount: 630, from: "FEE", memo: "Refund Service Fee" }),
      ]),
    ).toBeNull();
  });

  it("Job 价格退了、Service Fee 分录没有：Service Fee 是 0", () => {
    const ledger = [
      ...funding,
      entry({ amount: 12000, memo: "Refund Secured Amount" }),
    ];
    expect(expiredRefundAmounts("job-1", ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 0,
      paymentFeeCents: 0,
    });
  });

  it("别的 Job 的分录不计入", () => {
    const ledger = [
      ...funding,
      entry({ amount: 12000, memo: "Refund Secured Amount" }),
      entry({ amount: 630, from: "FEE", memo: "Refund Service Fee" }),
      entry({ amount: 9999, memo: "Refund Secured Amount", jobId: "job-2" }),
      entry({
        amount: 9999,
        from: "FEE",
        memo: "Refund Service Fee",
        jobId: "job-2",
      }),
    ];
    expect(expiredRefundAmounts("job-1", ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 0,
    });
  });
});

describe("abandonedAfterStart（#1872）", () => {
  it("withdrawn 且 abandonedAt 在时间窗开始之后才算开工后放弃", () => {
    const start = new Date("2027-01-08T20:00:00Z");
    expect(
      abandonedAfterStart(
        job({ id: "job-1" }),
        [assignment({ jobId: "job-1", status: "withdrawn", abandonedAt: new Date("2027-01-08T20:05:00Z") })],
      ),
    ).toBe(true);
    // 开工前放弃（#631）：也是 withdrawn + abandonedAt，不算。
    expect(
      abandonedAfterStart(
        job({ id: "job-1" }),
        [assignment({ jobId: "job-1", status: "withdrawn", abandonedAt: new Date("2027-01-08T19:00:00Z") })],
      ),
    ).toBe(false);
    // 在岗的（不是 withdrawn）不算。
    expect(
      abandonedAfterStart(job({ id: "job-1" }), [assignment({ jobId: "job-1" })]),
    ).toBe(false);
    // 别的单的 Assignment 不算。
    expect(
      abandonedAfterStart(
        job({ id: "job-1" }),
        [
          assignment({
            jobId: "job-2",
            status: "withdrawn",
            abandonedAt: new Date("2027-01-08T20:05:00Z"),
          }),
        ],
      ),
    ).toBe(false);
  });
});

describe("refundCardAmounts（#1872）", () => {
  /** 发布时的入账两笔（写法同 expiredRefundAmounts 的用例）。 */
  const funding = [
    entry({
      id: "fund-1",
      amount: 12000,
      from: "REQUESTER:requester-1",
      to: "SECURED:job-1",
      memo: "Secured Amount",
    }),
    entry({
      id: "fee-1",
      amount: 630,
      from: "REQUESTER:requester-1",
      to: "FEE",
      memo: "Service Fee",
    }),
  ];

  it("Grab 前取消：支付手续费也退时返回三行（金额与分录 id），三行之和等于账本三笔退款分录之和（ADR 0033，#2996）", () => {
    // 12000 + 600 + 370 = 12970，分录写法照 refundEntriesForJob。
    const ledger = [
      ...funding,
      entry({
        amount: 370,
        from: "REQUESTER:requester-1",
        to: "PAYMENT_FEE",
        memo: "Payment Fee",
      }),
      entry({ id: "refund-price", amount: 12000, memo: "Refund Secured Amount" }),
      entry({ id: "refund-fee", amount: 600, from: "FEE", memo: "Refund Service Fee" }),
      entry({
        id: "refund-payment-fee",
        amount: 370,
        from: "PAYMENT_FEE",
        memo: "Refund Payment Fee",
      }),
    ];
    const amounts = refundCardAmounts(
      job({ id: "job-1", status: "cancelled" }),
      [],
      ledger,
    );
    expect(amounts).toEqual({
      jobPrice: { cents: 12000, ledgerEntryId: "refund-price" },
      serviceFee: { cents: 600, ledgerEntryId: "refund-fee" },
      paymentFee: { cents: 370, ledgerEntryId: "refund-payment-fee" },
    });
    expect(
      amounts!.jobPrice.cents + amounts!.serviceFee.cents + amounts!.paymentFee.cents,
    ).toBe(12_970);
    expect(
      ledger
        .filter((e) => e.memo.startsWith("Refund"))
        .reduce((sum, e) => sum + e.amount, 0),
    ).toBe(12_970);
  });

  it("Grab 前取消、没有支付手续费退款分录（旧单）：paymentFee.cents 是 0、id 为 undefined（#2996）", () => {
    const ledger = [
      ...funding,
      entry({ id: "refund-price", amount: 12000, memo: "Refund Secured Amount" }),
      entry({ id: "refund-fee", amount: 630, from: "FEE", memo: "Refund Service Fee" }),
    ];
    expect(
      refundCardAmounts(job({ id: "job-1", status: "cancelled" }), [], ledger),
    ).toEqual({
      jobPrice: { cents: 12000, ledgerEntryId: "refund-price" },
      serviceFee: { cents: 630, ledgerEntryId: "refund-fee" },
      paymentFee: { cents: 0, ledgerEntryId: undefined },
    });
  });

  it("降过价再取消：分录 id 与 Service Fee 取最后一条（整单退回那笔），不取降价那笔、不加总", () => {
    // 降价到 11000：先退价差 1000 与 Service Fee 差额 50，取消再整单退。
    const ledger = [
      ...funding,
      entry({ id: "drop-price", amount: 1000, memo: "Refund Secured Amount" }),
      entry({ id: "drop-fee", amount: 50, from: "FEE", memo: "Refund Service Fee" }),
      entry({ id: "cancel-price", amount: 11000, memo: "Refund Secured Amount" }),
      entry({ id: "cancel-fee", amount: 580, from: "FEE", memo: "Refund Service Fee" }),
    ];
    expect(
      refundCardAmounts(job({ id: "job-1", status: "cancelled", price: 11000 }), [], ledger),
    ).toEqual({
      jobPrice: { cents: 11000, ledgerEntryId: "cancel-price" },
      serviceFee: { cents: 580, ledgerEntryId: "cancel-fee" },
      paymentFee: { cents: 0, ledgerEntryId: undefined },
    });
  });

  it("Grab 前取消、账本没有退款分录：金额仍显示 job.price 与 0，分录 id 为 undefined", () => {
    expect(
      refundCardAmounts(job({ id: "job-1", status: "cancelled" }), [], funding),
    ).toEqual({
      jobPrice: { cents: 12000, ledgerEntryId: undefined },
      serviceFee: { cents: 0, ledgerEntryId: undefined },
      paymentFee: { cents: 0, ledgerEntryId: undefined },
    });
  });

  it("Grab 后取消（有未放弃的 Assignment）：null，两格维持调用方原来的算法", () => {
    const ledger = [
      ...funding,
      entry({ id: "refund-price", amount: 12000, memo: "Refund Secured Amount" }),
    ];
    expect(
      refundCardAmounts(
        job({ id: "job-1", status: "cancelled" }),
        [assignment({ jobId: "job-1", status: "withdrawn" })],
        ledger,
      ),
    ).toBeNull();
  });

  it("No-show 取消后（当前 Assignment 带 noShowAt）：两行全退，金额与取消前卡片一致（#2603，ADR 0022）", () => {
    // cancelNoShowJob 写的是 refundEntriesForJob 的两种分录：SECURED 与
    // FEE 各退净额一笔。金额故意取净额以外的可区分值也断言分录 id。
    const ledger = [
      ...funding,
      entry({ id: "refund-price", amount: 12000, memo: "Refund Secured Amount" }),
      entry({ id: "refund-fee", amount: 630, from: "FEE", memo: "Refund Service Fee" }),
    ];
    expect(
      refundCardAmounts(
        job({ id: "job-1", status: "cancelled" }),
        [
          assignment({
            jobId: "job-1",
            status: "withdrawn",
            noShowAt: new Date("2027-01-02T03:00:00Z"),
          }),
        ],
        ledger,
      ),
    ).toEqual({
      jobPrice: { cents: 12000, ledgerEntryId: "refund-price" },
      serviceFee: { cents: 630, ledgerEntryId: "refund-fee" },
      paymentFee: { cents: 0, ledgerEntryId: undefined },
    });
  });

  it("No-show 判定但 Job 仍 grabbed：null，详情页只显示 No-show 卡、没有退款卡（#2603）", () => {
    expect(
      refundCardAmounts(
        job({ id: "job-1", status: "grabbed" }),
        [
          assignment({
            jobId: "job-1",
            status: "withdrawn",
            noShowAt: new Date("2027-01-02T03:00:00Z"),
          }),
        ],
        funding,
      ),
    ).toBeNull();
  });

  it("到点过期：金额与分录 id 取最后两条退款分录（expiredRefundAmounts 口径）", () => {
    const ledger = [
      ...funding,
      entry({ id: "refund-price", amount: 12000, memo: "Refund Secured Amount" }),
      entry({ id: "refund-fee", amount: 630, from: "FEE", memo: "Refund Service Fee" }),
    ];
    expect(
      refundCardAmounts(job({ id: "job-1", status: "expired" }), [], ledger),
    ).toEqual({
      jobPrice: { cents: 12000, ledgerEntryId: "refund-price" },
      serviceFee: { cents: 630, ledgerEntryId: "refund-fee" },
      paymentFee: { cents: 0, ledgerEntryId: undefined },
    });
  });

  it("开工前放弃、回到 open、没人再抢而过期：照样返回两行（开工前放弃不算 abandonedAfterStart）", () => {
    const ledger = [
      ...funding,
      entry({ id: "refund-price", amount: 12000, memo: "Refund Secured Amount" }),
      entry({ id: "refund-fee", amount: 630, from: "FEE", memo: "Refund Service Fee" }),
    ];
    expect(
      refundCardAmounts(
        job({ id: "job-1", status: "expired" }),
        [
          assignment({
            jobId: "job-1",
            status: "withdrawn",
            abandonedAt: new Date("2027-01-03T00:00:00Z"),
          }),
        ],
        ledger,
      ),
    ).toEqual({
      jobPrice: { cents: 12000, ledgerEntryId: "refund-price" },
      serviceFee: { cents: 630, ledgerEntryId: "refund-fee" },
      paymentFee: { cents: 0, ledgerEntryId: undefined },
    });
  });

  it("开工后放弃而过期：null（Abandonment 的分录 memo 不同，Service Fee 不退，ADR 0004）", () => {
    // 降过价的单账本里还有降价写的同 memo 分录：去掉 abandonedAfterStart
    // 判定的话，secured 有值、这里会错显示成整单退款——所以必须降过价。
    const ledger = [
      ...funding,
      entry({ id: "drop-price", amount: 1000, memo: "Refund Secured Amount" }),
      entry({ id: "drop-fee", amount: 50, from: "FEE", memo: "Refund Service Fee" }),
      entry({
        id: "abandon-price",
        amount: 12000,
        memo: "Refund Secured Amount (Abandonment)",
      }),
    ];
    expect(
      refundCardAmounts(
        job({ id: "job-1", status: "expired" }),
        [
          assignment({
            jobId: "job-1",
            status: "withdrawn",
            abandonedAt: new Date("2027-01-08T20:05:00Z"),
          }),
        ],
        ledger,
      ),
    ).toBeNull();
  });

  it.each(["open", "grabbed", "pendingPayment", "paymentFailed"] as const)(
    "其余状态（%s）不显示退款卡：null",
    (status) => {
      const ledger = [
        ...funding,
        entry({ id: "refund-price", amount: 12000, memo: "Refund Secured Amount" }),
        entry({ id: "refund-fee", amount: 630, from: "FEE", memo: "Refund Service Fee" }),
      ];
      expect(
        refundCardAmounts(job({ id: "job-1", status }), [], ledger),
      ).toBeNull();
    },
  );

  it("别的 Job 的退款分录不计入：没有自己的分录时金额回落、id 为 undefined", () => {
    const ledger = [
      ...funding,
      entry({
        id: "other-price",
        amount: 9999,
        memo: "Refund Secured Amount",
        jobId: "job-2",
      }),
      entry({
        id: "other-fee",
        amount: 9999,
        from: "FEE",
        memo: "Refund Service Fee",
        jobId: "job-2",
      }),
    ];
    expect(
      refundCardAmounts(job({ id: "job-1", status: "cancelled" }), [], ledger),
    ).toEqual({
      jobPrice: { cents: 12000, ledgerEntryId: undefined },
      serviceFee: { cents: 0, ledgerEntryId: undefined },
      paymentFee: { cents: 0, ledgerEntryId: undefined },
    });
  });
});
