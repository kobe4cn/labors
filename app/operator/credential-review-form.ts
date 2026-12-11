// Operator 审核 Credential 页的表单解析（#497，Credential 6/11）：通过时
// 必须填到期日（YYYY-MM-DD，按新西兰日期理解，当天整天有效），入库值
// 是「次日 NZ 00:00」对应的 UTC。纯函数，路由 action 与测试共用；
// Worker 侧申请表单（#495）不填到期日，不复用本模块。
import { localDayKey } from "../i18n/datetime";
import { nzLocalToUtc } from "../i18n/nz-time";

const EXPIRY_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 日期字符串（YYYY-MM-DD）加一天：日历上加，与时区偏移无关。算法同
 * app/routes/requester.jobs.new.tsx 的私有函数 nzTomorrow——那是路由
 * 私有函数，本票不改 requester 路由，在这里各留一份（两处都是三行）。
 */
function nextDayKey(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + 1))
    .toISOString()
    .slice(0, 10);
}

/**
 * 解析 Operator 填的到期日：合法时返回「次日 NZ 00:00」的 UTC Date，
 * 非法返回 null。非法包括：非字符串、不是 YYYY-MM-DD 整串（不 trim）、
 * 不存在的日期（nzLocalToUtc 的往返校验会给出 null）、今天或更早——
 * 这一条按 NZ 日期字符串比较，只按「expiresAt 晚于 now」判断的话今天
 * 也混得过（票的验收标准）。NZ 的夏令时切换都在凌晨 2–3 点，次日 00:00
 * 一定存在，返回值不会是 null。
 */
export function parseExpiryDate(input: unknown, now: Date): Date | null {
  if (typeof input !== "string" || !EXPIRY_FORMAT.test(input)) {
    return null;
  }
  if (nzLocalToUtc(input, "00:00") === null) {
    return null;
  }
  if (input <= localDayKey(now)) {
    return null;
  }
  return nzLocalToUtc(nextDayKey(input), "00:00");
}
