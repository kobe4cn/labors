// 开发环境的短信出口：把短信打印到服务器日志（手机号只露后 3 位），
// 生产环境抛错、绝不把验证码写进日志。#668 从 app/auth/otp.server.ts
// 复制过来给 getServerSmsSender 做开发回退；旧类留在原处，#669 接线时再删。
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
