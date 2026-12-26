// refundEntrySource 的显式判断单测（#2230，#2096 拆 1/2）：FEE、
// PAYMENT_FEE（#2966）与 SECURED: 前缀的三类映射，其余来源一律抛错——
// 候选查询的 where 已把 from 账户限到这三类，走到别的值说明形状口径
// 漏了，要显式失败而不是默认归到工单价格。两侧实现（PG 适配器与内存
// fake）共用这一份映射。

import { describe, expect, it } from "vitest";

import { PAYMENT_FEE_ACCOUNT } from "../payment-fee";
import { refundEntrySource } from "./ledger";

describe("refundEntrySource（#2196 按 from 账户判定，#2230 起显式失败）", () => {
  it("FEE 是平台服务费", () => {
    expect(refundEntrySource("FEE")).toBe("serviceFee");
  });

  it("PAYMENT_FEE 是支付手续费（#2966）", () => {
    expect(refundEntrySource(PAYMENT_FEE_ACCOUNT)).toBe("paymentFee");
  });

  it.each([
    ["SECURED:job-1"],
    ["SECURED:06e09596-caa0-479d-9617-c5de3cdbdef5"],
  ])("%j 是工单价格", (fromAccount) => {
    expect(refundEntrySource(fromAccount)).toBe("jobPrice");
  });

  it("GUARANTEE 出资的退款分录抛错：不该默默归到工单价格", () => {
    expect(() => refundEntrySource("GUARANTEE")).toThrowError(
      'refund entry source is unknown for from account "GUARANTEE"',
    );
  });

  it.each([
    ["FEE "],
    ["fee"],
    ["SECURED"],
    ["secured:job-1"],
    ["PAYABLE:worker-1"],
    ["REQUESTER:requester-1"],
    ["REFUND:junk-from-somewhere"],
    [""],
  ])("未知来源 %j 抛错：形状口径漏了要显式失败", (fromAccount) => {
    expect(() => refundEntrySource(fromAccount)).toThrowError(
      `refund entry source is unknown for from account ${JSON.stringify(fromAccount)}`,
    );
  });
});
