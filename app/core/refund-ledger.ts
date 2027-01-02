import type { Cents } from "./money";
import type {
  GatewayRefundEventRecord,
  GatewayRefundRecord,
  GatewayRefundStatus,
  TopUp,
} from "./ports";

/**
 * 每笔 PaymentIntent 的已退金额口径（#2129，#1996 拆 4/6）。退款派发的
 * 原路径封顶、getJobFundingSources 的 refunded（InMemory 与 PG）共用这一
 * 份；PG 那边按同一口径查出数据后也调这里，靠契约测试对齐。
 *
 * 已退 = 落库记录（gateway_refunds 与 gateway_refund_parts 的金额合计），
 * 再按 gateway_refund_events 调整，结果下限 0：
 * - 加上网关外退款：origin 为 external、状态不是 failed / canceled、退款号
 *   也不是任何落库记录的 reference 的事件。#2093 手工登记过的网关外退款
 *   已经在 gateway_refunds 里（reference 就是退款号），同一笔钱只计一次。
 * - 减去失败的落库退款：状态为 failed / canceled、退款号是落库记录
 *   reference 的事件——平台发起或已登记的退款后来失败了，钱回到了
 *   PaymentIntent 上。落库记录本身不删，派发规则照旧按它跳过那条分录
 *   （人的决定：refund.failed 回扣、不自动重新派发）。
 * - 已作废的落库退款（gateway_refunds.voided_at 非空，#2342）不算落库
 *   记录：金额不计入，退款号也不在 isRecordedReference 的集合里，它的
 *   failed 事件既不加也不减；分录回到待派发，重新派发写出的新行照常计入。
 *
 * origin 为 platform、状态正常的事件一律不计：它的钱已经在落库记录里；
 * webhook 可能比 recordGatewayRefund 先到，按 origin 判断就不会重复计。
 * 没落库的 platform 失败事件也不减（本来就没计入）。
 *
 * isRecordedReference 由调用方给：派发规则与 InMemory 从读出来的落库记录
 * 收集 reference 集合，PG 在查事件的同一条 SQL 里用 EXISTS 判断。
 */
export function refundedByIntent(
  recorded: Iterable<{ paymentIntentId: string; amount: Cents }>,
  events: Iterable<
    Pick<
      GatewayRefundEventRecord,
      "refundId" | "paymentIntentId" | "amount" | "origin" | "status"
    >
  >,
  isRecordedReference: (refundId: string) => boolean,
): Map<string, Cents> {
  const totals = new Map<string, Cents>();
  const add = (paymentIntentId: string, amount: Cents) => {
    totals.set(paymentIntentId, (totals.get(paymentIntentId) ?? 0) + amount);
  };
  for (const record of recorded) {
    add(record.paymentIntentId, record.amount);
  }
  for (const event of events) {
    const failed = event.status === "failed" || event.status === "canceled";
    const isRecorded = isRecordedReference(event.refundId);
    if (failed && isRecorded) {
      add(event.paymentIntentId, -event.amount);
    } else if (!failed && !isRecorded && event.origin === "external") {
      add(event.paymentIntentId, event.amount);
    }
  }
  for (const [paymentIntentId, amount] of totals) {
    if (amount < 0) {
      totals.set(paymentIntentId, 0);
    }
  }
  return totals;
}

/**
 * 差额可被抵扣的网关外退回额度（#3717，#3656 拆 2）：按 PaymentIntent
 * 汇总 origin = "external"、status = "succeeded"、退款号不在落库记录
 * reference 集合里的退款事件（纯函数）。口径同
 * app/operator/job-ledger.ts 的 externalRefundsByIntent（发单方详情页
 * 的「已在 Stripe 直接退回」），core 不 import operator，两处各自实现、
 * 靠测试对齐。财务登记过的网关外退款（registerExternalRefund）已经在
 * gateway_refunds / gateway_refund_parts 里（reference 就是退款号），
 * 同一笔钱只算一次，所以退款号出现在落库记录里的事件不进额度。
 * pending / requires_action 的不算：钱还没确认退回到 PaymentIntent 上，
 * 吸收不了差额（这部分先计入 refundedByIntent 的封顶，等确认后才有额度）。
 */
export function succeededExternalByIntent(
  events: readonly GatewayRefundEventRecord[],
  recordedReferences: ReadonlySet<string>,
): Map<string, Cents> {
  const byIntent = new Map<string, Cents>();
  for (const event of events) {
    if (
      event.origin !== "external" ||
      event.status !== "succeeded" ||
      recordedReferences.has(event.refundId)
    ) {
      continue;
    }
    byIntent.set(
      event.paymentIntentId,
      (byIntent.get(event.paymentIntentId) ?? 0) + event.amount,
    );
  }
  return byIntent;
}

/** 还在途的退款状态：钱还没确认退回到 PaymentIntent 上。 */
export function isPendingStatus(status: GatewayRefundStatus | undefined): boolean {
  return status === "pending" || status === "requires_action";
}

/** 落库退款（gateway_refunds）与拆分（gateway_refund_parts）参与判断共有的字段。 */
type RefundStatusRecord = Pick<
  GatewayRefundRecord,
  "paymentIntentId" | "amount" | "reference" | "gatewayStatus"
>;

/**
 * 一笔 Top-up 的 PaymentIntent 上「已确认」的已退合计（#3947，#3941 拆
 * 3/3，纯函数）：退款 webhook 给补付标 refunded 前的口径，最坏只能漏标、
 * 不能多标。不能拿 refundedByIntent 的已退来比：它把在途的也算了进去，
 * 同一笔 PI 上别的退款还 pending 时，后一笔确认的事件会提前把补付标成
 * refunded。口径和派发侧 markTopUpIfFullyRefunded 的「已到账」一致
 * （#3981：拆分状态为空算在途，两边同一条）：
 * - 落库退款（gateway_refunds）里 paymentIntentId 是这笔 PI 的：网关状态
 *   为空或 succeeded 的金额计入 settled；pending / requires_action 不计金
 *   额、hasUnsettled 为 true；failed / canceled 不计。落库退款的状态为空
 *   照旧算已到账——「状态为空算在途」的决定（#3981）只针对拆分：原路径
 *   的退款不退 Top-up 的 PI，派发两步写之间的窗口只出在拆分上。
 * - 拆分（gateway_refund_parts，带事件的最新状态）里 paymentIntentId 是
 *   这笔 PI 的：只有 succeeded 的金额计入 settled；pending /
 *   requires_action 不计金额、hasUnsettled 为 true；failed / canceled 不
 *   计。状态为空＝这个 reference 还没有任何网关退款事件（两个适配器都
 *   是 LEFT JOIN gateway_refund_events，没有事件行就不带 gatewayStatus）
 *   ＝按在途算（#3981）：派发先写 part、后写 pending 事件，两步之间（或
 *   事件写入失败后，只打日志）状态就是空的，算已确认会让同一 PI 上另一
 *   笔的 succeeded 事件提前标（多标）。代价：同步成功、Stripe 的
 *   refund.created 还没落库的 part 也算在途，只会漏标，由之后到达的事
 *   件补标；重放核对落的占位 reference（reconciled:<PI>，见
 *   refund-dispatch 的 reconcileAlreadyCompleted）永远没有事件，一直算
 *   在途；没有事件的历史数据由 #3952 的 runbook SQL 兜底补标。
 * - 网关外退款事件：succeeded 的按 succeededExternalByIntent 计入，退款
 *   号已是落库 reference 的（财务登记过）不重复计——所以 reference 集合
 *   收该 Job 全部落库记录的 reference、不筛状态；退款号没登记、还在
 *   pending / requires_action 的事件也算在途（hasUnsettled）。
 * 别的 PI 上的记录和事件不看。调用方在 !hasUnsettled 且 settled 不小于
 * Top-up 实收（amount + fee + paymentFee）时才标。
 *
 * 读不到作废行（两个适配器都不返回）；platform 事件比落库记录先到时，
 * 这笔退款哪边都不计，只会漏标，可接受。
 */
export function settledTopUpRefund(
  paymentIntentId: string,
  refunds: readonly RefundStatusRecord[],
  parts: readonly RefundStatusRecord[],
  externalEvents: readonly GatewayRefundEventRecord[],
): { hasUnsettled: boolean; settled: Cents } {
  const recordedReferences = new Set<string>();
  // 这批落库记录里挂这笔 PI 的：已确认的金额，以及有没有在途的。状态为
  // 空的怎么归类见上面两类各自的口径
  const confirmedOf = (
    records: readonly RefundStatusRecord[],
    noEventIsUnsettled: boolean,
  ): { hasUnsettled: boolean; settled: Cents } => {
    let hasUnsettled = false;
    let settled: Cents = 0;
    for (const record of records) {
      recordedReferences.add(record.reference);
      if (record.paymentIntentId !== paymentIntentId) {
        continue;
      }
      if (record.gatewayStatus === undefined) {
        if (noEventIsUnsettled) {
          hasUnsettled = true;
        } else {
          settled += record.amount;
        }
      } else if (isPendingStatus(record.gatewayStatus)) {
        hasUnsettled = true;
      } else if (record.gatewayStatus === "succeeded") {
        settled += record.amount;
      }
    }
    return { hasUnsettled, settled };
  };
  const fromRefunds = confirmedOf(refunds, false);
  const fromParts = confirmedOf(parts, true);
  let hasUnsettled = fromRefunds.hasUnsettled || fromParts.hasUnsettled;
  let settled = fromRefunds.settled + fromParts.settled;
  for (const event of externalEvents) {
    // 最后一个条件只是防重，不是另一条口径：已登记的网关外事件就是那条
    // 落库记录 JOIN 出来的同一事件，它 pending 时上面的记录循环已经置了
    // hasUnsettled；只有退款号相同、PI 对不上的脏数据才轮得到它区分
    if (
      event.paymentIntentId === paymentIntentId &&
      event.origin === "external" &&
      isPendingStatus(event.status) &&
      !recordedReferences.has(event.refundId)
    ) {
      hasUnsettled = true;
    }
  }
  const externalSettled =
    succeededExternalByIntent(externalEvents, recordedReferences).get(
      paymentIntentId,
    ) ?? 0;
  return { hasUnsettled, settled: settled + externalSettled };
}

/**
 * Top-up 算「已生效资金来源」时认可的状态（#3779，VAR-015）：applied，
 * 以及生效后退满标成的 refunded——钱是从这笔 PI 收的、也从它退，已退
 * 金额记在同一个 PI 上，它仍是一个来源（可退余额相应减少）。状态单独
 * 不够：未生效就整笔退回的 refunded 也是 refunded，靠 applied_at 为空
 * 排除（见 isEffectiveTopUp）。PG 的 SQL 从这里读状态集合
 * （postgres-repository 的 effectiveTopUpSql），InMemory 用
 * isEffectiveTopUp，靠契约测试对齐。
 */
export const EFFECTIVE_TOP_UP_STATUSES = ["applied", "refunded"] as const;

/**
 * 一笔 Top-up 是否已生效、算不算资金来源（#3779）：applied_at 不为空，
 * 且状态是 applied 或 refunded（生效后退满）。getJobFundingSources 的
 * Top-up 来源、listRegistrableRefundEntries 的原路径 / 拆分路径判断共用
 * 这个口径；生效时间一律读 appliedAt，不读 updatedAt——退满标成
 * refunded 时 updatedAt 被改成当前时间，按它排序 / 比较会让来源「变新」。
 * 没生效过的行（pending、生效前就 void、未生效就整笔退回的 refunded）
 * 返回 false。
 */
export function isEffectiveTopUp(
  topUp: Pick<TopUp, "status" | "appliedAt">,
): topUp is Pick<TopUp, "status" | "appliedAt"> & { appliedAt: Date } {
  return (
    topUp.appliedAt !== undefined &&
    EFFECTIVE_TOP_UP_STATUSES.some((status) => status === topUp.status)
  );
}
