// originalAmountsFor 的纯函数单测（#695 拆 4d-4，#1412）：发布时金额
// 卡两行的取数规则——付款记录优先（没有任何接口改写它的 price / fee），
// 没有记录回落账本同 memo 的第一条分录；找不到 Secured Amount 返回
// null，Service Fee 分录找不到按 0（FEE-009：零费率单不写 0 金额分录）。
// 内存数据即可，不走 describePg。
import { describe, expect, it } from "vitest";

import { PAYMENT_FEE_ACCOUNT } from "../core/payment-fee";
import type { LedgerEntry } from "../core/ledger";
import type { JobPayment } from "../core/ports";
import { originalAmountsFor } from "./original-amounts";

const AT = new Date("2027-01-10T08:00:00.000Z");

/** 账本分录的捷径：默认进本单托管账户 / FEE（confirmJobPayment 的写法）。 */
function entry(
  overrides: Partial<
    Pick<LedgerEntry, "id" | "from" | "to" | "amount" | "memo" | "jobId">
  > &
    Pick<LedgerEntry, "amount" | "memo">,
): LedgerEntry {
  return {
    id: `entry-${Math.random()}`,
    at: AT,
    from: "REQUESTER:requester-1",
    to: "SECURED:job-1",
    jobId: "job-1",
    ...overrides,
  };
}

const PAYMENT: JobPayment = {
  jobId: "job-1",
  price: 12000,
  fee: 630,
  paymentFee: 370,
  status: "succeeded",
  createdAt: AT,
};

describe("originalAmountsFor", () => {
  it("有付款记录：取它的 price、fee 与 paymentFee，账本里有别的分录也不看", () => {
    const ledger = [
      entry({ memo: "Secured Amount", amount: 11000 }),
      entry({ memo: "Service Fee", to: "FEE", amount: 580 }),
    ];
    expect(originalAmountsFor("job-1", PAYMENT, ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 370,
    });
  });

  it("没有付款记录：回落账本，Secured Amount 与 Service Fee（to FEE）各取第一条", () => {
    // 降价 / 加价会再写同 memo 的差额分录：第一条才是发布时的。
    const ledger = [
      entry({ memo: "Secured Amount", amount: 12000 }),
      entry({ memo: "Service Fee", to: "FEE", amount: 630 }),
      entry({ memo: "Secured Amount", amount: -1000 }),
      entry({ memo: "Service Fee", to: "FEE", amount: -50 }),
    ];
    expect(originalAmountsFor("job-1", undefined, ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 0,
    });
  });

  it("没有付款记录但有支付手续费分录：回落账本取 memo 恰为 Payment Fee 的第一条（#3020）", () => {
    // 改价 Top-up 也写同名 memo（job-rows 的 paymentFeeCollectedCents
    // 同口径），第一条才是发布时收的那笔。
    const ledger = [
      entry({ memo: "Secured Amount", amount: 12000 }),
      entry({ memo: "Service Fee", to: "FEE", amount: 630 }),
      entry({
        memo: "Payment Fee",
        to: PAYMENT_FEE_ACCOUNT,
        amount: 340,
      }),
      entry({
        memo: "Payment Fee",
        to: PAYMENT_FEE_ACCOUNT,
        amount: 145,
      }),
    ];
    expect(originalAmountsFor("job-1", undefined, ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 340,
    });
  });

  it("账本回落：别的 Job 的 Payment Fee 分录不取（#3020）", () => {
    const ledger = [
      entry({ memo: "Secured Amount", amount: 12000 }),
      entry({ memo: "Service Fee", to: "FEE", amount: 630 }),
      entry({
        memo: "Payment Fee",
        to: PAYMENT_FEE_ACCOUNT,
        amount: 500,
        jobId: "job-2",
      }),
    ];
    expect(originalAmountsFor("job-1", undefined, ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 0,
    });
  });

  it("分录是别的 Job 的：不取，返回 null", () => {
    const ledger = [
      entry({ memo: "Secured Amount", amount: 12000, jobId: "job-2", to: "SECURED:job-2" }),
      entry({ memo: "Service Fee", to: "FEE", amount: 630, jobId: "job-2" }),
    ];
    expect(originalAmountsFor("job-1", undefined, ledger)).toBeNull();
  });

  it("账本里别的 Job 的分录排在前面：只取本单的", () => {
    // loader 传的是全表账本，别的 Job 的同 memo 分录可能更早写入。
    const ledger = [
      entry({
        memo: "Secured Amount",
        amount: 50000,
        jobId: "job-2",
        to: "SECURED:job-2",
      }),
      entry({ memo: "Service Fee", to: "FEE", amount: 2500, jobId: "job-2" }),
      entry({ memo: "Secured Amount", amount: 12000 }),
      entry({ memo: "Service Fee", to: "FEE", amount: 630 }),
    ];
    expect(originalAmountsFor("job-1", undefined, ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 630,
      paymentFeeCents: 0,
    });
  });

  it("有 Secured Amount 但没有 Service Fee 分录（如只有 Service fee on publish 的旧 memo）：Service Fee 按 0，不拿别的分录凑数（FEE-009）", () => {
    // seedMyJob 写的 FEE 分录 memo 是 "Service fee on publish"，不是
    // "Service Fee"：回落规则找不到它，按 0 显示而不是不渲染这张卡。
    const ledger = [
      entry({ memo: "Secured Amount", amount: 12000 }),
      entry({ memo: "Service fee on publish", to: "FEE", amount: 900 }),
    ];
    expect(originalAmountsFor("job-1", undefined, ledger)).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 0,
      paymentFeeCents: 0,
    });
  });

  it("只有 Secured Amount 没有 Service Fee 分录：Service Fee 按 0，卡照渲染（FEE-009 零费率单不写 0 金额分录）", () => {
    expect(
      originalAmountsFor("job-1", undefined, [
        entry({ memo: "Secured Amount", amount: 12000 }),
      ]),
    ).toEqual({
      jobPriceCents: 12000,
      serviceFeeCents: 0,
      paymentFeeCents: 0,
    });
  });

  it("找不到 Secured Amount（分录是别的 Job 的）：返回 null，不渲染卡", () => {
    const ledger = [
      entry({
        memo: "Secured Amount",
        amount: 12000,
        jobId: "job-2",
        to: "SECURED:job-2",
      }),
      entry({ memo: "Service Fee", to: "FEE", amount: 630 }),
    ];
    expect(originalAmountsFor("job-1", undefined, ledger)).toBeNull();
  });
});
