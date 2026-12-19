/**
 * 「已有一笔 pending 的 Top-up、不能沿用」的拒绝（#2041，ADR 0018
 * 「一次只有一笔」）。放独立模块：acceptance.ts 与 jobs.ts 都要抛它，
 * 而 jobs.ts 已经 import acceptance.ts（confirmTopUp 用它的校验函数），
 * acceptance.ts 反向 import jobs.ts 会成环。
 */

/**
 * 加价或批准 Variation 因「这张 Job 已有一笔 pending 的 Top-up、不能
 * 沿用」拒绝：那一笔的属性与本次算出的不同（加价是 newPrice 或
 * amount / fee 对不上；批准 Variation 是金额或 fee 对不上），沿用到账
 * 也会被 confirmTopUp 退回。记 Top-up、建 PaymentIntent 之外什么都不
 * 写：Top-up、Job、Assignment、账本都不变。
 */
export class TopUpAlreadyPendingError extends Error {
  readonly jobId: string;
  readonly topUpId: string;
  constructor(jobId: string, topUpId: string) {
    super(`job ${jobId} already has pending top-up ${topUpId}`);
    this.name = "TopUpAlreadyPendingError";
    this.jobId = jobId;
    this.topUpId = topUpId;
  }
}

export function isTopUpAlreadyPendingError(
  error: unknown,
): error is TopUpAlreadyPendingError {
  if (error instanceof TopUpAlreadyPendingError) {
    return true;
  }
  // 路由测试的 vi.resetModules() 会让路由模块与抛错的那份 Core 各持一份
  // 实例（class 不是同一个），instanceof 失效时按 name 兜底——写法同
  // rating.ts 的 isRatingRejectedError。
  return error instanceof Error && error.name === "TopUpAlreadyPendingError";
}
