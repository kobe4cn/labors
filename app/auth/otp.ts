import { createHmac, randomInt } from "node:crypto";

import { otpKey } from "./secret.server";

/**
 * 验证码（OTP）的规则（#7 的决定）：6 位数字码、5 分钟有效、
 * 最多尝试 5 次、同一手机号 60 秒内只能发一次；存储里只留哈希，
 * 明文只出现在发给 SmsSender 的消息里。日志里输出手机号时用
 * maskPhone 只露后 3 位。哈希用服务器密钥做 HMAC（#82），所以
 * 本模块不再是完全不读环境变量的纯规则。
 */

/** 验证码有效期（5 分钟）。 */
export const CODE_TTL_MS = 5 * 60_000;
/** 同一条挑战最多比对的次数（猜对、猜错、role_required 都算一次）。 */
export const MAX_ATTEMPTS = 5;
/** 同一手机号两次发码的最小间隔（60 秒）。 */
export const RESEND_INTERVAL_MS = 60_000;

// 本地格式 0 开头 + 7~12 位号码；E.164 为 + 开头、国家码不以 0 开头、
// 总共 8~15 位（上限是 E.164 的 15 位）。E.164 正则放行 +640…（国家码
// 64 后跟 0 也合式），由下面按规范化结果统一拒绝。
const LOCAL_PHONE = /^0\d{7,12}$/;
const E164_PHONE = /^\+[1-9]\d{7,14}$/;
// 手机号来自表单等不可信输入：原串超过这个长度直接拒（合法号码
// 连空格算上远短于它），超长输入（如上万位）不用跑后面的规则。
const MAX_PHONE_INPUT_LENGTH = 64;

/**
 * 归一化手机号：只去掉 U+0020 普通空格；`0` 开头的本地号码换成默认
 * 国家码 `+64`；其余必须是完整的 E.164 格式。规范化结果以 `+640` 开头
 * 的返回 undefined（#1730）：新西兰号码的国际格式里 `+64` 后不会出现
 * 0，`+640…` 是本地写法的前导 0 混进了国际格式（`00` 国际前缀换算后
 * 也会落到这里）。拒绝而不是去掉那个 0：查重按字符串精确比较，放行
 * 会和 `0…` 写法的结果（`+64…` 无 0）分道，同一号码注册出两个账号；
 * 去掉 0 则是在猜用户意图，让用户改用明确的写法。其余不合法的输入
 * 同样返回 undefined。
 * 输入按不可信处理：非字符串、超长，或夹着控制字符、反斜杠、全角
 * 数字等非 ASCII 近形字符（其他空白同此）的一律拒绝，不抛错。
 */
export function normalizePhone(input: unknown): string | undefined {
  if (typeof input !== "string" || input.length > MAX_PHONE_INPUT_LENGTH) {
    return undefined;
  }
  const trimmed = input.replace(/ /g, "");
  let normalized: string | undefined;
  if (LOCAL_PHONE.test(trimmed)) {
    normalized = `+64${trimmed.slice(1)}`;
  } else if (E164_PHONE.test(trimmed)) {
    normalized = trimmed;
  } else {
    return undefined;
  }
  // 检查规范化后的结果而不是原始输入：00… 前缀走本地分支也会得到 +640…。
  if (normalized.startsWith("+640")) {
    return undefined;
  }
  return normalized;
}

/** 日志用的遮罩手机号：只露后 3 位。 */
export function maskPhone(phone: string): string {
  if (phone.length <= 3) {
    return "*".repeat(phone.length);
  }
  return `${"*".repeat(phone.length - 3)}${phone.slice(-3)}`;
}

/** 生成 6 位数字验证码（均匀随机，不足 6 位左边补 0）。 */
export function generateCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/**
 * 验证码哈希：HMAC-SHA256，密钥 otpKey() 从 SESSION_SECRET 派生、
 * 只在服务器上（#82）。手机号就存在 otp_challenges 同一行里，
 * 光换 sha256(phone:code) 防不住离线枚举：验证码只有 10^6 种，
 * 拿到表的人可以把每种组合都算一遍哈希来反推。改成 HMAC 后，
 * 只拿到 otp_challenges 表算不出这些码对应的哈希，离线枚举无效；
 * 要枚举得连服务器的密钥一起偷走。
 */
export function hashCode(phone: string, code: string): string {
  return createHmac("sha256", otpKey())
    .update(`${phone}:${code}`)
    .digest("hex");
}
