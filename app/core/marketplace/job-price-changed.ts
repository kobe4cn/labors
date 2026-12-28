// 改价并发落败的拒绝（#3201）。放独立模块：路由、命令层都要按 name
// 判断，写法同 top-up-already-pending.ts（那篇的头注释说明了为什么
// 不放 jobs.ts——避免与 acceptance.ts 成环）。
import type { Cents } from "../money";

/**
 * 改价因「调用方确认时的旧价格与 Core 重读到的价格不同」拒绝（#3201，
 * #784「动钱操作的确认金额以页面加载时为准」）：确认之后价格已被别的
 * 请求改过（如「降到 70」「降到 60」并发、60 先生效），不能用重读到的
 * 价格重新判断加价还是降价——降价请求会按新价变成加价、留下待补付的
 * Top-up（#3134 验收发现）。在归属 / 状态检查之后、所有价格判断之前
 * 抛：不建 Top-up、不建 PaymentIntent、不动账本，Job 价格不变。
 */
export class JobPriceChangedError extends Error {
  readonly jobId: string;
  readonly expectedPrice: Cents;
  readonly recordedPrice: Cents;
  constructor(jobId: string, expectedPrice: Cents, recordedPrice: Cents) {
    super(
      `job ${jobId} price changed: caller confirmed ${expectedPrice} cents, now ${recordedPrice} cents`,
    );
    this.name = "JobPriceChangedError";
    this.jobId = jobId;
    this.expectedPrice = expectedPrice;
    this.recordedPrice = recordedPrice;
  }
}

export function isJobPriceChangedError(
  error: unknown,
): error is JobPriceChangedError {
  if (error instanceof JobPriceChangedError) {
    return true;
  }
  // 路由测试的 vi.resetModules() 会让路由模块与抛错的那份 Core 各持一份
  // 实例（class 不是同一个），instanceof 失效时按 name 兜底——写法同
  // top-up-already-pending.ts 的 isTopUpAlreadyPendingError。
  return error instanceof Error && error.name === "JobPriceChangedError";
}
