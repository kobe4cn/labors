// 签到过早被拒的共用规则定义（#1615，规则定于 #1541 / #1618）：最早在
// Time Window 开始前 CHECK_IN_OPENS_BEFORE_START_MS 签到。后续 Core 规则
// （marketplace checkIn，#1618）与页面 loader 的提示（#1617）都从这里取
// 常量与计算，不各写一个 1 小时。错误带 opensAt——它是由 Time Window 推
// 出的可签到时间，不是提交值；定位、拍摄时间等提交值不得进错误信息与
// 日志（#49 / #40 的定位隐私约定）。

import type { TimeWindow } from "./ports";

/** 最早可在 Time Window 开始前多久签到（GLOSSARY：Check-in）。 */
export const CHECK_IN_OPENS_BEFORE_START_MS = 60 * 60 * 1000;

/** 该 Job 开放签到的时间：Time Window 开始前 1 小时。 */
export function checkInOpensAt(timeWindow: TimeWindow): Date {
  return new Date(
    timeWindow.start.getTime() - CHECK_IN_OPENS_BEFORE_START_MS,
  );
}

/**
 * 签到早于开放时间时由 Core 命令抛给调用方：带 opensAt，调用方用
 * isCheckInTooEarlyError 判断，不要匹配错误文案。
 */
export class CheckInTooEarlyError extends Error {
  readonly opensAt: Date;

  constructor(opensAt: Date) {
    super(`check-in opens at ${opensAt.toISOString()}`);
    this.name = "CheckInTooEarlyError";
    this.opensAt = opensAt;
  }
}

/**
 * 判断是否签到过早：优先 instanceof；路由测试的 vi.resetModules() 会让
 * mock 里注入的错误与路由模块各持一份 check-in-rejected.ts 实例（class
 * 不是同一个），instanceof 失效时按 name 兜底——构造函数保证带 opensAt，
 * 且 name 全仓唯一。
 */
export function isCheckInTooEarlyError(
  error: unknown,
): error is CheckInTooEarlyError {
  if (error instanceof CheckInTooEarlyError) {
    return true;
  }
  return error instanceof Error && error.name === "CheckInTooEarlyError";
}
