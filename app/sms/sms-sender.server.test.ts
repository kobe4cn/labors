// getServerSmsSender 的配置解析契约（#668）：4 个 AWS_SMS_* 要么全配
// （AWS 适配器）、要么全不配（开发退回 ConsoleSmsSender、生产抛错），
// 只配一部分直接报错且只报缺的变量名。stubEnv 写法同
// app/photos/photo-store.server.test.ts，生产模拟同
// app/auth/otp.server.test.ts。
import {
  PinpointSMSVoiceV2Client,
  type SendTextMessageCommand,
} from "@aws-sdk/client-pinpoint-sms-voice-v2";
import { afterEach, describe, expect, it, vi } from "vitest";

import { maskPhone } from "~/auth/otp";
import { emptyAndLong } from "~/test/malicious-inputs";
import { AwsSmsSender } from "./aws-sms-sender";
import { ConsoleSmsSender } from "./console-sms-sender";
import {
  SMS_ENV_VARS,
  closeServerSmsSender,
  getServerSmsSender,
} from "./sms-sender.server";

// 4 个变量都要 stub 成非 undefined：留 undefined 的话 getServerSmsSender
// 会从宿主机 .env 读进值（设成 ""，空字符串按「没配」处理）。
function stubEmptySmsEnv(): void {
  vi.stubEnv("AWS_SMS_REGION", "");
  vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", "");
  vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "");
  vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", "");
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeServerSmsSender();
});

describe("getServerSmsSender", () => {
  it("4 个 AWS_SMS_* 都配了时返回 AwsSmsSender（只构造，不发请求）", async () => {
    stubEmptySmsEnv();
    vi.stubEnv("AWS_SMS_REGION", "ap-southeast-2");
    vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", "test-key");
    vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "test-secret");
    vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", "pool-076d");

    const sender = getServerSmsSender();

    expect(sender).toBeInstanceOf(AwsSmsSender);
  });

  it("只配了一部分时抛错：信息列出缺的变量名，不含已配变量的值", async () => {
    stubEmptySmsEnv();
    vi.stubEnv("AWS_SMS_REGION", "ap-southeast-2");
    vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", "AKID-value-xyzzy");
    vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "SECRET-value-xyzzy");
    // AWS_SMS_ORIGINATION_IDENTITY 留空：缺的就是它。

    let caught: unknown;
    try {
      getServerSmsSender();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("AWS_SMS_ORIGINATION_IDENTITY");
    // 「缺：」后面的列表只能是这一个变量（文案末尾会列出全部 4 个变量名，
    // 单查变量名查不出 missing 判断错）。
    expect(message).toContain("缺：AWS_SMS_ORIGINATION_IDENTITY。");
    // 已配变量的值一个都不能出现（凭据不进日志、不进错误信息）。
    expect(message).not.toContain("AKID-value-xyzzy");
    expect(message).not.toContain("SECRET-value-xyzzy");
    expect(message).not.toContain("ap-southeast-2");
  });

  it("全不配、开发环境：退回 ConsoleSmsSender", async () => {
    stubEmptySmsEnv();

    const sender = getServerSmsSender();

    expect(sender).toBeInstanceOf(ConsoleSmsSender);
  });

  it("全不配、生产环境：抛错，信息列出 4 个变量名和「生产必须全配」", async () => {
    stubEmptySmsEnv();
    vi.stubEnv("NODE_ENV", "production");

    let caught: unknown;
    try {
      getServerSmsSender();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    for (const name of [
      "AWS_SMS_REGION",
      "AWS_SMS_ACCESS_KEY_ID",
      "AWS_SMS_SECRET_ACCESS_KEY",
      "AWS_SMS_ORIGINATION_IDENTITY",
    ]) {
      expect(message).toContain(name);
    }
    expect(message).toContain("生产");
  });

  it("同一进程内是单例，close 后再取是新实例", async () => {
    stubEmptySmsEnv();

    const first = getServerSmsSender();
    expect(getServerSmsSender()).toBe(first);

    await closeServerSmsSender();
    expect(getServerSmsSender()).not.toBe(first);
  });

  // 只有空白（空格、TAB 等）按没配处理：emptyAndLong 里 trim 后为空
  // 的用例（超长串对 env 是合法值，不在「按没配」之列）。
  const blankValues = emptyAndLong.filter((c) => c.value.trim() === "");

  it.each(blankValues)(
    "生产环境 AWS_SMS_ORIGINATION_IDENTITY 为「$label」时按没配处理：报缺它，不含已配变量的值",
    async ({ value }) => {
      stubEmptySmsEnv();
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("AWS_SMS_REGION", "ap-southeast-2");
      vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", "AKID-value-xyzzy");
      vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "SECRET-value-xyzzy");
      vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", value);

      let caught: unknown;
      try {
        getServerSmsSender();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("AWS_SMS_ORIGINATION_IDENTITY");
      // 「缺：」后面的列表只能是这一个变量（文案末尾会列出全部 4 个变量名，
      // 单查变量名查不出 missing 判断错）。
      expect(message).toContain("缺：AWS_SMS_ORIGINATION_IDENTITY。");
      // 已配变量的值一个都不能出现（凭据不进日志、不进错误信息）。
      expect(message).not.toContain("AKID-value-xyzzy");
      expect(message).not.toContain("SECRET-value-xyzzy");
      expect(message).not.toContain("ap-southeast-2");
    },
  );

  it("生产环境 4 个 AWS_SMS_* 都只有空白时按全不配处理：抛错，信息列出 4 个变量名和「生产」", () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const name of SMS_ENV_VARS) {
      vi.stubEnv(name, " \t ");
    }

    let caught: unknown;
    try {
      getServerSmsSender();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    for (const name of SMS_ENV_VARS) {
      expect(message).toContain(name);
    }
    expect(message).toContain("生产");
  });

  it("4 个值都带前后空白时用 trim 后的值构造，仍返回 AwsSmsSender", async () => {
    stubEmptySmsEnv();
    vi.stubEnv("AWS_SMS_REGION", "  ap-southeast-2\t");
    vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", " test-key ");
    vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "\ttest-secret ");
    vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", " pool-076d ");
    // 截获 send、不发真实请求：从命令和客户端配置读回构造时用的值。
    const seen: {
      originationIdentity?: string;
      region?: string;
      accessKeyId?: string;
      secretAccessKey?: string;
    } = {};
    const send = vi
      .spyOn(PinpointSMSVoiceV2Client.prototype, "send")
      .mockImplementation(async function (
        this: PinpointSMSVoiceV2Client,
        command: unknown,
      ) {
        const input = (command as SendTextMessageCommand).input;
        seen.originationIdentity = input.OriginationIdentity;
        seen.region = await this.config.region();
        const credentials = await this.config.credentials();
        seen.accessKeyId = credentials.accessKeyId;
        seen.secretAccessKey = credentials.secretAccessKey;
        return {};
      } as never);

    try {
      const sender = getServerSmsSender();
      expect(sender).toBeInstanceOf(AwsSmsSender);
      await sender.sendSms("+64210000002", "x");
      expect(send).toHaveBeenCalledOnce();
    } finally {
      send.mockRestore();
    }

    expect(seen).toEqual({
      originationIdentity: "pool-076d",
      region: "ap-southeast-2",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    });
  });
});

describe("ConsoleSmsSender（app/sms 下的新副本）", () => {
  it("开发环境打印到日志：前缀 [sms]、手机号只露后 3 位", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const phone = "+64211234567";

    await new ConsoleSmsSender().sendSms(
      phone,
      "Your Labors verification code is 123456",
    );

    expect(log).toHaveBeenCalledOnce();
    const line = log.mock.calls[0]!.join(" ");
    expect(line).toContain("[sms]");
    expect(line).toContain(maskPhone(phone));
    expect(line).toContain("123456");
    // 完整手机号不能出现在日志里。
    expect(line).not.toContain(phone);
  });

  it("生产环境抛错，且不输出任何内容", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(
      new ConsoleSmsSender().sendSms(
        "+64211234567",
        "Your Labors verification code is 654321",
      ),
    ).rejects.toThrow("短信服务商尚未接入");
    expect(log).not.toHaveBeenCalled();
  });
});
