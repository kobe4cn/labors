// 短信白名单（#2470，父票 #2458）的规则测试：名单项和待发号码比较前都先过
// normalizePhone；名单外的号码不调内层（AWS），记一条只带尾号 4 位的日志
// 并抛 SmsNotAllowlistedError（SmsSendError 的子类，按「未发送」走既有失败
// 路径）。名单里有过不了 normalizePhone 的项（控制字符、非 ASCII 近形字符、
// 空项、超长串）直接报错，报错只写第几项、不带原值。内层 sender 照
// aws-sms-sender.test.ts 的 FakeSmsClient 写法用记录调用的假实现。
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SmsSender } from "../core/ports";
import { controlChars, emptyAndLong, nonAsciiLookalikes } from "~/test/malicious-inputs";
import { SmsSendError } from "./aws-sms-sender";
import {
  SMS_ALLOWLIST_ENV_VAR,
  AllowlistSmsSender,
  SmsNotAllowlistedError,
  maskPhoneTail4,
  parseSmsAllowlist,
  smsAllowlistFromEnv,
} from "./sms-allowlist";

/** 记录调用的内层 sender：名单内才会被调到，断言「不调 AWS」靠它。 */
class RecordingSmsSender implements SmsSender {
  readonly calls: { phone: string; message: string }[] = [];

  async sendSms(phone: string, message: string): Promise<void> {
    this.calls.push({ phone, message });
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("parseSmsAllowlist", () => {
  it.each([
    ["未设", undefined],
    ["空串", ""],
    ["只有空白", "  "],
  ])("%s：返回 undefined（按没配名单算）", (_label, raw) => {
    expect(parseSmsAllowlist(raw)).toBeUndefined();
  });

  it.each([
    ["E.164", "+64210000001", "+64210000001"],
    ["0 开头的本地号码", "0210000001", "+64210000001"],
    ["带空格和首尾空白", " +64 21 000 0001 ", "+64210000001"],
  ])("单项（%s）：trim 后过 normalizePhone 进集合", (_label, raw, normalized) => {
    expect(parseSmsAllowlist(raw)).toEqual(new Set([normalized]));
  });

  it("多项逗号分隔：各项都规范化后进同一个集合", () => {
    expect(parseSmsAllowlist("+64210000001, 0210000002")).toEqual(
      new Set(["+64210000001", "+64210000002"]),
    );
  });

  it("重复项（不同写法规范化到同一个号码）合并成一项", () => {
    expect(parseSmsAllowlist("+64210000001,0210000001")).toEqual(
      new Set(["+64210000001"]),
    );
  });

  it("中间的空项：报错点名第 2 项，不带原值", () => {
    let caught: unknown;
    try {
      parseSmsAllowlist("+64210000001,,+64210000002");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("SMS_ALLOWLIST 第 2 项不是合法号码");
  });

  // 非法项喂成第 1 项（后面跟一个合法项，证明报错落在坏项上）：
  // 断言抛错文案逐字一致——文案只写第几项，原值一个字符都不带。
  const invalidCases = [
    ...controlChars,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
  ] as const;
  it.each(invalidCases)(
    "过不了 normalizePhone 的项（%s）：抛错只写第 1 项，不带原值",
    (label, value) => {
      let caught: unknown;
      try {
        parseSmsAllowlist(`${value},+64210000001`);
      } catch (error) {
        caught = error;
      }
      expect(caught, `${label} 没有被拒`).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("SMS_ALLOWLIST 第 1 项不是合法号码");
      expect((caught as Error).message).not.toContain(value);
    },
  );
});

describe("maskPhoneTail4", () => {
  it("只露尾号 4 位，其余用 *** 代替", () => {
    expect(maskPhoneTail4("+64210000001")).toBe("***0001");
  });
});

describe("SmsNotAllowlistedError", () => {
  it("是 SmsSendError 的子类（既有的「未发送」失败路径按 instanceof 认它）", () => {
    const error = new SmsNotAllowlistedError();
    expect(error).toBeInstanceOf(SmsSendError);
    expect(error).toBeInstanceOf(SmsNotAllowlistedError);
    expect(error.name).toBe("SmsNotAllowlistedError");
    expect(error.sdkErrorName).toBe("NotAllowlisted");
    // 错误信息固定，不带任何号码。
    expect(error.message).toBe("AWS 短信发送失败：NotAllowlisted");
  });
});

describe("AllowlistSmsSender", () => {
  function makeSender(allowlist: ReadonlySet<string>) {
    const inner = new RecordingSmsSender();
    return { inner, sender: new AllowlistSmsSender(inner, allowlist) };
  }

  it("名单内号码：转给内层发送，不打日志", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { inner, sender } = makeSender(parseSmsAllowlist("+64210000001")!);

    await sender.sendSms("+64210000001", "code 123456");

    expect(inner.calls).toEqual([
      { phone: "+64210000001", message: "code 123456" },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("名单外号码：不调内层（不调 AWS），抛 SmsNotAllowlistedError", async () => {
    // 日志内容由下面的专项用例逐字断言，这里只静音不让它进测试输出。
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { inner, sender } = makeSender(parseSmsAllowlist("+64210000001")!);

    const caught = await sender.sendSms("+64210000002", "code 123456").then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(inner.calls).toEqual([]);
    expect(caught).toBeInstanceOf(SmsNotAllowlistedError);
    expect(caught).toBeInstanceOf(SmsSendError);
  });

  it("规范化后再比较：名单写 +64210000001，带空格的同一号码放行、不同号码拦截", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { inner, sender } = makeSender(parseSmsAllowlist("+64210000001")!);

    await sender.sendSms("+64 21 000 0001", "code 123456");
    expect(inner.calls).toEqual([
      { phone: "+64210000001", message: "code 123456" },
    ]);

    await expect(
      sender.sendSms("0220000003", "code 123456"),
    ).rejects.toBeInstanceOf(SmsNotAllowlistedError);
    expect(inner.calls).toHaveLength(1);
  });

  it("名单外拦截时 console.warn 只调一次，文案逐字一致、不含完整号码", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sender } = makeSender(parseSmsAllowlist("+64210000001")!);
    const phone = "+64210000002";

    await sender.sendSms(phone, "code 123456").catch(() => {});

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "短信未发送：号码不在 SMS_ALLOWLIST 名单内（***0002）",
    );
    const logged = String(warn.mock.calls[0]?.[0]);
    expect(logged).not.toContain(phone);
    expect(logged).not.toContain("00000002");
  });

  it("过不了 normalizePhone 的待发号码：同样拦截并抛 SmsNotAllowlistedError", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { inner, sender } = makeSender(parseSmsAllowlist("+64210000001")!);

    await expect(
      sender.sendSms("+6421000\n0002", "x"),
    ).rejects.toBeInstanceOf(SmsNotAllowlistedError);
    expect(inner.calls).toEqual([]);
    // 原值（含换行）一个字符都不进日志，只留固定的 ***。
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "短信未发送：号码不在 SMS_ALLOWLIST 名单内（***）",
    );
  });
});

describe("smsAllowlistFromEnv", () => {
  it("非生产 + 配了名单：解析成集合", () => {
    vi.stubEnv(SMS_ALLOWLIST_ENV_VAR, "+64210000001,0210000002");
    expect(smsAllowlistFromEnv()).toEqual(
      new Set(["+64210000001", "+64210000002"]),
    );
  });

  it.each([
    ["未设", undefined],
    ["空串", ""],
    ["只有空白", "  "],
  ])("非生产 + %s：返回 undefined（名单不生效）", (_label, value) => {
    vi.stubEnv(SMS_ALLOWLIST_ENV_VAR, value as string | undefined);
    expect(smsAllowlistFromEnv()).toBeUndefined();
  });

  it("非生产 + 名单里有非法项：抛错（组装发送器时失败，不带原值）", () => {
    vi.stubEnv(SMS_ALLOWLIST_ENV_VAR, "+64210000001,0o02");
    expect(() => smsAllowlistFromEnv()).toThrow(
      "SMS_ALLOWLIST 第 2 项不是合法号码",
    );
  });

  it("生产环境：配了名单也返回 undefined（生产由启动判定拒绝，运行时不生效）", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv(SMS_ALLOWLIST_ENV_VAR, "+64210000001");
    expect(smsAllowlistFromEnv()).toBeUndefined();
  });
});
