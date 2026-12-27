import { describe, expect, it } from "vitest";
import {
  GUARANTEE_PAYOUT_MEMO_PREFIX,
  isDispatchableGuaranteePayout,
} from "./guarantee-refund";

describe("isDispatchableGuaranteePayout（#3037 退款派发纳入 Guarantee 赔付分录）", () => {
  it("新格式 memo（前缀 + claimId、不带 by operator）的 GUARANTEE → REQUESTER 分录可派发", () => {
    expect(
      isDispatchableGuaranteePayout({
        from: "GUARANTEE",
        to: "REQUESTER:r-1",
        memo: `${GUARANTEE_PAYOUT_MEMO_PREFIX}0c9b6c2e-1c1d-4f4a-9f6e-2b7c8d9e0f1a`,
      }),
    ).toBe(true);
  });

  it("from 不是 GUARANTEE 的分录不可派发", () => {
    expect(
      isDispatchableGuaranteePayout({
        from: "SECURED:job-1",
        to: "REQUESTER:r-1",
        memo: `${GUARANTEE_PAYOUT_MEMO_PREFIX}claim-1`,
      }),
    ).toBe(false);
  });

  it("to 不是 REQUESTER: 开头（返修费 GUARANTEE → PAYABLE）不可派发", () => {
    expect(
      isDispatchableGuaranteePayout({
        from: "GUARANTEE",
        to: "PAYABLE:w-1",
        memo: `${GUARANTEE_PAYOUT_MEMO_PREFIX}claim-1`,
      }),
    ).toBe(false);
  });

  it("memo 带 by operator 的旧格式存量分录不可派发", () => {
    expect(
      isDispatchableGuaranteePayout({
        from: "GUARANTEE",
        to: "REQUESTER:r-1",
        memo: `${GUARANTEE_PAYOUT_MEMO_PREFIX}claim-1 by operator op-1`,
      }),
    ).toBe(false);
  });

  it.each([
    ["Guarantee payout", "前缀不符的旧写法"],
    ["Guarantee refund", "前缀不符的其它 memo"],
    ["Refund Secured Amount", "普通退款分录的 memo"],
    ["", "空 memo"],
    [
      "xGuarantee payout for warranty claim claim-1",
      "前缀只出现在 memo 中间",
    ],
  ])("memo %j（%s）不可派发", (memo) => {
    expect(
      isDispatchableGuaranteePayout({
        from: "GUARANTEE",
        to: "REQUESTER:r-1",
        memo,
      }),
    ).toBe(false);
  });

  it("by operator 出现在别处但 memo 不带前缀，仍不可派发", () => {
    expect(
      isDispatchableGuaranteePayout({
        from: "GUARANTEE",
        to: "REQUESTER:r-1",
        memo: " by operator ",
      }),
    ).toBe(false);
  });
});
