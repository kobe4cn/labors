// getOtpService 的组装（#796）：短信出口统一来自 getServerSmsSender（#668），
// 不另建替身；而且先取 sms 再取 Repository——缺 AWS 短信配置的错误必须
// 第一个报出，不能被「未设置 DATABASE_URL」盖掉（smoke 的缺配置服务不配库，
// 也要能测到短信配置错误）。开发和生产是同一条规则（#1454）：缺配置时
// 组装抛错、点名缺的变量，没有打印到日志的退路。
import { afterEach, describe, expect, it, vi } from "vitest";

import { AwsSmsSender } from "../sms/aws-sms-sender";
import {
  SMS_ENV_VARS,
  SMS_REQUIRED_ENV_VARS,
  closeServerSmsSender,
  getServerSmsSender,
} from "../sms/sms-sender.server";

// 全不配时的报错全文（与 app/sms/sms-sender.server.ts 逐字对应，这里写死）。
const ALL_MISSING_MESSAGE =
  "AWS 短信配置缺：AWS_SMS_REGION, AWS_SMS_ACCESS_KEY_ID, AWS_SMS_SECRET_ACCESS_KEY。" +
  "开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）";
/** 只缺一个必填项时的报错全文。 */
function missingMessage(variable: string): string {
  return `AWS 短信配置缺：${variable}。开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）`;
}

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
// 会从宿主机 .env 读进值（设成 ""，空字符串按「没配」处理；origination
// 可选，空串就是「没配」）。SMS_ALLOWLIST 同理（#2470：非生产时它为
// undefined 也会读 .env）。
function stubEmptySmsEnv(): void {
  for (const name of SMS_ENV_VARS) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("SMS_ALLOWLIST", "");
}

/** 3 个必填项给假值；origination 保持空串（可选，按没配处理）。 */
function stubConfiguredSmsEnv(): void {
  stubEmptySmsEnv();
  vi.stubEnv("AWS_SMS_REGION", "ap-southeast-2");
  vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", "test-key");
  vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", "test-secret");
}

afterEach(async () => {
  state.repoFails = false;
  state.otpSms = [];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeServerSmsSender();
});

describe("getOtpService", () => {
  it("开发环境未配短信：组装抛错，点名 3 个必填变量（没有打印到日志的退路）", async () => {
    stubEmptySmsEnv();
    const { getOtpService } = await import("./otp.server");

    let caught: unknown;
    try {
      getOtpService();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(ALL_MISSING_MESSAGE);
    // 没走到 createOtpService：没有注入任何短信出口，发码更无从谈起。
    expect(state.otpSms).toHaveLength(0);
  });

  it("生产配齐 3 个必填项（不配 origination）：组装成功（AwsSmsSender 只构造，不发请求）", async () => {
    stubConfiguredSmsEnv();
    vi.stubEnv("NODE_ENV", "production");
    const { getOtpService } = await import("./otp.server");

    expect(() => getOtpService()).not.toThrow();
    // 注入的是 getServerSmsSender() 那个 AwsSmsSender 实例，不是另建的替身。
    expect(state.otpSms).toHaveLength(1);
    expect(state.otpSms[0]).toBeInstanceOf(AwsSmsSender);
    expect(state.otpSms[0]).toBe(getServerSmsSender());
  });

  it.each(SMS_REQUIRED_ENV_VARS)(
    "生产缺 %s：第一次组装就报缺配置的错误，只点名它，不被 DATABASE_URL 盖掉",
    async (missing) => {
      stubConfiguredSmsEnv();
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv(missing, "");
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
      // 整条逐字比较：「缺：」后面只有这一个变量（文案末尾会提到可选的
      // AWS_SMS_ORIGINATION_IDENTITY，单查变量名查不出 missing 判断错）。
      expect(message).toBe(missingMessage(missing));
      expect(message).not.toContain("DATABASE_URL");
      // 错误信息只列变量名，不带任何变量的值（凭据不进日志）。
      expect(message).not.toContain("test-secret");
    },
  );
});
