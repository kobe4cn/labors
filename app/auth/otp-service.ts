import { PhoneAlreadyRegisteredError } from "../core/ports";
import type { Clock, Repository, SmsSender, User, UserRole } from "../core/ports";
import {
  CODE_TTL_MS,
  MAX_ATTEMPTS,
  RESEND_INTERVAL_MS,
  generateCode,
  hashCode,
  normalizePhone,
} from "./otp";

/**
 * 验证码服务（#7 的决定）：发码 → 校验 → 首次验证成功即注册。
 * 规则：6 位码、5 分钟有效、每条挑战最多比对 5 次（猜对、猜错、
 * role_required 都算一次）、同一手机号 60 秒内
 * 只能发一次、每条挑战只能验证成功一次（#115 原子消费）；
 * 存储里只留哈希，明文只出现在发给 SmsSender 的消息里。
 * Operator 不能自助注册：verifyCode 传 operator 一律拒绝。
 */

export interface OtpService {
  requestCode(
    rawPhone: string,
  ): Promise<
    { ok: true } | { ok: false; reason: "invalid_phone" | "too_soon" }
  >;
  verifyCode(
    rawPhone: string,
    code: string,
    role?: UserRole,
  ): Promise<
    | { ok: true; user: User }
    | {
        ok: false;
        reason:
          | "invalid_phone"
          | "no_challenge"
          | "expired"
          | "too_many_attempts"
          | "wrong_code"
          | "role_required"
          | "role_not_allowed";
      }
  >;
}

export function createOtpService(deps: {
  repo: Repository;
  clock: Clock;
  sms: SmsSender;
}): OtpService {
  const { repo, clock, sms } = deps;

  async function requestCode(
    rawPhone: string,
  ): ReturnType<OtpService["requestCode"]> {
    const phone = normalizePhone(rawPhone);
    if (phone === undefined) {
      return { ok: false, reason: "invalid_phone" };
    }
    const now = clock.now();
    const code = generateCode();
    // 限频检查与写入是同一个原子的有条件 upsert（不是先读后写）：
    // 并发发码至多一个写入成功，其余 too_soon、不发短信，防刷短信费。
    // 先落库再发短信：短信发出后挑战一定已经存在，验证不会落空。
    const saved = await repo.saveOtpChallenge(
      {
        phone,
        codeHash: hashCode(phone, code),
        expiresAt: new Date(now.getTime() + CODE_TTL_MS),
        attempts: 0,
        lastSentAt: now,
      },
      RESEND_INTERVAL_MS,
    );
    if (!saved) {
      return { ok: false, reason: "too_soon" };
    }
    await sms.sendSms(phone, `Your Labors verification code is ${code}`);
    return { ok: true };
  }

  async function verifyCode(
    rawPhone: string,
    code: string,
    role?: UserRole,
  ): ReturnType<OtpService["verifyCode"]> {
    const phone = normalizePhone(rawPhone);
    if (phone === undefined) {
      return { ok: false, reason: "invalid_phone" };
    }
    // Operator 不能自助注册（#7）：无论新号旧号一律拒绝，不动挑战。
    if (role === "operator") {
      return { ok: false, reason: "role_not_allowed" };
    }

    const challenge = await repo.getOtpChallenge(phone);
    if (challenge === undefined) {
      return { ok: false, reason: "no_challenge" };
    }
    if (clock.now().getTime() >= challenge.expiresAt.getTime()) {
      return { ok: false, reason: "expired" };
    }

    const { codeHash } = challenge;
    // 先原子地占用一次尝试机会，再比对哈希：猜对、猜错、role_required
    // （以及之后补传角色重交同一个码）都各算一次，一条挑战最多被比对
    // MAX_ATTEMPTS 次，并发猜码绕不过上限。挑战已被验证成功删掉或被
    // 重发覆盖时不会写回旧码。
    const attempts = await repo.recordOtpAttempt(phone, codeHash, MAX_ATTEMPTS);
    if (attempts === undefined) {
      // 0 行：要么次数已满（挑战还在、哈希没变），要么挑战没了 / 换了。
      const current = await repo.getOtpChallenge(phone);
      if (current !== undefined && current.codeHash === codeHash) {
        await repo.deleteOtpChallenge(phone, codeHash);
        return { ok: false, reason: "too_many_attempts" };
      }
      return { ok: false, reason: "no_challenge" };
    }
    if (hashCode(phone, code) !== codeHash) {
      if (attempts >= MAX_ATTEMPTS) {
        // 错满次数：作废这条挑战，得重新发码。
        await repo.deleteOtpChallenge(phone, codeHash);
        return { ok: false, reason: "too_many_attempts" };
      }
      return { ok: false, reason: "wrong_code" };
    }

    // 码对了：老用户直接登录（角色不变），新用户按所选角色注册。
    const existing = await repo.getUserByPhone(phone);
    if (existing !== undefined) {
      // 原子消费（#115）：并发下同一验证码只有一个请求删到，
      // 没抢到的按验证码失效处理，不能两个都登录。
      const consumed = await repo.consumeOtpChallenge(phone, codeHash);
      if (!consumed) {
        return { ok: false, reason: "no_challenge" };
      }
      return { ok: true, user: existing };
    }
    if (role === undefined) {
      // 新手机号必须选角色：挑战保留，选完角色拿同一个码再来
      // （这次已经占了一次尝试机会，补交时再算一次）。
      return { ok: false, reason: "role_required" };
    }
    // 先原子消费再注册（#115）：没抢到验证码的请求不再往下走，
    // 不会两个都建用户。代价是 createUser 因别的原因失败时验证码
    // 已经作废、用户要重新发码——可接受，不会留下半个用户，
    // 不为此引入跨仓储的事务。
    const consumed = await repo.consumeOtpChallenge(phone, codeHash);
    if (!consumed) {
      return { ok: false, reason: "no_challenge" };
    }
    let user: User;
    try {
      user = await repo.createUser({ phone, role });
    } catch (error) {
      // 并发下另一个请求刚用同一个码注册了这个手机号：
      // 落到登录路径，不把业务冲突冒成异常。
      const existing =
        error instanceof PhoneAlreadyRegisteredError
          ? await repo.getUserByPhone(phone)
          : undefined;
      if (existing === undefined) {
        throw error;
      }
      user = existing;
    }
    return { ok: true, user };
  }

  return { requestCode, verifyCode };
}
