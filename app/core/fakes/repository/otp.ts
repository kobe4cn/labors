// 内存 Repository 的验证码挑战部分（#466 从 fakes.ts 拆出）。

import type { OtpChallenge, OtpRepository } from "../../ports";
import { InMemoryWorkerProfileStore } from "./worker-profile";

function copyOtpChallenge(challenge: OtpChallenge): OtpChallenge {
  return {
    ...challenge,
    expiresAt: new Date(challenge.expiresAt),
    lastSentAt: new Date(challenge.lastSentAt),
  };
}

/** 验证码挑战层（#466）。 */
export class InMemoryOtpStore extends InMemoryWorkerProfileStore implements OtpRepository {
  private readonly otpChallenges = new Map<string, OtpChallenge>();

  async saveOtpChallenge(
    challenge: OtpChallenge,
    minResendIntervalMs?: number,
  ): Promise<boolean> {
    // 判断与写入之间没有 await：单线程下就是原子的。
    const existing = this.otpChallenges.get(challenge.phone);
    if (
      minResendIntervalMs !== undefined &&
      existing !== undefined &&
      existing.lastSentAt.getTime() >
        challenge.lastSentAt.getTime() - minResendIntervalMs
    ) {
      return false;
    }
    this.otpChallenges.set(challenge.phone, copyOtpChallenge(challenge));
    return true;
  }

  async getOtpChallenge(phone: string): Promise<OtpChallenge | undefined> {
    const challenge = this.otpChallenges.get(phone);
    return challenge === undefined ? undefined : copyOtpChallenge(challenge);
  }

  async deleteOtpChallenge(phone: string, codeHash?: string): Promise<void> {
    const challenge = this.otpChallenges.get(phone);
    if (
      challenge !== undefined &&
      (codeHash === undefined || challenge.codeHash === codeHash)
    ) {
      this.otpChallenges.delete(phone);
    }
  }

  async consumeOtpChallenge(
    phone: string,
    codeHash: string,
  ): Promise<boolean> {
    // 判断与删除之间没有 await：单线程下就是原子的。
    const challenge = this.otpChallenges.get(phone);
    if (challenge === undefined || challenge.codeHash !== codeHash) {
      return false;
    }
    this.otpChallenges.delete(phone);
    return true;
  }

  async recordOtpAttempt(
    phone: string,
    codeHash: string,
    maxAttempts: number,
  ): Promise<number | undefined> {
    // 读与改之间没有 await：单线程下就是原子的。
    const challenge = this.otpChallenges.get(phone);
    if (
      challenge === undefined ||
      challenge.codeHash !== codeHash ||
      challenge.attempts >= maxAttempts
    ) {
      return undefined;
    }
    challenge.attempts += 1;
    return challenge.attempts;
  }
}
