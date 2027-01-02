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

/** settledTopUpRefund 的结果：两种「在途」分开给，标记和撤回各按自己的口径取用。 */
export type SettledTopUpRefund = {
  /** 同一 PI 上还有 pending / requires_action 的：落库退款、拆分、没登记的网关外事件。 */
  hasPending: boolean;
  /** 同一 PI 上还有没有任何网关退款事件的拆分（状态为空，#3981）。 */
  hasPartWithoutEvent: boolean;
  /** 已确认的已退合计：不含 pending / requires_action 的，也不含没有事件的拆分。 */
  settled: Cents;
  /** 没有事件的拆分的金额合计：撤回那一侧把它当作已到账，加进 settled 再比。 */
  partWithoutEventAmount: Cents;
};

/**
 * 一笔 Top-up 的 PaymentIntent 上「已确认」的已退合计（#3947，#3941 拆
 * 3/3，纯函数）：退款 webhook 给补付标 refunded 前的口径，标记那一侧最
 * 坏只能漏标、不能多标。不能拿 refundedByIntent 的已退来比：它把在途的
 * 也算了进去，同一笔 PI 上别的退款还 pending 时，后一笔确认的事件会提
 * 前把补付标成 refunded。口径和派发侧 markTopUpIfFullyRefunded 的「已到
 * 账」一致（#3981：拆分状态为空算在途，两边同一条；派发只标不撤）：
 * - 落库退款（gateway_refunds）里 paymentIntentId 是这笔 PI 的：网关状态
 *   为空或 succeeded 的金额计入 settled；pending / requires_action 不计金
 *   额、hasPending 为 true；failed / canceled 不计。落库退款的状态为空
 *   照旧算已到账——「状态为空算在途」的决定（#3981）只针对拆分：原路径
 *   的退款不退 Top-up 的 PI，派发两步写之间的窗口只出在拆分上。
 * - 拆分（gateway_refund_parts，带事件的最新状态）里 paymentIntentId 是
 *   这笔 PI 的：只有 succeeded 的金额计入 settled；pending /
 *   requires_action 不计金额、hasPending 为 true；failed / canceled 不
 *   计。状态为空＝这个 reference 还没有任何网关退款事件（两个适配器都
 *   是 LEFT JOIN gateway_refund_events，没有事件行就不带 gatewayStatus）
 *   时金额不计入 settled：hasPartWithoutEvent 为 true，金额合计单独给
 *   partWithoutEventAmount（#3981）。作废的 part 读不到，不在这里。
 * - 网关外退款事件：succeeded 的按 succeededExternalByIntent 计入，退款
 *   号已是落库 reference 的（财务登记过）不重复计——所以 reference 集合
 *   收该 Job 全部落库记录的 reference、不筛状态；退款号没登记、还在
 *   pending / requires_action 的事件也算在途（hasPending）。
 * 别的 PI 上的记录和事件不看。
 *
 * 两种在途分开返回，因为标记和撤回对「没有事件的拆分」的取法不一样
 * （#3981 打回：撤回不能取标记条件的反）：
 * - 标记（markRefundedTopUp、派发侧）：hasPending 或 hasPartWithoutEvent
 *   任一为真，或 settled 小于 Top-up 实收（amount + fee + paymentFee），
 *   都不标。多拦的代价只是漏标：同步成功、refund.created 还没落库的
 *   part 也会拦住，由之后到达的事件（或之后的派发轮）补标；重放核对落
 *   的占位 reference（reconciled:<PI>，见 refund-dispatch 的
 *   reconcileAlreadyCompleted）永远没有事件，那个 PI 一直不标；没有事件
 *   的历史数据由 #3952 的 runbook SQL 兜底补标。
 * - 撤回（unmarkRefundedTopUp）：只有 hasPending 算在途，没有事件的拆
 *   分按已到账计（settled + partWithoutEventAmount 不小于实收就不撤
 *   回）。原因见那里的注释：错撤回会多退。
 *
 * 读不到作废行（两个适配器都不返回）；platform 事件比落库记录先到时，
 * 这笔退款哪边都不计，标记只会漏标，可接受。
 */
export function settledTopUpRefund(
  paymentIntentId: string,
  refunds: readonly RefundStatusRecord[],
  parts: readonly RefundStatusRecord[],
  externalEvents: readonly GatewayRefundEventRecord[],
): SettledTopUpRefund {
  const recordedReferences = new Set<string>();
  // 这批落库记录里挂这笔 PI 的：已确认的金额，以及两种在途各有没有。状态
  // 为空的怎么归类见上面两类各自的口径——落库退款算已到账，拆分单独报出
  const confirmedOf = (
    records: readonly RefundStatusRecord[],
    withoutEventIsArrived: boolean,
  ): SettledTopUpRefund => {
    const outcome: SettledTopUpRefund = {
      hasPending: false,
      hasPartWithoutEvent: false,
      settled: 0,
      partWithoutEventAmount: 0,
    };
    for (const record of records) {
      recordedReferences.add(record.reference);
      if (record.paymentIntentId !== paymentIntentId) {
        continue;
      }
      if (record.gatewayStatus === undefined) {
        if (withoutEventIsArrived) {
          outcome.settled += record.amount;
        } else {
          outcome.hasPartWithoutEvent = true;
          outcome.partWithoutEventAmount += record.amount;
        }
      } else if (isPendingStatus(record.gatewayStatus)) {
        outcome.hasPending = true;
      } else if (record.gatewayStatus === "succeeded") {
        outcome.settled += record.amount;
      }
    }
    return outcome;
  };
  const fromRefunds = confirmedOf(refunds, true);
  const fromParts = confirmedOf(parts, false);
  let hasPending = fromRefunds.hasPending || fromParts.hasPending;
  let settled = fromRefunds.settled + fromParts.settled;
  for (const event of externalEvents) {
    // 最后一个条件只是防重，不是另一条口径：已登记的网关外事件就是那条
    // 落库记录 JOIN 出来的同一事件，它 pending 时上面的记录循环已经置了
    // hasPending；只有退款号相同、PI 对不上的脏数据才轮得到它区分
    if (
      event.paymentIntentId === paymentIntentId &&
      event.origin === "external" &&
      isPendingStatus(event.status) &&
      !recordedReferences.has(event.refundId)
    ) {
      hasPending = true;
    }
  }
  const externalSettled =
    succeededExternalByIntent(externalEvents, recordedReferences).get(
      paymentIntentId,
    ) ?? 0;
  return {
    hasPending,
    hasPartWithoutEvent: fromParts.hasPartWithoutEvent,
    settled: settled + externalSettled,
    partWithoutEventAmount: fromParts.partWithoutEventAmount,
  };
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
