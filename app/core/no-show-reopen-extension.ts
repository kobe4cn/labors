// No-show 重新放出的结束时间延长（#2705，#2533「延长 Time Window」、
// ADR 0022）：已判 No-show 的 Job 重新放出时，Requester 可以把 Time
// Window 的结束时间往后延，上限是原结束时间 + 12 小时——第一次延长
// 按 timeWindow.end 算，延长过之后按 originalTimeWindowEnd 算，上限
// 不随已延长的结束时间推移（多次延长不能越滚越远，#2533 D4）。纯
// TS，不 import 数据库（ADR 0005）。

import type { Job } from "./ports";

const MS_PER_HOUR = 3_600_000;

/** 延长上限：原结束时间之后最多 12 小时（#2533）。 */
export const REOPEN_MAX_EXTENSION_HOURS = 12;

/**
 * 本次延长允许的最晚结束时间（#2705）：没延长过按 timeWindow.end，
 * 延长过按 originalTimeWindowEnd。
 */
export function maxReopenEnd(
  job: Pick<Job, "timeWindow" | "originalTimeWindowEnd">,
): Date {
  const base = job.originalTimeWindowEnd ?? job.timeWindow.end;
  return new Date(base.getTime() + REOPEN_MAX_EXTENSION_HOURS * MS_PER_HOUR);
}

/** validateReopenEnd 的判定结果：invalid（非法 Date）/ earlier（往回延）/ tooLate（超上限）。 */
export type ReopenEndVerdict = "ok" | "invalid" | "earlier" | "tooLate";

/**
 * 延长的目标结束时间是否合法（#2705）：必须是合法 Date、不早于当前
 * 结束时间（只能往后延，刚好等于算没延）、不晚于 maxReopenEnd。上限
 * 毫秒级比较，刚好等于算通过。
 */
export function validateReopenEnd(
  job: Pick<Job, "timeWindow" | "originalTimeWindowEnd">,
  newEnd: Date,
): ReopenEndVerdict {
  if (Number.isNaN(newEnd.getTime())) {
    return "invalid";
  }
  if (newEnd.getTime() < job.timeWindow.end.getTime()) {
    return "earlier";
  }
  if (newEnd.getTime() > maxReopenEnd(job).getTime()) {
    return "tooLate";
  }
  return "ok";
}
