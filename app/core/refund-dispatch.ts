import type { LedgerEntry } from "./ledger";
import type { JobPayment, PaymentGateway, Repository } from "./ports";

/**
 * 退款派发规则（#862）：账本里退给 Requester 的分录（从 SECURED:<job>
 * 或 FEE 转入 REQUESTER:）逐条调 payments.refund，原路退回该 Job 的
 * PaymentIntent。退款金额等于分录金额（含 Service Fee，Stripe 手续费
 * 由平台承担）；是否退 Service Fee 仍由账本规则决定，本规则只照账派发。
 * Guarantee 赔付（GUARANTEE → REQUESTER）从平台自有资金出资，不经过
 * PaymentIntent，不纳入。
 *
 * 幂等：新表 gateway_refunds 记录已发出的退款，幂等键是分录 id——同一
 * 条分录最多发一次。落记录在网关退款成功之后：落记录失败时单独告警
 * （「refund succeeded but record failed」，和退款没发出的「refund
 * dispatch failed」分开），下一轮用同一个幂等键重放补落记录，网关不会
 * 重复退款。幂等键有时效（Stripe 24 小时），过期后的重放会真的再退
 * 一次：网关退款的 metadata 带同一个分录 id（#1474），对账时靠它查出
 * 重复退款。
 *
 * 注入 createMarketplace 的 dueRules，在 advanceToNow 的
 * exclusive("advance") 锁里执行（结构同 jobExpiryRule）：规则内部不能
 * 再调 repo.exclusive，否则死锁。每条分录单独兜住异常（安全与部署
 * 约定）：一条失败不拖垮同轮其他分录；一旦异常抛出规则，
 * saveSystemState 不会执行，整轮下次重跑。没有付款记录（本功能上线前
 * 发布的 Job）或还没拿到 PaymentIntent id 的分录直接跳过、不落记录，
 * 每轮重新扫一遍，可接受。已知缺口（#23）：加价 / Variation 走 charge，
 * 钱不在 PaymentIntent 上，全额退会超过意图金额被网关拒绝，按失败
 * 处理（记日志、下轮重试），不封顶。
 */
export function refundDispatchRule(deps: {
  repo: Repository;
  payments: PaymentGateway;
}): (now: Date) => Promise<void> {
  return async () => {
    const refunded = await deps.repo.listGatewayRefundEntryIds();
    // 筛选条件按账户判断：取消、过期、降价、放弃单、Call-out 结算与
    // Dispute 退款的分录自然纳入，GUARANTEE 出资的被排除
    const isRefundEntry = (
      entry: LedgerEntry,
    ): entry is LedgerEntry & { jobId: string } =>
      entry.jobId !== undefined &&
      entry.to.startsWith("REQUESTER:") &&
      (entry.from.startsWith("SECURED:") || entry.from === "FEE") &&
      !refunded.has(entry.id);
    const due = (await deps.repo.listLedgerEntries()).filter(isRefundEntry);
    // 一轮内按 jobId 缓存付款记录查询；缓存是闭包局部变量，规则本身
    // 无状态（多实例约束，不能放模块级）
    const paymentByJob = new Map<string, JobPayment | undefined>();
    for (const entry of due) {
      // 每条分录单独兜住：一个失败（查付款记录、网关退款抛错）不拖垮
      // 同一轮其他分录，打「refund dispatch failed」，失败的下次推进重试；
      // 退款已发出、落记录失败的在下面单独告警
      try {
        if (!paymentByJob.has(entry.jobId)) {
          paymentByJob.set(
            entry.jobId,
            await deps.repo.getJobPayment(entry.jobId),
          );
        }
        const paymentIntentId = paymentByJob.get(entry.jobId)?.paymentIntentId;
        if (paymentIntentId === undefined) {
          continue;
        }
        const { reference } = await deps.payments.refund({
          paymentIntentId,
          amount: entry.amount,
          idempotencyKey: entry.id,
          // 分录 id 写进网关退款的 metadata，对账用（#1474）：幂等键只存
          // 24 小时，过期后的重放会真的再退一次，靠它查出重复退款
          ledgerEntryId: entry.id,
        });
        // 退款成功后才落记录（顺序见类注释的幂等说明）。落记录单独兜住：
        // 钱已经退了、只是没记上，和「退款没发出」的 refund dispatch failed
        // 分开告警（#1035），处理的人才知道要不要人工对账。
        try {
          await deps.repo.recordGatewayRefund({
            ledgerEntryId: entry.id,
            jobId: entry.jobId,
            paymentIntentId,
            amount: entry.amount,
            reference,
          });
        } catch (error) {
          // 不往外抛：下一轮同一个幂等键重放补落记录。只写分录 id、
          // job id、reference 与错误类型：message、金额可能含隐私
          const errorName =
            error instanceof Error ? error.name : typeof error;
          console.error(
            `refund succeeded but record failed for entry ${entry.id} (job ${entry.jobId}, reference ${reference}): ${errorName}`,
          );
        }
      } catch (error) {
        // 只写分录 id、job id 与错误类型：message、金额可能含隐私
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `refund dispatch failed for entry ${entry.id} (job ${entry.jobId}): ${errorName}`,
        );
      }
    }
  };
}
