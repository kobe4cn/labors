// 「取消 PI 再作废」的共用步骤（#2293，ADR 0018「Job 状态一变就作废；
// Requester 也可以自己放弃」）：Requester 主动放弃补付（abandonTopUp）
// 调用它，之后的 due rule 子票复用；顺序照 Variation 过期作废
// （acceptance.ts 目前仍是自己的一份内联实现，没有改走这里）。放独立模块：jobs.ts 已 import acceptance.ts，反向 import 会成环
// （与 top-up-already-pending.ts 拆出的原因相同）。

import type { PaymentGateway, Repository, TopUp } from "../ports";

/**
 * 取消一笔 Top-up 的 PaymentIntent 并把它作废，返回作废结果：
 *
 * - 有 PI 时先取消。取消回 canceled（含 PI 已在网关侧取消过）才作废、
 *   回 "voided"——canceled 是终态，晚到不了账，作废是安全的。
 * - 取消回 succeeded（Requester 正在付款的竞态，扣款已成功、取消不了）
 *   什么都不写、回 "paid"：钱已到网关，不得作废——Top-up 留 pending，
 *   晚到的钱由 confirmTopUp 生效或全额退回（ADR 0018）。调用方据此决定
 *   是抛业务错（abandonTopUp）还是留给 confirmTopUp 兜底（Variation
 *   过期作废）。
 * - 没有 PI（建 PI 前中断）直接作废、回 "voided"。
 *
 * 网关抛错（网络、鉴权等）原样上抛、不写数据：PI 状态未知时作废，晚到
 * 的到账会由 confirmTopUp 退回，但宁可留 pending 交给它兜底，不在状态
 * 不明时改记录。
 */
export async function cancelAndVoidTopUp(
  deps: { repo: Repository; payments: PaymentGateway },
  topUp: TopUp,
): Promise<"voided" | "paid"> {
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
  // 没 PI 的直接作废；取消成功的作废
  await deps.repo.voidTopUp(topUp.id);
  return "voided";
}
