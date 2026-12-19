// 「取消 PI 再作废」的共用步骤（#2293，ADR 0018「Job 状态一变就作废；
// Requester 也可以自己放弃」）：Requester 主动放弃补付（abandonTopUp）
// 调用它，之后的 due rule 子票复用；Variation 过期作废
//（acceptance.ts 的 cancelRejectedVariationTopUps）也走这里。放独立模块：jobs.ts 已 import acceptance.ts，反向 import 会成环
// （与 top-up-already-pending.ts 拆出的原因相同）。

import type { PaymentGateway, Repository, TopUp } from "../ports";

/**
 * 取消一笔 Top-up 的 PaymentIntent 并把它作废，返回作废结果：
 *
 * - 有 PI 时先取消。取消回 canceled（含 PI 已在网关侧取消过）才尝试
 *   作废；取消回 succeeded（Requester 正在付款的竞态，扣款已成功、取
 *   消不了）什么都不写、回 "paid"：钱已到网关，不得作废——Top-up 留
 *   pending，晚到的钱由 confirmTopUp 生效或全额退回（ADR 0018）。调用
 *   方据此决定是抛业务错（abandonTopUp）还是留给 confirmTopUp 兜底
 *   （cancelRejectedVariationTopUps）。
 * - 没有 PI（建 PI 前中断）直接尝试作废。
 * - 作废走 voidPendingTopUp（#2326）：只作废**仍是 pending** 的那笔，
 *   转不成功（到手快照已过时——同价改价沿用了这笔、到账转 applied，
 *   或已被别处作废 / 退款）什么都不写、回 "stale"，由调用方决定抛业
 *   务错还是当没这回事。不用允许 applied → void 的 voidTopUp：那会把
 *   已生效的补付作废。
 *
 * 网关抛错（网络、鉴权等）原样上抛、不写数据：PI 状态未知时作废，晚到
 * 的到账会由 confirmTopUp 退回，但宁可留 pending 交给它兜底，不在状态
 * 不明时改记录。
 *
 * 已知残余窗口（#2326 不处理）：快照里没有 PI、作废前同价改价补写了
 * PI、Requester 又在网关侧付了款、作废时这笔仍是 pending——作废成功
 * 后钱才到账。到账后 confirmTopUp 走 void → refunded 全额退回
 * （ADR 0018「到账不能生效就退回」），不丢钱。
 */
export async function cancelAndVoidTopUp(
  deps: { repo: Repository; payments: PaymentGateway },
  topUp: TopUp,
): Promise<"voided" | "paid" | "stale"> {
  if (topUp.paymentIntentId !== undefined) {
    const outcome = await deps.payments.cancelPaymentIntent(
      topUp.paymentIntentId,
    );
    // 取消前已扣款成功：取消不了，Top-up 留 pending，晚到的钱由
    // confirmTopUp 全额退回（#2185），这里不动
    if (outcome.outcome === "succeeded") {
      return "paid";
    }
  }
  // 没 PI 的直接尝试作废；取消成功的作废。只认 pending：快照过时
  // （已 applied / void / refunded）就什么都不写、回 "stale"
  const voided = await deps.repo.voidPendingTopUp(topUp.id);
  return voided ? "voided" : "stale";
}
