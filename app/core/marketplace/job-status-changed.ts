// 取消因「调用方确认时看到的 Job 状态与 Core 重读到的状态不同」拒绝
// （#3827，CAN-024）。放独立模块，写法同 job-price-changed.ts（#3201）：
// 路由、命令层都要按 name 判断。
import type { JobStatus } from "../ports/job";

/**
 * 取消因「调用方确认时的 Job 状态与 Core 重读到的状态不同」拒绝
 * （#3827，CAN-024，#3753 拆 1；同 JobPriceChangedError 的口径）：
 * 详情页读到状态之后、Core 读状态之前，Job 被并发请求改过（如 No-show
 * 判定后重新放出：页面按 grabbed 确认取消，Core 读到 open），按重读到的
 * 状态分派会走错取消分支（整单退款、不退 Service Fee 的差别）。在归属
 * 检查之后、价格比较与 grabbed / open 分派之前抛：不读账本、不退款、
 * 不发通知，Job 状态不变。状态已不可取消的 Job（已取消 / 已过期等）
 * 带期望状态时也走这里，recordedStatus 记实际状态。
 */
export class JobStatusChangedError extends Error {
  readonly jobId: string;
  readonly expectedStatus: JobStatus;
  readonly recordedStatus: JobStatus;
  constructor(
    jobId: string,
    expectedStatus: JobStatus,
    recordedStatus: JobStatus,
  ) {
    super(
      `job ${jobId} status changed: caller confirmed ${expectedStatus}, now ${recordedStatus}`,
    );
    this.name = "JobStatusChangedError";
    this.jobId = jobId;
    this.expectedStatus = expectedStatus;
    this.recordedStatus = recordedStatus;
  }
}

export function isJobStatusChangedError(
  error: unknown,
): error is JobStatusChangedError {
  if (error instanceof JobStatusChangedError) {
    return true;
  }
  // 路由测试的 vi.resetModules() 会让路由模块与抛错的那份 Core 各持一份
  // 实例（class 不是同一个），instanceof 失效时按 name 兜底——写法同
  // job-price-changed.ts 的 isJobPriceChangedError。
  return error instanceof Error && error.name === "JobStatusChangedError";
}
