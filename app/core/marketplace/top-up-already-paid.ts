/**
 * 「放弃补付时那笔 PI 已经扣款成功」的拒绝（#2293，ADR 0018）：Requester
 * 正在付款时点放弃，取消 PI 回 succeeded——作废不了（钱已到网关），抛
 * 本错；那笔钱由 confirmTopUp 生效或全额退回。放独立模块与
 * top-up-already-pending.ts 同理：判这个错的调用方不止 jobs.ts，反向
 * import jobs.ts 会成环。
 */

export class TopUpAlreadyPaidError extends Error {
  readonly jobId: string;
  readonly topUpId: string;
  constructor(jobId: string, topUpId: string) {
    super(
      `payment intent for top-up ${topUpId} on job ${jobId} already succeeded; it cannot be abandoned`,
    );
    this.name = "TopUpAlreadyPaidError";
    this.jobId = jobId;
    this.topUpId = topUpId;
  }
}

export function isTopUpAlreadyPaidError(
  error: unknown,
): error is TopUpAlreadyPaidError {
  if (error instanceof TopUpAlreadyPaidError) {
    return true;
  }
  // 路由测试的 vi.resetModules() 会让路由模块与抛错的那份 Core 各持一份
  // 实例（class 不是同一个），instanceof 失效时按 name 兜底——写法同
  // top-up-already-pending.ts 的 isTopUpAlreadyPendingError。
  return error instanceof Error && error.name === "TopUpAlreadyPaidError";
}
