// 过期提醒重试退避（#3756，JOB-050）：纯函数按验收标准逐个边界断言
// （29_999 / 30_000、119_999 / 120_000、attempts=3）。

import { describe, expect, it } from "vitest";

import {
  EXPIRY_REMINDER_MAX_ATTEMPTS,
  expiryReminderRetryDue,
} from "./expiry-reminder-backoff";

describe("expiryReminderRetryDue", () => {
  it("0 次尝试：立即到期，与 lastAttemptAt 无关", () => {
    const now = new Date("2026-12-08T08:00:00.000Z");
    expect(expiryReminderRetryDue(0, undefined, now)).toBe(true);
    // 防御：0 次却带了上次尝试时间（不该出现）也立即到期
    expect(
      expiryReminderRetryDue(0, new Date(now.getTime() - 1), now),
    ).toBe(true);
  });

  it("1 次后不足 30 秒不到期、满 30 秒到期（边界 29_999 / 30_000）", () => {
    const lastAttemptAt = new Date("2026-12-08T08:00:00.000Z");
    expect(
      expiryReminderRetryDue(
        1,
        lastAttemptAt,
        new Date(lastAttemptAt.getTime() + 29_999),
      ),
    ).toBe(false);
    expect(
      expiryReminderRetryDue(
        1,
        lastAttemptAt,
        new Date(lastAttemptAt.getTime() + 30_000),
      ),
    ).toBe(true);
  });

  it("2 次后不足 2 分钟不到期、满 2 分钟到期（边界 119_999 / 120_000）", () => {
    const lastAttemptAt = new Date("2026-12-08T08:00:00.000Z");
    expect(
      expiryReminderRetryDue(
        2,
        lastAttemptAt,
        new Date(lastAttemptAt.getTime() + 119_999),
      ),
    ).toBe(false);
    expect(
      expiryReminderRetryDue(
        2,
        lastAttemptAt,
        new Date(lastAttemptAt.getTime() + 120_000),
      ),
    ).toBe(true);
  });

  it("已达 3 次上限：无论隔多久都永不到期", () => {
    const lastAttemptAt = new Date("2026-12-08T08:00:00.000Z");
    const farFuture = new Date(lastAttemptAt.getTime() + 3600_000);
    expect(expiryReminderRetryDue(3, lastAttemptAt, farFuture)).toBe(false);
    // 防御：缺上次尝试时间的达到上限同样不到期
    expect(expiryReminderRetryDue(3, undefined, farFuture)).toBe(false);
    // 超过上限的脏值同样不到期（上限判断在间隔判断之前）
    expect(expiryReminderRetryDue(4, lastAttemptAt, farFuture)).toBe(false);
  });

  it("1 次后缺 lastAttemptAt（不该出现的脏数据）：视为到期，不卡死重试", () => {
    const now = new Date("2026-12-08T08:00:00.000Z");
    expect(expiryReminderRetryDue(1, undefined, now)).toBe(true);
    expect(EXPIRY_REMINDER_MAX_ATTEMPTS).toBe(3);
  });
});
