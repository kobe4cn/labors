import { normalizePhone } from "../auth/otp";
import { SMS_ALLOWLIST_ENV_VAR } from "../config/external-services";
import type { SmsSender } from "../core/ports";
import { isProduction } from "../env.server";
import { SmsSendError } from "./aws-sms-sender";

// 常量真身和启动判定规则在 app/config/external-services.ts；这里 re-export
// 给调用方和测试（从被测模块拿常量，不重复定义）。
export { SMS_ALLOWLIST_ENV_VAR };

/**
 * 短信白名单（#2470，父票 #2458）：可选环境变量 SMS_ALLOWLIST（逗号分隔
 * 的号码），只给开发和验收环境用——配了它，名单外的号码不调 AWS、按
 * 「未发送」处理（SmsNotAllowlistedError 是 SmsSendError 的子类，登录、
 * SmsNotifier、到期提醒的既有失败路径都照「未发送」走，不用改端口）。
 * 生产环境配了它由启动判定拒绝（app/config/external-services.ts 的规则），
 * smsAllowlistFromEnv 在生产直接返回 undefined 兜底。隐私：拦截日志和
 * 报错都只带尾号 4 位（maskPhoneTail4），完整号码和验证码不进日志；
 * 名单项的非法值在报错里只写第几项、不回显。
 *
 * 不在模块顶层读环境变量、不缓存名单：getServerSmsSender 每次组装时调
 * smsAllowlistFromEnv，测试才能 stubEnv 后重新组装（读 .env 的时机见
 * sms-sender.server.ts，名单要在 loadEnvFile 之后取）。
 */

/**
 * 解析 SMS_ALLOWLIST 的值：未设或去首尾空白后为空返回 undefined（按没配
 * 名单算）；逗号分隔，每项 trim 后过 normalizePhone（去普通空格、`0` 开头
 * 补 `+64`，与现有号码校验同一条规则）。有过不了 normalizePhone 的项
 * （控制字符、非 ASCII 近形字符、空项、超长串）直接抛错，文案只写第
 * 几项、不带原值——名单是运营手配的，配错要在组装时就暴露，不能留到
 * 第一次发码才失败。
 */
export function parseSmsAllowlist(
  raw: string | undefined,
): ReadonlySet<string> | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const allowlist = new Set<string>();
  for (const [index, item] of raw.split(",").entries()) {
    const normalized = normalizePhone(item);
    if (normalized === undefined) {
      throw new Error(`SMS_ALLOWLIST 第 ${index + 1} 项不是合法号码`);
    }
    allowlist.add(normalized);
  }
  return allowlist;
}

/** 日志用的遮罩：只露尾号 4 位，其余固定 ***（不发完整号码进日志）。 */
export function maskPhoneTail4(phone: string): string {
  return `***${phone.slice(-4)}`;
}

/**
 * 名单外拦截的「未发送」错误：sdkErrorName 固定 NotAllowlisted，message
 * 里没有号码。继承 SmsSendError 让端口的三条失败路径（登录抛给页面、
 * SmsNotifier 吞错、到期提醒算未送达）都按「未发送」处理。
 */
export class SmsNotAllowlistedError extends SmsSendError {
  constructor() {
    super("NotAllowlisted");
    this.name = "SmsNotAllowlistedError";
  }
}

/**
 * 白名单装饰器：名单内（比较前先规范化）转给内层 sender（名单内仍走
 * 真实 AWS，与 ADR 0016「dev 走真实适配器」一致）；名单外 console.warn
 * 一条只带尾号 4 位的固定文案后抛 SmsNotAllowlistedError，不调 AWS。
 */
export class AllowlistSmsSender implements SmsSender {
  constructor(
    private readonly inner: SmsSender,
    private readonly allowlist: ReadonlySet<string>,
  ) {}

  async sendSms(phone: string, message: string): Promise<void> {
    const normalized = normalizePhone(phone);
    if (normalized === undefined || !this.allowlist.has(normalized)) {
      // 过不了规范化的原值不进日志（可能带控制字符，伪造日志行），只写 ***。
      console.warn(
        `短信未发送：号码不在 SMS_ALLOWLIST 名单内（${maskPhoneTail4(normalized ?? "")}）`,
      );
      throw new SmsNotAllowlistedError();
    }
    await this.inner.sendSms(normalized, message);
  }
}

/**
 * 从环境取名单：非生产读 SMS_ALLOWLIST_ENV_VAR 并解析（配错在组装时抛）；
 * 生产返回 undefined——生产配了这个变量启动判定已经拒绝，这里兜底保证
 * 即使绕过判定也不会按名单拦生产短信。第二张子票（#2458）的推送过滤
 * 复用这一个出口。
 */
export function smsAllowlistFromEnv(): ReadonlySet<string> | undefined {
  if (isProduction()) {
    return undefined;
  }
  return parseSmsAllowlist(process.env[SMS_ALLOWLIST_ENV_VAR]);
}
