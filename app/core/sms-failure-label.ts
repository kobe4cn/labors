// 短信发送失败日志的共用标签（#2468）：sms-notifier、marketplace 的
// 短信发送、登录页验证码发送失败都经它把错误转成一行短标签。AWS 短信
// 适配器（app/sms/aws-sms-sender.ts）抛的 SmsSendError 只带 SDK 错误
// 名、HTTP 状态码和 AWS 的 Reason 枚举，Reason 是 AWS 定义的固定枚举
// （沙盒未验证号码、月度花费上限等），不含号码和短信内容，可以进日志；
// error.message 常回显号码或验证码，任何调用方都不许打。

/**
 * AWS 错误 Reason 枚举的形状：大写字母开头，后面只允许大写字母、数字、
 * 下划线，最长 64 字符。纯数字串（手机号会长这样）因首字符不是大写
 * 字母被拒。适配器读取 SDK 错误的 Reason 属性与本模块二次校验共用它。
 */
export const SMS_FAILURE_REASON_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * 错误的日志标签：非 Error 返回 typeof；core 不能 import 适配器层，
 * 项目里按 name 判断错误类型是惯例。是 SmsSendError 且 reason 通过
 * 同一条正则时带上它（如 `SmsSendError (REASON)`），reason 再校验
 * 一遍：适配器只放行合法值，这一遍守住
 * 伪造或改动的实例。任何分支都不碰 error.message。
 */
export function smsFailureLabel(error: unknown): string {
  if (!(error instanceof Error)) {
    return typeof error;
  }
  if (error.name !== "SmsSendError") {
    return error.name;
  }
  const reason: unknown = (error as { reason?: unknown }).reason;
  if (typeof reason === "string" && SMS_FAILURE_REASON_PATTERN.test(reason)) {
    return `SmsSendError (${reason})`;
  }
  return "SmsSendError";
}
