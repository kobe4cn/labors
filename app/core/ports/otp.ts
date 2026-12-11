// 验证码挑战类型与 OtpRepository（#466 从 ports.ts 拆出）。

/**
 * 一次验证码挑战（按手机号存一条）：codeHash 只存哈希
 * （app/auth/otp.ts 的 hashCode），expiresAt / attempts /
 * lastSentAt 的规则见 otp-service。
 */
export interface OtpChallenge {
  phone: string;
  codeHash: string;
  expiresAt: Date;
  /** 已比对的次数（猜对、猜错、role_required 都算），到 MAX_ATTEMPTS 次作废。 */
  attempts: number;
  lastSentAt: Date;
}

/** 验证码挑战的持久化（#466 从 Repository 拆出）。 */
export interface OtpRepository {
  /**
   * 按手机号 upsert 一条验证码挑战（同手机号只有最新一条），返回是否写入。
   * 传 minResendIntervalMs 时是原子的有条件 upsert（限频）：已有挑战且
   * 其 lastSentAt 晚于 challenge.lastSentAt - minResendIntervalMs 时
   * 不写入、返回 false；并发写同一手机号至多一个写入。不传时总是覆盖。
   * PostgreSQL 用 INSERT … ON CONFLICT DO UPDATE … WHERE … RETURNING。
   */
  saveOtpChallenge(
    challenge: OtpChallenge,
    minResendIntervalMs?: number,
  ): Promise<boolean>;
  getOtpChallenge(phone: string): Promise<OtpChallenge | undefined>;
  /**
   * 删除该手机号的挑战：验证成功或作废后调用；不存在时静默。
   * 传 codeHash 时只删哈希相符的那条，免得误删并发重发的新码。
   */
  deleteOtpChallenge(phone: string, codeHash?: string): Promise<void>;
  /**
   * 原子消费该手机号的验证码挑战（#115）：单条带条件的
   * DELETE … RETURNING（ADR 0005），条件只有 phone + codeHash
   * （不带 attempts：recordOtpAttempt 已占过次数）。恰好删到一条
   * （挑战仍在且哈希相符）返回 true；挑战已不存在、已被别的请求
   * 消费或被重发覆盖（哈希不符）返回 false。两个并发请求消费
   * 同一个验证码时至多一个 true——验证成功与否以这次删到了没有为准。
   */
  consumeOtpChallenge(phone: string, codeHash: string): Promise<boolean>;
  /**
   * 原子地占用一次尝试机会（比对哈希之前调用，猜对猜错都算）：只有该
   * 手机号的挑战仍在、codeHash 相符且 attempts < maxAttempts 时
   * attempts + 1 并返回新值；否则（挑战已删、已被重发覆盖、次数已满）
   * 返回 undefined，不改存储，也不会把挑战写回（不是 upsert）。
   * PostgreSQL 用带条件的 UPDATE … RETURNING。
   */
  recordOtpAttempt(
    phone: string,
    codeHash: string,
    maxAttempts: number,
  ): Promise<number | undefined>;
}
