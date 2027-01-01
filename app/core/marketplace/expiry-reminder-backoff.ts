// 过期提醒重试的退避间隔（#3756，#3686 拆 4，JOB-050）：重试不再每轮
// 推进都试一次（QA 把 ADVANCE_INTERVAL_MS 调小后 3 次在几秒内发完），
// 而是按上次尝试时间退避——第 2 次至少隔 30 秒、第 3 次至少隔 2 分钟，
// 总次数上限不变。上限常量放这里而不是从 expiry-reminder.ts 导入：
// 那边要重新导出它，互相引用会成循环。

/**
 * 提醒尝试上限：一条都没送达这么多次就放弃。放弃后不再发短信；站内
 * 通知只在首轮发一次（#3757）。间隔见 EXPIRY_REMINDER_RETRY_DELAYS_MS。
 */
export const EXPIRY_REMINDER_MAX_ATTEMPTS = 3;

/**
 * 重试的最小间隔（毫秒），按已失败次数取：1 次后隔 30 秒、2 次后隔
 * 2 分钟（间隔取值见父票 #3686 的 sandcastle:decided 评论第 2 项）。
 * 间隔按「≥」判定：恰好到点即到期。
 */
export const EXPIRY_REMINDER_RETRY_DELAYS_MS = [30_000, 120_000] as const;

/**
 * 这次推进是否该重试过期提醒。attempts 是已失败（一条都没送达）的
 * 次数：达到上限返回 false（筛选处直接跳过，放弃日志只打一次）；
 * 0 次立即到期；有上次尝试时间时按 attempts-1 取最小间隔。
 * lastAttemptAt 缺失但 attempts > 0 是不该出现的脏数据，视为到期——
 * 宁可多发也不把重试卡死。
 */
export function expiryReminderRetryDue(
  attempts: number,
  lastAttemptAt: Date | undefined,
  now: Date,
): boolean {
  if (attempts >= EXPIRY_REMINDER_MAX_ATTEMPTS) {
    return false;
  }
  if (attempts <= 0 || lastAttemptAt === undefined) {
    return true;
  }
  return (
    now.getTime() - lastAttemptAt.getTime() >=
    EXPIRY_REMINDER_RETRY_DELAYS_MS[attempts - 1]
  );
}
