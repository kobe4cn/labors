// No-show 卡片「延长并重新放出」的结束时间表单（#2706）：datetime-local
// 输入的值是 Pacific/Auckland 墙钟 YYYY-MM-DDTHH:MM（step=60，没有秒）。
// 解析在 action 调 Core 之前做：格式不对、控制字符、不存在的日期与
// 夏令时拨快跳过的时刻都返回 null，action 一律 400、不写任何东西。
// 越界（早于当前结束时间、超上限）是业务判定，由 Core 的
// validateReopenEnd 给 ReopenEndInvalidError，路由映射 400。

import { CONTROL_CHARS } from "../core/delivery-job";
import { localDayKey } from "../i18n/datetime";
import { nzLocalToUtc } from "../i18n/nz-time";
import { localTimeOfDay } from "../core/quiet-hours";

/** datetime-local 默认值形（YYYY-MM-DDTHH:MM）加时区后缀的长度上限。 */
const MAX_NEW_END_LENGTH = 32;

/** 严格匹配 datetime-local 的默认形状：全角数字、带秒、空白都过不去。 */
const DATETIME_LOCAL_FORMAT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/**
 * 解析 reopen intent 的表单字段 newEnd（#2706）：合法值按新西兰时区
 * 换算成 UTC，其余（非字符串、超长、控制字符、格式不对、不存在的
 * 日期、夏令时跳过的时刻）返回 null。
 */
export function parseReopenEnd(value: unknown): Date | null {
  if (typeof value !== "string") {
    return null;
  }
  if (value.length > MAX_NEW_END_LENGTH || CONTROL_CHARS.test(value)) {
    return null;
  }
  if (!DATETIME_LOCAL_FORMAT.test(value)) {
    return null;
  }
  const [date, time] = value.split("T");
  return nzLocalToUtc(date!, time!);
}

/** 时刻向上取整到整分（最小 1 分钟粒度的输入框要用墙钟对齐的值）。 */
export function ceilToMinute(date: Date): Date {
  return new Date(Math.ceil(date.getTime() / 60_000) * 60_000);
}

/** 时刻向下取整到整分：带秒的上限（maxEnd）放进输入框 max 时不能晚于真正上限。 */
export function floorToMinute(date: Date): Date {
  return new Date(Math.floor(date.getTime() / 60_000) * 60_000);
}

/**
 * Date 拼成 datetime-local 的值（Pacific/Auckland 本地墙钟
 * YYYY-MM-DDTHH:MM）：先取整到分钟，再拼日期与时间。earliestEnd
 * 等带秒的 Core 时钟值直接放不进输入框：min / 默认值向上取整
 * （默认 "ceil"，保证不早于下限），max 向下取整（"floor"，保证不晚于
 * 上限，否则直接提交 max 本身也会被 Core 以超上限拒掉）。
 */
export function toDateTimeLocalValue(
  date: Date,
  rounding: "ceil" | "floor" = "ceil",
): string {
  const minute =
    rounding === "floor" ? floorToMinute(date) : ceilToMinute(date);
  return `${localDayKey(minute)}T${localTimeOfDay(minute)}`;
}
