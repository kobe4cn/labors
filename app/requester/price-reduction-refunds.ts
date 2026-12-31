// Grab 前降价的退款行（#3702，REF-007/REF-051）：Requester 在 Grab 前
// 降价时同一事务里立即退差价，写的两条分录（app/core/marketplace/jobs.ts
// 的 changeJobPrice）与取消 / 过期的整单退款 memo 相同（"Refund Secured
// Amount" / "Refund Service Fee"）。详情页的退款卡只取每种 memo 的最后
// 一条（cancel-settlement.ts 的 refundCardAmounts），降价的那几条永远
// 覆盖不到——这里按分录 id 排除已用的、剩下的按 at 分组，供详情页把
// 每次降价列成一组（Job 价格与 Service Fee 两行，支付手续费降价不退，
// ADR 0033 §6）。
import type { LedgerEntry } from "../core/ledger";
import type { RefundCardLine } from "./cancel-settlement";

/** 一次降价退的一组：at 是降价时刻（两条分录用同一个 now 写），某项
 *  差额为 0 时写侧不写分录（marketplace/jobs.ts 的约定），对应行是
 *  null、页面不显示该行。 */
export interface PriceReductionRefundGroup {
  readonly at: Date;
  readonly jobPrice: RefundCardLine | null;
  readonly serviceFee: RefundCardLine | null;
}

/**
 * 本 Job 账本里降价退的差价：只取本 Job、memo 精确等于 "Refund Secured
 * Amount" / "Refund Service Fee" 且 id 不在 excludedIds 的分录（取消 /
 * 过期 / No-show 的整单退款同 memo，调用方把 refundCardAmounts 各行指
 * 到的分录 id 传进来），按分录 at 分组（每次降价用同一个 now 写两条，
 * at 可能读回字符串，统一过 new Date 再比），组按 at 升序；同一时刻同
 * memo 出现多条时取最后一条（口径同 abandonmentVariationRefundGroups）。
 *
 * dropLatestGroup：开工后放弃而过期的单 refundCardAmounts 返回 null、
 * 过期写的整单退款分录没有 id 可排除，会把最晚的一组冒充成降价行——
 * 调用方在这种单（expired 且 abandonedAfterStart）传 true，丢弃最晚的
 * at 组（就是过期整单退的那组）。
 */
export function priceReductionRefundGroups(
  jobId: string,
  ledger: readonly LedgerEntry[],
  excludedIds: ReadonlySet<string>,
  dropLatestGroup = false,
): PriceReductionRefundGroup[] {
  const memoByLine = [
    { memo: "Refund Secured Amount", line: "jobPrice" as const },
    { memo: "Refund Service Fee", line: "serviceFee" as const },
  ];
  const entriesByAt = new Map<
    number,
    Partial<Record<"jobPrice" | "serviceFee", LedgerEntry>>
  >();
  for (const candidate of ledger) {
    if (candidate.jobId !== jobId || excludedIds.has(candidate.id)) {
      continue;
    }
    const line = memoByLine.find(({ memo }) => candidate.memo === memo)?.line;
    if (line === undefined) {
      continue;
    }
    const at = new Date(candidate.at).getTime();
    const group = entriesByAt.get(at) ?? {};
    group[line] = candidate;
    entriesByAt.set(at, group);
  }
  const groups = [...entriesByAt.entries()]
    .sort(([a], [b]) => a - b)
    .map(([at, lines]) => {
      const toLine = (entry: LedgerEntry | undefined): RefundCardLine | null =>
        entry === undefined
          ? null
          : { cents: entry.amount, ledgerEntryId: entry.id };
      return {
        at: new Date(at),
        jobPrice: toLine(lines.jobPrice),
        serviceFee: toLine(lines.serviceFee),
      };
    });
  return dropLatestGroup && groups.length > 0
    ? groups.slice(0, -1)
    : groups;
}
