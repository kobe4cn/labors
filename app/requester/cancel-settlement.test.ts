// postGrabCancelAmounts 的纯函数单测（#893）：金额全部取自账本分录，
// 按 memo 精确匹配——Abandonment（"Refund Secured Amount (Abandonment)"）
// 与 Grab 前退款（"Refund Secured Amount" / "Refund Service Fee"）的
// memo 都不含 "Refund" 精确匹配，不会混进来。内存数据即可，不走
// describePg；核对总数可用 netForJob（app/core/job-refund.ts）。
import { describe, expect, it } from "vitest";

import { postGrabCancelAmounts } from "./cancel-settlement";
import { netForJob } from "../core/job-refund";
import type { LedgerEntry } from "../core/ledger";

const AT = new Date("2027-01-10T08:00:00.000Z");

/** 账本分录的捷径：默认从本单托管账户出、退给本单 Requester。 */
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
      entry({ amount: 8000, memo: "Refund" }),
    ];
    expect(postGrabCancelAmounts("job-1", ledger)).toEqual({
      refundCents: 8000,
      callOutFeeCents: 0,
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
      entry({ amount: 2000, memo: "Refund" }),
    ];
    const amounts = postGrabCancelAmounts("job-1", ledger);
    expect(amounts).toEqual({ refundCents: 2000, callOutFeeCents: 8000 });
    // 退回 + Call-out Fee 应等于取消前一刻的托管净额（验收标准的核对
    // 方式；结算分录写完后 SECURED 清空，所以用取消前的账本算）。
    const { securedNet } = netForJob("job-1", funding);
    expect(amounts.refundCents + amounts.callOutFeeCents).toBe(securedNet);
  });

  it("别的 Job 的分录不计入（同名 memo、同前缀账户）", () => {
    const ledger = [
      entry({ amount: 8000, memo: "Refund" }),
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
    });
  });

  it("memo 相同但账户不对的分录不计入：to 不是 REQUESTER:/PAYABLE:、from 不是本单托管账户、近似 memo（#981 验收补测）", () => {
    const ledger = [
      entry({ amount: 2000, memo: "Refund" }),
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
    });
  });

  it("没有分录时结果为 0", () => {
    expect(postGrabCancelAmounts("job-1", [])).toEqual({
      refundCents: 0,
      callOutFeeCents: 0,
    });
  });
});
