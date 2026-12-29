// 付款回跳的自动等待（#1874，#1852 拆 3/6）：Stripe 付款成功后整页跳回
// Job 详情页，webhook 通常晚约 1 秒才到，页面还停在 Awaiting payment。
// loader 用 isPaymentReturn 认出「付款回跳」并查付款记录仍是待付款时，
// 浏览器端每 PAYMENT_POLL_INTERVAL_MS 重新取数一次，最多
// PAYMENT_POLL_MAX_ATTEMPTS 次（约 30 秒）。轮询只能在浏览器端做（Web
// 进程不能启动定时器，多实例约束）；计时阈值抽成纯函数才好单测。

export const PAYMENT_POLL_INTERVAL_MS = 2000;
export const PAYMENT_POLL_MAX_ATTEMPTS = 15;

/**
 * 付款回跳（#1874）：Stripe 回跳时只在 return_url 上追加 `paid=1`（本仓
 * 拼的）；`payment_intent` 等其余参数由 Stripe 自己追加、这里不读。paid
 * 是不可信输入：只认字面 `paid=1`，其余值（0、空、控制字符……）一律不
 * 是回跳，页面行为不变。
 */
export function isPaymentReturn(searchParams: URLSearchParams): boolean {
  return searchParams.get("paid") === "1";
}

/**
 * 还要不要再取数一次（#1874）：attempt 是已经完成的取数次数，达到上限
 * 就停（约 30 秒），恢复现有的 Pay now 显示，Requester 可以手动刷新。
 */
export function shouldKeepPolling(attempt: number): boolean {
  return attempt < PAYMENT_POLL_MAX_ATTEMPTS;
}

/**
 * 详情页要不要显示「付款确认中」（并隐藏 Pay now）（#1874）：loader
 * 要求等待（awaitingPaymentConfirmation，#3406 起 pending / succeeded
 * 都算）且浏览器端已完成的取数次数还没到上限。付款记录一直没推进时
 * loader 每次重取都还下发 true，只看它的话超时后提示永远不消失；计满
 * PAYMENT_POLL_MAX_ATTEMPTS 次就恢复现有显示，Pay now 可以再点。
 */
export function isConfirmingPayment(
  awaitingPaymentConfirmation: boolean,
  attempts: number,
): boolean {
  return awaitingPaymentConfirmation && shouldKeepPolling(attempts);
}
