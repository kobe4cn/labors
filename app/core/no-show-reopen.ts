// No-show 后重新放出的门槛（#2658，#2533「已拍板补充」、ADR 0022）：
// 已判 No-show 的 Job 回 open 前，Time Window 剩余时间要够新 Worker
// 赶到现场再给一次宽限——end - now ≥ 宽限 + 60 分钟路程，相等算可以；
// 不够就拒绝放出，避免放出后立刻到期全额退款（#2556 的过期规则）。
// 宽限分钟数由调用方经 noShowGraceMinutesOf 从 Category 当前值取（同
// noShowRule，不读 Job 快照）。#2558 会给命令加 newEnd 参数延长结束
// 时间，本模块的判定照旧按现有 end 算。纯 TS，不 import 数据库
//（ADR 0005）。

import type { Job } from "./ports";
import { REOPEN_TRAVEL_MINUTES } from "./no-show-rule";

const MS_PER_MINUTE = 60_000;

/**
 * 已判 No-show 的 Job 在 now 能否重新放出（#2658）：Time Window 剩余
 * 时间 ≥ 宽限 + 60 分钟路程（REOPEN_TRAVEL_MINUTES，#2556），恰好
 * 相等算可以。
 */
export function canReopen(
  job: Pick<Job, "timeWindow">,
  graceMinutes: number,
  now: Date,
): boolean {
  return (
    job.timeWindow.end.getTime() - now.getTime() >=
    (graceMinutes + REOPEN_TRAVEL_MINUTES) * MS_PER_MINUTE
  );
}

/**
 * 门槛刚好满足的最早 Time Window 结束时刻（#2558 复用）：now 之后
 * 宽限 + 60 分钟。命令加 newEnd 后用它校验延长的目标值，canReopen
 * 在 end 恰好等于它时放行。
 */
export function earliestReopenEnd(graceMinutes: number, now: Date): Date {
  return new Date(
    now.getTime() + (graceMinutes + REOPEN_TRAVEL_MINUTES) * MS_PER_MINUTE,
  );
}
