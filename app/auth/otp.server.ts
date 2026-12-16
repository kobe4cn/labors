// 服务端的验证码出口（#74）：把 createOtpService 接到真实的 Repository、
// 系统时钟和服务端短信出口上。短信不再各建替身：#796 起统一从
// getServerSmsSender 拿（#668）——开发和生产都走 AWS 短信，缺 3 个必填
// 的 AWS_SMS_* 启动即拒绝，没有日志退路；dev 取码用
// scripts/dev-login-code-cli.ts。
import { getServerRepository } from "../db/repository.server";
import { getServerSmsSender } from "../sms/sms-sender.server";
import { createOtpService, type OtpService } from "./otp-service";

export function getOtpService(): OtpService {
  // 先取 sms 再取 Repository：生产缺 AWS 短信配置的错误必须第一个报出，
  // 不能被「未设置 DATABASE_URL」盖掉（smoke 的缺配置服务不配库）。
  const sms = getServerSmsSender();
  return createOtpService({
    repo: getServerRepository(),
    // 仓库里没有现成的真实 Clock，这里给一个读系统时钟的。
    clock: { now: () => new Date() },
    sms,
  });
}
