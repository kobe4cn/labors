// isPaymentReturn × 共用恶意输入用例集 + 轮询阈值（#1874，#1852 拆 3/6）：
// `?paid=` 是不可信输入，只认字面 `paid=1`，其余值（控制字符、近形字符、
// 空串……）一律不算付款回跳，页面照常显示，不抛未处理异常；轮询计到
// PAYMENT_POLL_MAX_ATTEMPTS 次就停（约 30 秒），不能无限取数。
import { describe, expect, it } from "vitest";

import { allMaliciousStrings } from "../test/malicious-inputs";
import {
  isConfirmingPayment,
  isPaymentReturn,
  PAYMENT_POLL_INTERVAL_MS,
  PAYMENT_POLL_MAX_ATTEMPTS,
  shouldKeepPolling,
} from "./payment-return";

describe("isPaymentReturn", () => {
  it("paid=1：是付款回跳", () => {
    expect(isPaymentReturn(new URLSearchParams("paid=1"))).toBe(true);
  });

  it("带 Stripe 追加的参数（payment_intent 等）：仍然只看 paid", () => {
    expect(
      isPaymentReturn(
        new URLSearchParams(
          "paid=1&payment_intent=pi_1&payment_intent_client_secret=sec&redirect_status=succeeded",
        ),
      ),
    ).toBe(true);
  });

  it("没有 paid 参数：不是付款回跳", () => {
    expect(isPaymentReturn(new URLSearchParams(""))).toBe(false);
  });

  it.each([
    { label: "paid=0", value: "0" },
    { label: "paid=2", value: "2" },
    { label: "paid=01", value: "01" },
    { label: "paid= 1（前导空格）", value: " 1" },
    { label: "paid=1（尾随空格）", value: "1 " },
    { label: "paid=true", value: "true" },
    { label: "全角 1", value: "１" },
  ])("$label：不是付款回跳", ({ value }) => {
    expect(isPaymentReturn(new URLSearchParams({ paid: value }))).toBe(false);
  });

  it.each(allMaliciousStrings)("$label：不是付款回跳", ({ value }) => {
    expect(isPaymentReturn(new URLSearchParams({ paid: value }))).toBe(false);
  });
});

describe("shouldKeepPolling", () => {
  it("0 到上限-1 次：继续取数", () => {
    for (let attempt = 0; attempt < PAYMENT_POLL_MAX_ATTEMPTS; attempt += 1) {
      expect(
        shouldKeepPolling(attempt),
        `第 ${attempt + 1} 次取数前应该继续`,
      ).toBe(true);
    }
  });

  it("第 15 次（上限）之后停止：不再取数", () => {
    expect(shouldKeepPolling(PAYMENT_POLL_MAX_ATTEMPTS)).toBe(false);
    expect(shouldKeepPolling(PAYMENT_POLL_MAX_ATTEMPTS + 1)).toBe(false);
    expect(shouldKeepPolling(100)).toBe(false);
  });

  it("常量锁定：2 秒一次、最多 15 次（约 30 秒）", () => {
    expect(PAYMENT_POLL_INTERVAL_MS).toBe(2000);
    expect(PAYMENT_POLL_MAX_ATTEMPTS).toBe(15);
  });
});

// 超时后恢复现有显示（#1874 验收标准 1）：loader 的
// awaitingPaymentConfirmation 在付款记录一直 pending 时每次重取都还是
// true，「正在确认付款」提示和 Pay now 的显隐不能只看它，还要看浏览器端
// 已经取了几次——计满上限就恢复 Pay now。
describe("isConfirmingPayment", () => {
  it("等待中、还没取满上限：显示确认提示（不显示 Pay now）", () => {
    expect(isConfirmingPayment(true, 0)).toBe(true);
    expect(isConfirmingPayment(true, PAYMENT_POLL_MAX_ATTEMPTS - 1)).toBe(true);
  });

  it("等待中、已经取满 15 次（loader 仍下发 true）：超时，恢复 Pay now", () => {
    expect(isConfirmingPayment(true, PAYMENT_POLL_MAX_ATTEMPTS)).toBe(false);
    expect(isConfirmingPayment(true, PAYMENT_POLL_MAX_ATTEMPTS + 1)).toBe(false);
  });

  it("loader 不要求等待（非回跳 / 付款已推进）：不显示确认提示", () => {
    expect(isConfirmingPayment(false, 0)).toBe(false);
    expect(isConfirmingPayment(false, 3)).toBe(false);
  });
});
