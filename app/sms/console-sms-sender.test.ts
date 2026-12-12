// ConsoleSmsSender 的日志契约（#74、#7 的决定；用例自 app/auth/otp.server.test.ts
// 与 app/sms/sms-sender.server.test.ts 合并过来，#796 起只有 app/sms 这一份）：
// 开发环境把短信打印到服务器日志，手机号只露后 3 位（登录页的开发提示
// auth.code.devHint 依赖这行日志）；生产环境没有短信服务商，必须抛错且
// 不输出任何验证码。stubEnv 写法同 app/routes/dev.ui.test.tsx。
import { afterEach, describe, expect, it, vi } from "vitest";

import { maskPhone } from "~/auth/otp";
import { ConsoleSmsSender } from "./console-sms-sender";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ConsoleSmsSender", () => {
  it("开发环境打印到日志：前缀 [sms]、手机号只露后 3 位、消息含验证码", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const phone = "+64211234567";
    const message = "Your Labors verification code is 123456";

    await new ConsoleSmsSender().sendSms(phone, message);

    expect(log).toHaveBeenCalledOnce();
    const line = log.mock.calls[0]!.join(" ");
    expect(line).toContain("[sms]");
    expect(line).toContain(maskPhone(phone));
    expect(line).toContain("123456");
    // 完整手机号（含本地格式）不能出现在日志里。
    expect(line).not.toContain(phone);
    expect(line).not.toContain("0211234567");
  });

  it("生产环境抛错，且不输出验证码", async () => {
    vi.stubEnv("PROD", true);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = "654321";

    await expect(
      new ConsoleSmsSender().sendSms(
        "+64211234567",
        `Your Labors verification code is ${code}`,
      ),
    ).rejects.toThrow("短信服务商尚未接入");
    expect(log).not.toHaveBeenCalled();
  });

  it("NODE_ENV=production（不看构建模式）时同样抛错，不输出验证码", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = "654321";

    await expect(
      new ConsoleSmsSender().sendSms(
        "+64211234567",
        `Your Labors verification code is ${code}`,
      ),
    ).rejects.toThrow("短信服务商尚未接入");
    expect(log).not.toHaveBeenCalled();
  });
});
