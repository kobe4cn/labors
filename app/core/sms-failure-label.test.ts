import { describe, expect, it } from "vitest";

import {
  SMS_FAILURE_REASON_PATTERN,
  smsFailureLabel,
} from "./sms-failure-label";

/**
 * 伪造的 SmsSendError（#2468）：core 不能 import 适配器层，helper 按
 * name 判断错误类型，所以测试用同形状的普通 Error 伪造。message 故意
 * 带手机号和验证码，断言它不会以任何形式进标签。
 */
function smsSendErrorLike(reason?: unknown): Error {
  const err = new Error("gateway rejected +64211234567 code 123456");
  err.name = "SmsSendError";
  if (reason !== undefined) {
    Object.assign(err, { reason });
  }
  return err;
}

describe("smsFailureLabel", () => {
  it.each([
    ["字符串", "boom", "string"],
    ["数字", 42, "number"],
    ["对象", { name: "SmsSendError", reason: "OK_REASON" }, "object"],
    ["undefined", undefined, "undefined"],
    ["null", null, "object"],
  ])("非 Error（%s）返回 typeof，不读它的属性", (_label, error, expected) => {
    expect(smsFailureLabel(error)).toBe(expected);
  });

  it("普通 Error 只返回 name：message 带手机号也不进标签", () => {
    expect(smsFailureLabel(new Error("gateway rejected +64211234567"))).toBe(
      "Error",
    );
  });

  it("name 为 SmsSendError 且带合法 reason：返回 SmsSendError (REASON)", () => {
    expect(
      smsFailureLabel(smsSendErrorLike("MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT")),
    ).toBe("SmsSendError (MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT)");
  });

  it.each([
    ["含小写字母", "destination_phone_number_not_verified"],
    ["纯数字串（模拟号码）", "64211234567"],
    ["含空格", "HAS SPACE"],
    ["超长串", "A".repeat(65)],
    ["非字符串（数字）", 409],
  ])(
    "name 为 SmsSendError 但 reason 是脏值（%s）：只返回 name",
    (_label, reason) => {
      expect(smsFailureLabel(smsSendErrorLike(reason))).toBe("SmsSendError");
    },
  );

  it("name 为 SmsSendError 但没有 reason：只返回 name", () => {
    expect(smsFailureLabel(smsSendErrorLike())).toBe("SmsSendError");
  });

  it("name 为 SmsSendError 且 reason 是合法的下划线 / 数字组合：照常带上", () => {
    expect(smsFailureLabel(smsSendErrorLike("DESTINATION_COUNTRY_BLOCKED"))).toBe(
      "SmsSendError (DESTINATION_COUNTRY_BLOCKED)",
    );
  });

  describe("SMS_FAILURE_REASON_PATTERN", () => {
    // 边界锁形状：大写字母开头、后续大写字母 / 数字 / 下划线、最长 64。
    it.each([
      ["单个大写字母", "A"],
      ["64 个字符", "A".repeat(64)],
      ["含下划线和数字", "R2_D2"],
    ])("合法（%s）通过", (_label, value) => {
      expect(SMS_FAILURE_REASON_PATTERN.test(value)).toBe(true);
    });

    it.each([
      ["空串", ""],
      ["数字开头", "1A"],
      ["含小写", "Reason"],
      ["含控制字符", "REASON\nNEXT"],
      ["65 个字符", "A".repeat(65)],
    ])("不合法（%s）拒绝", (_label, value) => {
      expect(SMS_FAILURE_REASON_PATTERN.test(value)).toBe(false);
    });
  });
});
