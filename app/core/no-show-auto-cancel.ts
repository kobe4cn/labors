// No-show 后的自动取消时限（#2602）：Worker 被判 No-show、Job 停在
// grabbed 时，Requester 可以取消（#2602 的 cancelNoShowJob），也可以让
// 别的 Worker 再 Grab（#2598 放宽的唯一索引）。一直不处理就由 #2553 的
// 到期规则在 noShowAutoCancelAt 自动取消整单、全额退款（ADR 0022）。
// 时限取「判定后 NO_SHOW_AUTO_CANCEL_HOURS 小时」与「Time Window 结束」
// 中较早的一个：前者给 Requester 一个固定的处理窗，后者保证窗口结束
// 之后不再拖着。

import type { Job } from "./ports";

/** 判定后到自动取消的固定处理窗（小时）。 */
export const NO_SHOW_AUTO_CANCEL_HOURS = 2;

const MS_PER_HOUR = 3_600_000;

/**
 * 自动取消时刻 = min(noShowAt + 2h, timeWindow.end)；两者相等时就是
 * 同一时刻。纯函数，#2553 的到期规则复用；本票只做定义与测试。
 */
export function noShowAutoCancelAt(
  noShowAt: Date,
  job: Pick<Job, "timeWindow">,
): Date {
  const fixed = new Date(
    noShowAt.getTime() + NO_SHOW_AUTO_CANCEL_HOURS * MS_PER_HOUR,
  );
  return fixed.getTime() <= job.timeWindow.end.getTime()
    ? fixed
    : job.timeWindow.end;
}
