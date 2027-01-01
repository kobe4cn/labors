// 网关外退款抵扣差额（#3127，REF-036）：取消前有人在 Stripe 后台对该
// 单的 PaymentIntent 做了退款（gateway_refund_events.origin =
// "external"，不挂在任何退款分录上），取消后退款派发按 PI 可退余额封
// 顶、只退了剩下的部分，其余写成差额记录——发单方实际已全额拿回，详情
// 页却把抵扣不到的部分显示成「不会自动退回」，与运营 Totals 的已退合
// 计对不上。方案 A（用户 2026-12-27 拍板）：按退款卡行序（Job price →
// Service Fee → Payment Fee）把各行差额用该行差额分录 PI 上的网关外
// 退款抵扣成「已退」，抵扣后仍剩的才显示「不会自动退回」，这样发单方
// 看到的已退合计与 Stripe 实际到账一致。
// 约束（webhook 可能被伪造或金额偏大）：调用方只传 succeeded 的事件、
// 已登记过的不传（见 requester.jobs.$jobId loader）；这里每行封顶到本
// 行差额、额度多出的部分丢掉。refund-status.ts 不改：
// refundLineDisplay 仍按分录自身的网关结果拆，抵扣只发生在下发前的
// 这一步（退款卡、Grab 后取消卡、放弃提示三处共用，#3127/#3187）。
// 几张卡同时有差额时（#3883，#3882 审核发现）：开始前放弃退回的
// Variation 卡原先不参与抵扣，与运营账本页（app/operator/job-ledger.ts）
// 对不上。现在各卡的行合在一起交给 offsetExternalRefundsInLedgerOrder，
// 按账本分录先后抵扣——两侧同一份排序规则，同一笔网关外退款落在同一
// 条分录上。
import type { LedgerEntry } from "../core/ledger";
import type { Cents } from "../core/money";
import type { RefundLineDisplay } from "./refund-status";

/** 抵扣前的一行：分录的三格网关结果 + 该行配对的差额分录上的
 * PaymentIntent（按 ledgerEntryId 配对，同 refundLineOf 的口径；没有
 * 差额记录或分录 id 未知时为 null，行原样返回）。 */
export interface RefundLineWithIntent {
  readonly display: RefundLineDisplay;
  readonly paymentIntentId: string | null;
}

/**
 * 按传入顺序逐行抵扣：每行从该行 PI 的剩余额度里扣
 * min(剩余额度, notAutoRefundedCents)，扣掉的加进 refundedCents，
 * processingCents 不动（三格之和不变）；没有差额的行、PI 为 null 的
 * 行不消耗额度。不改调用方的 Map。
 */
export function offsetExternalRefunds(
  lines: readonly RefundLineWithIntent[],
  externalByIntent: ReadonlyMap<string, Cents>,
): RefundLineDisplay[] {
  const remaining = new Map(externalByIntent);
  return lines.map(({ display, paymentIntentId }) => {
    const shortfallCents = display.notAutoRefundedCents;
    if (shortfallCents <= 0 || paymentIntentId === null) {
      return display;
    }
    const available = remaining.get(paymentIntentId) ?? 0;
    const offset = Math.min(available, shortfallCents);
    if (offset <= 0) {
      return display;
    }
    remaining.set(paymentIntentId, available - offset);
    return {
      refundedCents: display.refundedCents + offset,
      processingCents: display.processingCents,
      notAutoRefundedCents: shortfallCents - offset,
    };
  });
}

/** 带分录 id 的抵扣行（#3883）：ledgerEntryId 是这条行的退款分录
 *（refundLineOf 配对网关记录用的同一个 id），offsetExternalRefundsInLedgerOrder
 * 拿它在账本里找先后位置。没有分录的行（undefined）配不到差额记录、PI
 * 为 null，本来就不消耗额度。 */
export interface LedgerOrderedRefundLine extends RefundLineWithIntent {
  readonly ledgerEntryId: string | undefined;
}

/** 一条分录在账本里的先后位置：先比时刻，同刻比写入顺序。 */
interface LedgerPosition {
  readonly atMs: number;
  readonly seq: number;
}

/** 有位置的排前面；都没有位置（没有分录 id、或账本里找不到）时保持
 * 入参先后。 */
function compareLedgerPositions(
  a: LedgerPosition | null,
  b: LedgerPosition | null,
): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.atMs - b.atMs || a.seq - b.seq;
}

/**
 * 各张退款卡的抵扣行按账本分录先后抵扣一次，结果按入参原顺序返回
 *（#3883）：排序规则与运营账本页相同——分录时刻正序，同刻按写入先后
 *（ledger 数组下标；Repository 按 seq 返回，FakeClock 下不同动作写的
 * 分录常常同一时刻，只比 at 分不出先后）。同一 PI 的额度因此只够补
 * 一处时，两侧都抵给同一条分录。不改调用方的 Map 和入参数组。
 */
export function offsetExternalRefundsInLedgerOrder(
  lines: readonly LedgerOrderedRefundLine[],
  ledger: readonly Pick<LedgerEntry, "id" | "at">[],
  externalByIntent: ReadonlyMap<string, Cents>,
): RefundLineDisplay[] {
  const positionOf = new Map<string, LedgerPosition>();
  ledger.forEach((entry, seq) => {
    positionOf.set(entry.id, { atMs: entry.at.getTime(), seq });
  });
  const ordered = lines
    .map((line, index) => ({
      index,
      line,
      position:
        line.ledgerEntryId === undefined
          ? null
          : (positionOf.get(line.ledgerEntryId) ?? null),
    }))
    .sort(
      (a, b) => compareLedgerPositions(a.position, b.position) || a.index - b.index,
    );
  const displays = offsetExternalRefunds(
    ordered.map(({ line }) => line),
    externalByIntent,
  );
  const result = new Array<RefundLineDisplay>(lines.length);
  ordered.forEach(({ index }, i) => {
    result[index] = displays[i];
  });
  return result;
}
