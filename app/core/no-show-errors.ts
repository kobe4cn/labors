// 截止后签到被拒的共用错误定义（#2547，GLOSSARY「No-show」「Check-in」）：
// No-show 判定后、或已过截止但规则还没跑时，Worker 不能再 Check-in。
// 照 check-in-rejected.ts 的 CheckInTooEarlyError 写：错误只带截止时刻
// deadline——由 Time Window 与宽限分钟数推出，不是提交值；照片、定位等
// 提交值不得进错误信息与日志（#49 / #40 的定位隐私约定）。

/**
 * 已判 No-show（noShowAt 有值）或已过 No-show 截止仍提交 Check-in 时由
 * Core 命令抛给调用方：用 isCheckInPastNoShowDeadlineError 判断，不要
 * 匹配错误文案。
 */
export class CheckInPastNoShowDeadlineError extends Error {
  readonly deadline: Date;

  constructor(deadline: Date) {
    super(`check-in deadline passed at ${deadline.toISOString()}`);
    this.name = "CheckInPastNoShowDeadlineError";
    this.deadline = deadline;
  }
}

/**
 * 判断是否截止后签到：优先 instanceof；路由测试的 vi.resetModules() 会让
 * mock 里注入的错误与路由模块各持一份实例（class 不是同一个），
 * instanceof 失效时按 name 兜底——构造函数保证带 deadline，且 name 全仓
 * 唯一。
 */
export function isCheckInPastNoShowDeadlineError(
  error: unknown,
): error is CheckInPastNoShowDeadlineError {
  if (error instanceof CheckInPastNoShowDeadlineError) {
    return true;
  }
  return (
    error instanceof Error && error.name === "CheckInPastNoShowDeadlineError"
  );
}
