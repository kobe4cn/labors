/**
 * 发单方详情页质保区块的 Guarantee 赔付读侧（#3038，Guarantee 原路退回
 * 2/4）：把本 Job 的 Guarantee 赔付分录对回 Claim，给出页面要显示的
 * 金额与退款状态。派发侧的识别口径在 app/core/guarantee-refund.ts
 * （#3037），本模块只读，不碰派发、不碰 ADR 0004 的边界。
 *
 * 分录对回 Claim 按 memo 精确匹配 claimId（新格式），或按
 * 「前缀 + claimId + LEGACY_OPERATOR_MARKER」识别 #3035 之前的存量分录
 * ——claim id 之间有前缀碰撞（c1 / c10），不能只用 startsWith claimId；
 * 精确匹配与带 marker 的前缀都自带边界，碰撞分不出歧义。from /
 * to 还要分别是 GUARANTEE、REQUESTER: 开头，把同时写入的
 * RECOVERY:<w> → GUARANTEE 的 Recovery 分录排除掉。
 *
 * 状态口径与退款卡一致（#2946、#2975 方案 A：refundLineDisplay 已把
 * pending / requires_action / failed / canceled 归入「还没退」）：
 * - 新格式分录：网关退款确认 succeeded 才是 refunded；pending、没退成、
 *   派发器还没跑（没有网关记录）都是 processing；
 * - 财务已登记线下转账（#3059，guarantee_offline_transfers，只发生在
 *   failed / canceled 之后）是 offlineTransferred，优先于失败记录推出
 *   的 processing；
 * - 差额记录（shortfall）是运营侧终态，页面只有两态文案，也按
 *   processing 显示（#2975 方案 A 的口径）；
 * - 存量分录（isDispatchableGuaranteePayout 为 false）没有网关退款
 *   记录，只显示金额，status 是 null（登记不改变存量分录）。
 */
import type { Cents } from "../core/money";
import {
  GUARANTEE_PAYOUT_MEMO_PREFIX,
  isDispatchableGuaranteePayout,
  LEGACY_OPERATOR_MARKER,
} from "../core/guarantee-refund";
import type { LedgerEntry } from "../core/ledger";
import type {
  GatewayRefundRecord,
  GatewayRefundShortfallRecord,
  GuaranteeOfflineTransfer,
} from "../core/ports/ledger";
import type { WarrantyClaim } from "../core/warranty-claim";

import { refundLineDisplay } from "./refund-status";

/** 质保区块 guaranteed 行下发的 Guarantee 赔付（#3038）：status 四态
 *  ——refunded 已退回原支付方式；offlineTransferred 已通过线下转账退回
 *  （#3059，财务已登记）；processing 退款处理中（含 pending / failed /
 *  作废待重派，#2975 方案 A）；null 是 #3035 之前的存量分录，只显示
 *  金额不显示状态。 */
export interface GuaranteeRefundView {
  readonly amountCents: Cents;
  readonly status: "refunded" | "offlineTransferred" | "processing" | null;
}

/** 本 Job 的网关结果（listGatewayRefundOutcomes 的返回；parts 不进
 *  Guarantee 赔付——赔付分录不按资金来源拆退，全额一笔）。 */
export interface GuaranteeRefundOutcomes {
  readonly refunds: readonly GatewayRefundRecord[];
  readonly shortfalls: readonly GatewayRefundShortfallRecord[];
}

/** 状态合并的优先级：processing > offlineTransferred > refunded > null
 *  （一张 Claim 多条分录时，仍有在处理的就按处理中显示）。 */
function statusRank(status: GuaranteeRefundView["status"]): number {
  if (status === "processing") {
    return 3;
  }
  if (status === "offlineTransferred") {
    return 2;
  }
  return status === "refunded" ? 1 : 0;
}

/** 一条分录的退款状态（存量分录是 null）。除详情页的
 *  guaranteeRefundsOf 外，Operator 对账页也按它分列（#3403，core 的
 *  reconcile 不 import requester，由路由批量查好 outcomes / transfers
 *  后在这里绑定），两处口径必须同源，不要在对账页另写一套。 */
export function guaranteePayoutStatusOf(
  entry: LedgerEntry,
  outcomes: GuaranteeRefundOutcomes,
  transfers: readonly Pick<GuaranteeOfflineTransfer, "ledgerEntryId">[],
): GuaranteeRefundView["status"] {
  if (!isDispatchableGuaranteePayout(entry)) {
    return null;
  }
  // 财务已登记线下转账（#3059，每条分录最多一笔，UNIQUE）：直接按已
  // 线下转账显示，不再看退款记录——登记后 listGatewayRefundOutcomes
  // 仍会返回原 failed 记录，不能让它把状态压回「处理中」。
  if (transfers.some((transfer) => transfer.ledgerEntryId === entry.id)) {
    return "offlineTransferred";
  }
  // 一条分录最多一条未作废的退款记录、一条差额记录（#2342、#1036）；
  // 作废的读侧已过滤，重派写的是新记录，find 取到的就是当前那条。
  const refund = outcomes.refunds.find(
    (record) => record.ledgerEntryId === entry.id,
  );
  const shortfall = outcomes.shortfalls.find(
    (record) => record.ledgerEntryId === entry.id,
  );
  const display = refundLineDisplay(entry.amount, refund, shortfall);
  return display.processingCents > 0 || display.notAutoRefundedCents > 0
    ? "processing"
    : "refunded";
}

/** 分录 memo 是否对回这张 Claim：新格式精确相等，或存量格式带
 *  「 by operator 」前缀（marker 自带边界，c1 / c10 不碰撞）。 */
function memoMatchesClaim(memo: string, claimId: string): boolean {
  const payoutMemo = GUARANTEE_PAYOUT_MEMO_PREFIX + claimId;
  return (
    memo === payoutMemo ||
    memo.startsWith(payoutMemo + LEGACY_OPERATOR_MARKER)
  );
}

/**
 * 把 Guarantee 赔付分录对回这批 Claim（#3038），返回每张 Claim 的
 * 金额与退款状态；没有对上分录的 Claim 不进 Map（页面兜底用原状态
 * 文案）。ledger 是全表分录（access.ledger，调用方不再查库），这里按
 * 分录自己的 jobId 过滤，别的 Job 的不串。transfers 是本 Job 的线下转账
 * 登记（#3059，调用方按 ledgerEntryId 关联，每条分录最多一笔；只带
 * ledgerEntryId 进来，银行参考号等内部字样不进视图）。一张 Claim 理论
 * 上只有一条赔付分录；出现多条时金额求和、状态按
 * processing > offlineTransferred > refunded > null 取最靠后的（仍有
 * 在处理的就按处理中显示）。
 */
export function guaranteeRefundsOf(
  claims: readonly Pick<WarrantyClaim, "id" | "jobId">[],
  ledger: readonly LedgerEntry[],
  outcomes: GuaranteeRefundOutcomes,
  transfers: readonly Pick<GuaranteeOfflineTransfer, "ledgerEntryId">[],
): Map<string, GuaranteeRefundView> {
  const result = new Map<string, GuaranteeRefundView>();
  if (claims.length === 0) {
    return result;
  }
  const claimsByJob = new Map<string, Pick<WarrantyClaim, "id" | "jobId">[]>();
  for (const claim of claims) {
    const list = claimsByJob.get(claim.jobId) ?? [];
    list.push(claim);
    claimsByJob.set(claim.jobId, list);
  }
  for (const entry of ledger) {
    if (entry.jobId === undefined) {
      continue;
    }
    const jobClaims = claimsByJob.get(entry.jobId);
    if (jobClaims === undefined) {
      continue;
    }
    // 只看 GUARANTEE 出、进 REQUESTER 的分录：RECOVERY:<w> → GUARANTEE
    // 的 Recovery 分录 memo 里也带 claimId，但方向不对，不算赔付。
    if (entry.from !== "GUARANTEE" || !entry.to.startsWith("REQUESTER:")) {
      continue;
    }
    for (const claim of jobClaims) {
      if (!memoMatchesClaim(entry.memo, claim.id)) {
        continue;
      }
      const existing = result.get(claim.id);
      const status = guaranteePayoutStatusOf(entry, outcomes, transfers);
      result.set(claim.id, {
        amountCents: (existing?.amountCents ?? 0) + entry.amount,
        status:
          existing === undefined || statusRank(status) > statusRank(existing.status)
            ? status
            : existing.status,
      });
    }
  }
  return result;
}
