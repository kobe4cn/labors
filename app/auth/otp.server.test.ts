// getOtpService 的组装（#796）：短信出口统一来自 getServerSmsSender（#668），
// 不再各建一个 ConsoleSmsSender；而且先取 sms 再取 Repository——生产缺
// AWS 短信配置的错误必须第一个报出，不能被「未设置 DATABASE_URL」盖掉
// （smoke 的缺配置服务不配库，也要能测到短信配置错误）。
// ConsoleSmsSender 自身的日志契约在 app/sms/console-sms-sender.test.ts。
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConsoleSmsSender } from "../sms/console-sms-sender";
import { AwsSmsSender } from "../sms/aws-sms-sender";
import { closeServerSmsSender, getServerSmsSender } from "../sms/sms-sender.server";

const state = vi.hoisted(() => ({
  repoFails: false,
  otpSms: [] as unknown[],
}));

// 记下 createOtpService 收到的 sms：断言注入的就是 getServerSmsSender()
// 那一个实例，而不是另建的（#796 审查：只断言「不抛错」守不住）。
vi.mock("./otp-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./otp-service")>();
  return {
    ...actual,
    createOtpService: (deps: Parameters<typeof actual.createOtpService>[0]) => {
      state.otpSms.push(deps.sms);
      return actual.createOtpService(deps);
    },
  };
});

// Repository 用内存替身：不连库就能组装；repoFails 打开时抛「未设置
// DATABASE_URL」，用来断言依赖的取出顺序（先 sms 后 repo）。
vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => {
      if (state.repoFails) {
        throw new Error("未设置 DATABASE_URL");
      }
      return new InMemoryRepository();
    },
  };
});

// 4 个变量都要 stub 成非 undefined：留 undefined 的话 getServerSmsSender
// 会从宿主机 .env 读进值（设成 ""，空字符串按「没配」处理）。
function stubEmptySmsEnv(): void {
  vi.stubEnv("AWS_SMS_REGION", "");
  vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", "");
  vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "");
  vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", "");
}

afterEach(async () => {
  state.repoFails = false;
  state.otpSms = [];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeServerSmsSender();
});

describe("getOtpService", () => {
  it("开发环境未配短信：sms 是 getServerSmsSender 的开发回退（ConsoleSmsSender），发码打印到日志", async () => {
    stubEmptySmsEnv();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const sendSms = vi.spyOn(ConsoleSmsSender.prototype, "sendSms");
    const { getOtpService } = await import("./otp.server");

    const otp = getOtpService();
    const requested = await otp.requestCode("+64211234567");

    expect(requested.ok).toBe(true);
    // 注入的短信出口就是开发回退的 ConsoleSmsSender（真实现会把验证码
    // 打进日志，被 spy 记到），不是各建一个的新实例。
    expect(sendSms).toHaveBeenCalledOnce();
    expect(state.otpSms).toHaveLength(1);
    expect(state.otpSms[0]).toBe(getServerSmsSender());
  });

  it("生产配齐 4 个 AWS_SMS_*：组装成功（AwsSmsSender 只构造，不发请求）", async () => {
    stubEmptySmsEnv();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AWS_SMS_REGION", "ap-southeast-2");
    vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", "test-key");
    vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "test-secret");
    vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", "test-pool");
    const { getOtpService } = await import("./otp.server");

    expect(() => getOtpService()).not.toThrow();
    // 注入的是 getServerSmsSender() 那个 AwsSmsSender 实例，不是另建的替身。
    expect(state.otpSms).toHaveLength(1);
    expect(state.otpSms[0]).toBeInstanceOf(AwsSmsSender);
    expect(state.otpSms[0]).toBe(getServerSmsSender());
  });

  it("生产缺 AWS 短信配置：第一次组装就报缺配置的错误，不被 DATABASE_URL 盖掉", async () => {
    stubEmptySmsEnv();
    vi.stubEnv("NODE_ENV", "production");
    state.repoFails = true;
    const { getOtpService } = await import("./otp.server");

    let caught: unknown;
    try {
      getOtpService();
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
    expect(message).not.toContain("DATABASE_URL");
  });
});
