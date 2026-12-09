// 服务端的验证码出口（#74）：把 createOtpService 接到真实的 Repository、
// 系统时钟和控制台「短信」渠道上。短信服务商尚未接入（#7 的决定）：
// 开发环境把短信打印到服务器日志方便验收（手机号只露后 3 位），
// 生产环境抛错，绝不把验证码写进日志。
import type { SmsSender } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { isProduction } from "../env.server";
import { createOtpService, type OtpService } from "./otp-service";
import { maskPhone } from "./otp";

export class ConsoleSmsSender implements SmsSender {
  async sendSms(phone: string, message: string): Promise<void> {
    if (isProduction()) {
      throw new Error("短信服务商尚未接入");
    }
    console.log(`[sms] ${maskPhone(phone)} ${message}`);
  }
}

export function getOtpService(): OtpService {
  return createOtpService({
    repo: getServerRepository(),
    // 仓库里没有现成的真实 Clock，这里给一个读系统时钟的。
    clock: { now: () => new Date() },
    sms: new ConsoleSmsSender(),
  });
}
