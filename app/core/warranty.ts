// 质保期（Warranty Period）的计算（#329，口径见 #21 的决定评论）：
// 从 Acceptance 当天（NZ 本地日期）起算 N 天，到期日是「Acceptance 的
// NZ 本地日期 + N 天」，该日 NZ 时间 23:59:59 之前都在质保期内，次日
// 00:00 起过期。N = 0 与发布时没有 Category 快照（#173 之前的旧 Job）
// 都按无质保处理。ADR 0004：质保只是期限，不扣 Retention、不涉金额。
// 纯函数，日期换算只用 Intl（不引日期库）；后续 Warranty Claim 的票
//（#21）复用这两个函数，签名不再改。
import { localDayKey } from "../i18n/datetime";
import { nzLocalToUtc } from "../i18n/nz-time";

/**
 * YYYY-MM-DD 加 N 天：日期算术放在 UTC（没有夏令时），避免用本地时区
 * 构造 Date 时被运行环境时区进位。输入来自 localDayKey 或本函数自身
 * 的输出，格式必然是合法的 YYYY-MM-DD。
 */
export function addDays(dayKey: string, days: number): string {
  const [year, month, day] = dayKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days))
    .toISOString()
    .slice(0, 10);
}

/**
 * 质保到期日（NZ 本地日期 YYYY-MM-DD）：Acceptance 的 NZ 本地日期加
 * warrantyDays 个日历日（不是 N×24 小时——跨夏令时的周会差一天）。
 * warrantyDays 为 undefined（没有快照）、0 或负数时返回 null（无质保）。
 */
export function warrantyEndsAt(
  acceptedAt: Date,
  warrantyDays: number | undefined,
): string | null {
  if (warrantyDays === undefined || warrantyDays <= 0) {
    return null;
  }
  return addDays(localDayKey(acceptedAt), warrantyDays);
}

/**
 * now 是否仍在质保期内：到期日当天 NZ 23:59:59 之前算在期内，到期次日
 * 00:00（NZ）起过期。无质保恒为 false。
 */
export function isWithinWarranty(
  acceptedAt: Date,
  warrantyDays: number | undefined,
  now: Date,
): boolean {
  const endsAt = warrantyEndsAt(acceptedAt, warrantyDays);
  if (endsAt === null) {
    return false;
  }
  // 边界是「到期次日的 NZ 00:00」对应的 UTC 时刻。NZ 的夏令时切换都在
  // 凌晨 2–3 点，00:00 必然存在；万一换算不出（时区数据异常）按已过期
  // 处理，不把 unknown 拖进期内。
  const boundary = nzLocalToUtc(addDays(endsAt, 1), "00:00");
  return boundary !== null && now.getTime() < boundary.getTime();
}
