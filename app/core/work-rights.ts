// 工作权利与 Job 时间窗口的比较（#2757，ADR 0023）：签证有到期日时，
// Time Window 结束晚于签证到期日的 Job 不能 Grab。纯函数，不碰仓库；
// 抢单门槛在 commands.ts 的 grab / grabBlockerFor 里调用。
import { localDayKey } from "../i18n/datetime";

/**
 * 签证到期日是否覆盖这张 Job 的 Time Window（#2757，ADR 0023）：结束
 * 时刻先转新西兰当地日（localDayKey）再比，不能比 UTC 日期。到期日
 * null（公民 / 居民签证没有到期日）自然放行；到期当天仍算覆盖
 *（#2750 decided 第 4 条，与 expiresOn 同口径）。
 */
export function visaCoversJob(
  visaExpiresOn: string | null,
  timeWindowEnd: Date,
): boolean {
  return visaExpiresOn === null || localDayKey(timeWindowEnd) <= visaExpiresOn;
}
