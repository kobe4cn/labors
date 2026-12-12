// 开发环境的短信出口：把短信打印到服务器日志（手机号只露后 3 位），
// 生产环境抛错、绝不把验证码写进日志。getServerSmsSender 在开发环境
// 全不配 AWS_SMS_* 时回退到这里；生产组装只会配齐 AWS（#668/#796），
// 生产还落到这里就是配置错了，抛错是兜底。
import type { SmsSender } from "../core/ports";
import { maskPhone } from "~/auth/otp";
import { isProduction } from "../env.server";

export class ConsoleSmsSender implements SmsSender {
  async sendSms(phone: string, message: string): Promise<void> {
    if (isProduction()) {
      throw new Error("短信服务商尚未接入");
    }
    console.log(`[sms] ${maskPhone(phone)} ${message}`);
  }
}
