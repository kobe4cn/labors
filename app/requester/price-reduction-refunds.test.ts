// priceReductionRefunds 的纯函数单测（#3702，REF-007/REF-051）：Grab 前
// 降价退的差价按分录 at 分组，排除 refundCard 已用的分录 id 后取消 /
// 过期的整单退款不混进来。内存数据即可，不走 describePg；entry / job
// 小工厂与 cancel-settlement.test.ts 同形。
import { describe, expect, it } from "vitest";

import type { LedgerEntry } from "../core/ledger";
import type { Assignment, Job } from "../core/ports";
import { refundCardAmounts } from "./cancel-settlement";
import { priceReductionRefundGroups } from "./price-reduction-refunds";

const AT = new Date("2027-01-10T08:00:00.000Z");

/** 账本分录的捷径（写法同 cancel-settlement.test.ts）：默认从本单托管
 *  账户出、退给本单 Requester。 */
function entry(
  overrides: Partial<
    Pick<LedgerEntry, "id" | "from" | "to" | "amount" | "memo" | "jobId" | "at">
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

/** Job 的捷径（写法同 cancel-settlement.test.ts）。 */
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

/** Assignment 的捷径（写法同 cancel-settlement.test.ts）。 */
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

/** 发布时的入账两笔（价差按这两笔的净额算出来，与降价同口径）。 */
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
    amount: 600,
    from: "REQUESTER:requester-1",
    to: "FEE",
    memo: "Service Fee",
  }),
];

describe("priceReductionRefundGroups（#3702）", () => {
  it("一次降价的两条分录分成一组：金额与分录 id 各自对应", () => {
    const ledger = [
      ...funding,
      entry({ id: "drop-price", amount: 2000, memo: "Refund Secured Amount" }),
      entry({
        id: "drop-fee",
        amount: 100,
        from: "FEE",
        memo: "Refund Service Fee",
      }),
    ];
    expect(priceReductionRefundGroups("job-1", ledger, new Set())).toEqual([
      {
        at: AT,
        jobPrice: { cents: 2000, ledgerEntryId: "drop-price" },
        serviceFee: { cents: 100, ledgerEntryId: "drop-fee" },
      },
    ]);
  });

  it("两次降价按分录 at 分成两组，组按 at 升序排列（数组顺序无关）", () => {
    const FIRST_AT = new Date("2027-01-10T08:00:00.000Z");
    const SECOND_AT = new Date("2027-01-10T09:00:00.000Z");
    const ledger = [
      ...funding,
      entry({
        id: "drop-price-2",
        amount: 1000,
        memo: "Refund Secured Amount",
        at: SECOND_AT,
      }),
      entry({
        id: "drop-fee-2",
        amount: 50,
        from: "FEE",
        memo: "Refund Service Fee",
        at: SECOND_AT,
      }),
      entry({
        id: "drop-price-1",
        amount: 2000,
        memo: "Refund Secured Amount",
        at: FIRST_AT,
      }),
      entry({
        id: "drop-fee-1",
        amount: 100,
        from: "FEE",
        memo: "Refund Service Fee",
        at: FIRST_AT,
      }),
    ];
    expect(priceReductionRefundGroups("job-1", ledger, new Set())).toEqual([
      {
        at: FIRST_AT,
        jobPrice: { cents: 2000, ledgerEntryId: "drop-price-1" },
        serviceFee: { cents: 100, ledgerEntryId: "drop-fee-1" },
      },
      {
        at: SECOND_AT,
        jobPrice: { cents: 1000, ledgerEntryId: "drop-price-2" },
        serviceFee: { cents: 50, ledgerEntryId: "drop-fee-2" },
      },
    ]);
  });

  it("费率为 0：只有 Secured 一条分录，serviceFee 为 null", () => {
    const ledger = [
      entry({
        id: "fund-1",
        amount: 12000,
        from: "REQUESTER:requester-1",
        to: "SECURED:job-1",
        memo: "Secured Amount",
      }),
      entry({ id: "drop-price", amount: 2000, memo: "Refund Secured Amount" }),
    ];
    expect(priceReductionRefundGroups("job-1", ledger, new Set())).toEqual([
      {
        at: AT,
        jobPrice: { cents: 2000, ledgerEntryId: "drop-price" },
        serviceFee: null,
      },
    ]);
  });

  it("降价后取消：用 refundCardAmounts 的分录 id 排除，取消分录不进降价组、降价组一个不少", () => {
    const ledger = [
      ...funding,
      entry({
        id: "drop-price",
        amount: 2000,
        memo: "Refund Secured Amount",
        at: new Date("2027-01-09T08:00:00.000Z"),
      }),
      entry({
        id: "drop-fee",
        amount: 100,
        from: "FEE",
        memo: "Refund Service Fee",
        at: new Date("2027-01-09T08:00:00.000Z"),
      }),
      entry({
        id: "cancel-price",
        amount: 10000,
        memo: "Refund Secured Amount",
        at: new Date("2027-01-10T08:00:00.000Z"),
      }),
      entry({
        id: "cancel-fee",
        amount: 500,
        from: "FEE",
        memo: "Refund Service Fee",
        at: new Date("2027-01-10T08:00:00.000Z"),
      }),
    ];
    // 与 loader 同一口径：取消卡两行指到的分录 id 就是排除名单。
    const refundCard = refundCardAmounts(
      job({ id: "job-1", status: "cancelled", price: 10000 }),
      [],
      ledger,
    );
    expect(refundCard).not.toBeNull();
    const excludedIds = new Set(
      refundCard === null
        ? []
        : [refundCard.jobPrice, refundCard.serviceFee, refundCard.paymentFee]
            .map((line) => line.ledgerEntryId)
            .filter((id) => id !== undefined),
    );
    expect(excludedIds).toEqual(new Set(["cancel-price", "cancel-fee"]));
    expect(
      priceReductionRefundGroups("job-1", ledger, excludedIds),
    ).toEqual([
      {
        at: new Date("2027-01-09T08:00:00.000Z"),
        jobPrice: { cents: 2000, ledgerEntryId: "drop-price" },
        serviceFee: { cents: 100, ledgerEntryId: "drop-fee" },
      },
    ]);
  });

  it("降价和取消同 at（FakeClock 不走）：先按 id 排除，同一组里只剩降价分录", () => {
    const ledger = [
      ...funding,
      entry({ id: "drop-price", amount: 2000, memo: "Refund Secured Amount" }),
      entry({
        id: "drop-fee",
        amount: 100,
        from: "FEE",
        memo: "Refund Service Fee",
      }),
      entry({
        id: "cancel-price",
        amount: 10000,
        memo: "Refund Secured Amount",
      }),
      entry({
        id: "cancel-fee",
        amount: 500,
        from: "FEE",
        memo: "Refund Service Fee",
      }),
    ];
    expect(
      priceReductionRefundGroups("job-1", ledger, new Set(["cancel-price", "cancel-fee"])),
    ).toEqual([
      {
        at: AT,
        jobPrice: { cents: 2000, ledgerEntryId: "drop-price" },
        serviceFee: { cents: 100, ledgerEntryId: "drop-fee" },
      },
    ]);
  });

  it("开工后放弃而过期（refundCard 为 null、过期整单退款没有 id 可排除）：丢弃最晚的 at 组，降价组保留", () => {
    // 降价一次再开工后放弃过期：过期写的两条与降价同 memo，refundCard
    // 对这种单是 null（口径见 cancel-settlement 的 refundCardAmounts）。
    const ledger = [
      ...funding,
      entry({
        id: "drop-price",
        amount: 2000,
        memo: "Refund Secured Amount",
        at: new Date("2027-01-09T08:00:00.000Z"),
      }),
      entry({
        id: "drop-fee",
        amount: 100,
        from: "FEE",
        memo: "Refund Service Fee",
        at: new Date("2027-01-09T08:00:00.000Z"),
      }),
      entry({
        id: "expire-price",
        amount: 10000,
        memo: "Refund Secured Amount",
        at: new Date("2027-01-11T08:00:00.000Z"),
      }),
      entry({
        id: "expire-fee",
        amount: 500,
        from: "FEE",
        memo: "Refund Service Fee",
        at: new Date("2027-01-11T08:00:00.000Z"),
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
    expect(
      priceReductionRefundGroups("job-1", ledger, new Set(), true),
    ).toEqual([
      {
        at: new Date("2027-01-09T08:00:00.000Z"),
        jobPrice: { cents: 2000, ledgerEntryId: "drop-price" },
        serviceFee: { cents: 100, ledgerEntryId: "drop-fee" },
      },
    ]);
    // 不丢组时过期那组会冒充降价行（本用例锁住的改坏）。
    expect(
      priceReductionRefundGroups("job-1", ledger, new Set(), false),
    ).toHaveLength(2);
  });

  it("近似 memo 与别的 Job 的分录不计入：Abandonment、Payment Fee、他单退款", () => {
    const ledger = [
      entry({
        id: "abandon-1",
        amount: 12000,
        memo: "Refund Secured Amount (Abandonment)",
      }),
      entry({
        id: "pay-fee-1",
        amount: 370,
        from: "PAYMENT_FEE",
        memo: "Refund Payment Fee",
      }),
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
    expect(priceReductionRefundGroups("job-1", ledger, new Set())).toEqual([]);
  });

  it("分录 id 在排除名单里就跳过（没有降价也没有取消）：空数组", () => {
    const ledger = [
      entry({ id: "cancel-price", amount: 10000, memo: "Refund Secured Amount" }),
    ];
    expect(
      priceReductionRefundGroups("job-1", ledger, new Set(["cancel-price"])),
    ).toEqual([]);
    expect(priceReductionRefundGroups("job-1", [], new Set())).toEqual([]);
  });
});
