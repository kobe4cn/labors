import type { LedgerEntry } from "./ledger";
import type { Cents } from "./money";
import type { JobPayment, PaymentGateway, Repository } from "./ports";

/**
 * 退款派发规则（#862）：账本里退给 Requester 的分录（从 SECURED:<job>
 * 或 FEE 转入 REQUESTER:）逐条调 payments.refund，原路退回该 Job 的
 * PaymentIntent。退款金额是分录金额（含 Service Fee，Stripe 手续费由
 * 平台承担），封顶到 PaymentIntent 的可退余额；是否退 Service Fee 仍由
 * 账本规则决定，本规则只照账派发。Guarantee 赔付（GUARANTEE →
 * REQUESTER）从平台自有资金出资，不经过 PaymentIntent，不纳入。
 *
 * 幂等：新表 gateway_refunds 记录已发出的退款，幂等键是分录 id——同一
 * 条分录最多发一次。落记录在网关退款成功之后：落记录失败时单独告警
 * （「refund succeeded but record failed」，和退款没发出的「refund
 * dispatch failed」分开），下一轮用同一个幂等键重放补落记录，网关不会
 * 重复退款。幂等键有时效（Stripe 24 小时），过期后的重放会真的再退
 * 一次：网关退款的 metadata 带同一个分录 id（#1474），对账时靠它查出
 * 重复退款。
 *
 * 告警（#863）：「refund succeeded but record failed」「refund dispatch
 * failed」都带 PaymentIntent id，对账时不用再从 job 反查；查付款记录
 * 就抛错时还拿不到，告警里不写这个字段。
 *
 * 封顶（#863 决定 1B，#1037）：可退余额 = PaymentIntent 实收
 * （job_payments 的 price + fee）− 同一 PaymentIntent 已经发出的网关
 * 退款，多条分录按分录顺序累计。加价 / Variation 走 charge，钱不在
 * PaymentIntent 上，取消、Dispute 的退款分录会超出这个余额。超出时只
 * 退可退余额，差额写一条 gateway_refund_shortfalls（终止状态，等人工
 * 处理，不重试），写成后告警一次（「refund capped」）；下一轮这条分录
 * 在 gateway_refunds 与差额记录的并集里，不再派发、不再打日志。可退
 * 余额为 0 时不调网关，只写差额记录。
 *
 * 注入 createMarketplace 的 dueRules，在 advanceToNow 的
 * exclusive("advance") 锁里执行（结构同 jobExpiryRule）：规则内部不能
 * 再调 repo.exclusive，否则死锁。每条分录单独兜住异常（安全与部署
 * 约定）：一条失败不拖垮同轮其他分录；一旦异常抛出规则，
 * saveSystemState 不会执行，整轮下次重跑。没有付款记录（本功能上线前
 * 发布的 Job）或还没拿到 PaymentIntent id 的分录直接跳过、不落记录，
 * 每轮重新扫一遍，可接受。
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
    // 每个 PaymentIntent 已经退出去的金额，从已落库的退款记录起算，本轮
    // 退出去的随后累加。和付款记录缓存一样只存在于这一轮调用里（多实例
    // 约束，不能放模块级）
    const refundedByIntent = new Map<string, Cents>();
    for (const record of await deps.repo.listGatewayRefunds()) {
      refundedByIntent.set(
        record.paymentIntentId,
        (refundedByIntent.get(record.paymentIntentId) ?? 0) + record.amount,
      );
    }
    // 本轮已退金额不确定的 PaymentIntent：网关调用抛错（例如超时，钱可能
    // 其实已经退出去），或者退款成功但记录没落下。本轮跳过它剩下的分录
    // （不调网关、不打日志），下一轮按落库的记录重算——否则后面的分录会
    // 按没扣掉这笔的余额去退，下一轮重放时同一个幂等键的金额也会变
    const uncertain = new Set<string>();
    // 一轮内按 jobId 缓存付款记录查询；缓存是闭包局部变量，规则本身
    // 无状态（多实例约束，不能放模块级）
    const paymentByJob = new Map<string, JobPayment | undefined>();
    // 分录被封顶：没退出去的差额写一条 gateway_refund_shortfalls（终止
    // 状态，等人工处理，不重试），写成后告警一次。告警放在写成之后：
    // 下一轮这条分录已经在并集里、不再派发，写在前面的话差额记录落不了
    // 时每轮都会再打一遍
    const recordShortfall = async (
      entry: LedgerEntry & { jobId: string },
      paymentIntentId: string,
      refundedAmount: Cents,
    ): Promise<void> => {
      try {
        await deps.repo.recordGatewayRefundShortfall({
          ledgerEntryId: entry.id,
          jobId: entry.jobId,
          paymentIntentId,
          entryAmount: entry.amount,
          refundedAmount,
          shortfall: entry.amount - refundedAmount,
        });
      } catch (error) {
        // 一分没退、也没落记录：什么都没发生，抛给分录级的兜底按
        // 「refund dispatch failed」告警，下一轮重试
        if (refundedAmount === 0) {
          throw error;
        }
        // 网关退款记录已经写成，这条分录下一轮会被跳过，差额标记只能
        // 人工补：必须在这里告警。只写错误类型，不写金额和 message
        const errorName =
          error instanceof Error ? error.name : typeof error;
        console.error(
          `refund shortfall record failed for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${paymentIntentId}): ${errorName}`,
        );
        return;
      }
      // 不写金额和错误 message：只凭分录 id、job id、PaymentIntent id 查库
      console.error(
        `refund capped for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${paymentIntentId}): shortfall recorded for manual handling`,
      );
    };
    for (const entry of due) {
      // 这条分录对应的 PaymentIntent id：查到付款记录之后才知道，下面
      // 的告警都带上它
      let paymentIntentId: string | undefined;
      // 每条分录单独兜住：一个失败（查付款记录、网关退款抛错）不拖垮
      // 同一轮其他分录，打「refund dispatch failed」，失败的下次推进重试；
      // 退款已发出的几种失败在下面各自单独告警
      try {
        if (!paymentByJob.has(entry.jobId)) {
          paymentByJob.set(
            entry.jobId,
            await deps.repo.getJobPayment(entry.jobId),
          );
        }
        const payment = paymentByJob.get(entry.jobId);
        if (
          payment?.paymentIntentId === undefined ||
          uncertain.has(payment.paymentIntentId)
        ) {
          continue;
        }
        paymentIntentId = payment.paymentIntentId;
        // 可退余额 = PaymentIntent 实收 − 已经退出去的（已落库的记录加
        // 本轮前面分录退的），下限 0
        const refundable = Math.max(
          payment.price +
            payment.fee -
            (refundedByIntent.get(paymentIntentId) ?? 0),
          0,
        );
        const toRefund = Math.min(entry.amount, refundable);
        if (toRefund === 0) {
          // 可退余额为 0：不调网关、不写 gateway_refunds，只写差额记录
          await recordShortfall(entry, paymentIntentId, 0);
          continue;
        }
        let reference: string;
        try {
          ({ reference } = await deps.payments.refund({
            paymentIntentId,
            amount: toRefund,
            idempotencyKey: entry.id,
            // 分录 id 写进网关退款的 metadata，对账用（#1474）：幂等键只存
            // 24 小时，过期后的重放会真的再退一次，靠它查出重复退款
            ledgerEntryId: entry.id,
          }));
        } catch (error) {
          // 钱可能其实已经退出去、已退金额不确定：记下来跳过同一
          // PaymentIntent 剩下的分录，再抛给分录级的兜底告警
          uncertain.add(paymentIntentId);
          throw error;
        }
        // 网关一成功就先累计：同一 PaymentIntent 后面的分录按扣掉这笔之后
        // 的余额封顶
        refundedByIntent.set(
          paymentIntentId,
          (refundedByIntent.get(paymentIntentId) ?? 0) + toRefund,
        );
        // 退款成功后才落记录（顺序见类注释的幂等说明）。落记录单独兜住：
        // 钱已经退了、只是没记上，和「退款没发出」的 refund dispatch failed
        // 分开告警（#1035），处理的人才知道要不要人工对账。
        try {
          await deps.repo.recordGatewayRefund({
            ledgerEntryId: entry.id,
            jobId: entry.jobId,
            paymentIntentId,
            amount: toRefund,
            reference,
          });
        } catch (error) {
          // 不往外抛：下一轮同一个幂等键重放补落记录。只写分录 id、
          // job id、PaymentIntent id、reference 与错误类型：message、金额
          // 可能含隐私
          const errorName =
            error instanceof Error ? error.name : typeof error;
          console.error(
            `refund succeeded but record failed for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${paymentIntentId}, reference ${reference}): ${errorName}`,
          );
          // 差额记录也不写：下一轮重放补落退款记录之后一起补
          uncertain.add(paymentIntentId);
          continue;
        }
        if (toRefund < entry.amount) {
          await recordShortfall(entry, paymentIntentId, toRefund);
        }
      } catch (error) {
        // 只写分录 id、job id、PaymentIntent id 与错误类型：message、金额
        // 可能含隐私。PaymentIntent id 只有一种情况拿不到——查付款记录
        // 这一步就抛错，这时不写这个字段
        const errorName = error instanceof Error ? error.name : typeof error;
        const paymentIntentPart =
          paymentIntentId === undefined
            ? ""
            : `, paymentIntent ${paymentIntentId}`;
        console.error(
          `refund dispatch failed for entry ${entry.id} (job ${entry.jobId}${paymentIntentPart}): ${errorName}`,
        );
      }
    }
  };
}
