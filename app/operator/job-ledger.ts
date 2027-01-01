// Job 资金流水页（#2822，只读）的口径：把一个 Job 的账本分录整理成
// 时间正序的列表行（类型、金额、资金方向），并附两类状态：
// - 退款分录（to=REQUESTER 且 from=SECURED/FEE/PAYMENT_FEE，或新格式
//   Guarantee 赔付 #3037；与退款派发的纳入口径一致，
//   app/core/refund-dispatch.ts）附网关退款状态：已退 /
//   待派发 / 已派发等待网关（REF-050） / 差额 / 网关外登记 / 退款失败 /
//   已线下转账退回。金额直接调
//   Requester 退款状态页的 refundLineDisplay（app/requester/refund-status.ts），
//   本模块只判断状态；差额是终态，不再自动派发。failed / canceled 的网关
//   退款（原路径或拆分 part，未作废）运营侧单独显示「退款失败」（#2999，
//   不沿用发单方的「处理中」口径），金额不计入已退 / 待派发，作废后回到
//   待派发。拆分路径（有 Top-up 的单，#2042）已退只算已结分笔
//   （isSettledRefundPart，与发单方详情页同一口径，#3498），pending /
//   requires_action 的分笔金额进待派发。网关外登记：退款号出现在
//   origin=external 的网关事件里（外部
//   回调），覆盖已退状态。已线下转账退回：分录上有 Guarantee 线下转账
//   登记（guarantee_offline_transfers，#3058）时，失败金额视为已退——
//   整段挪进 offlineTransferCents（行内显示登记金额，失败上下文靠它
//   保留），不再进失败合计。
// - 付 Worker 的分录（to=PAYABLE:<workerId>）附 Payout 信息：批次序号 +
//   待转账 / 已转账 / 失败；还没进任何批次显示「待打款」。同一分录可能
//   先失败又重进新批次，按最靠前的状态（paid > pending > failed）、并列
//   取最新批次。已知限制：#1307 之前的老批次（明细在 jsonb lines、没有
//   批次行）看不到批次信息，这类分录显示「待打款」——Guide 的读数清单
//   不含 listPayouts，这里不为此多查一张表。
// 合计按资金方向算（#3427）：收款=发单方实付合计（REQUESTER 进 SECURED/
// FEE/PAYMENT_FEE，即 Job 价格 + 平台服务费 + 支付手续费三项之和，等于
// 该单全部成功 PaymentIntent 之和，#3003），退款只计实际退成功的金额
// （网关已退 + 已登记线下转账；LEDG-005），退款分录总额的其余部分按
// 状态单列——待派发（仅未派发）、已派发等待 Stripe（REF-050）、差额
// （终态）、退款失败，已退 + 待派发 + 已派发 + 差额 + 失败 = 退款分录
// 总额；付 Worker=进 PAYABLE；平台服务费、支付手续费
// 按净额算（进账减去退回发单方的部分，全额退回后净额为 0）。方向口径
// 天然与分录加总一致（验收标准 1）；类型只影响文案，不影响合计。
// 账户只下发种类（ledgerAccountKind），不带 id：页面和 .data 都不能出现
// REQUESTER:/PAYABLE: 后面的用户 id（验收标准 2）。
import type { LedgerEntry } from "../core/ledger";
import type { Cents } from "../core/money";
import type {
  GatewayRefundEventRecord,
  GatewayRefundPartRecord,
  GatewayRefundRecord,
  GatewayRefundShortfallRecord,
  GuaranteeOfflineTransfer,
} from "../core/ports/ledger";
import type { WorkerPayoutLine } from "../core/ports/payout";
import type { GatewayRefundStatus } from "../core/ports/payments";
import { isDispatchableGuaranteePayout } from "../core/guarantee-refund";
import {
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "../core/abandonment-variation-refund";
import {
  offsetExternalRefunds,
  type RefundLineWithIntent,
} from "../requester/external-refund-offset";
import {
  isSettledRefundPart,
  refundLineDisplay,
} from "../requester/refund-status";

/** 账户种类：只看前缀，id 不下发；未知前缀归 other。 */
export type LedgerAccountKind =
  | "external"
  | "requester"
  | "secured"
  | "fee"
  | "paymentFee"
  | "payable"
  | "paidout"
  | "payoutPending"
  | "recovery"
  | "guarantee"
  | "writeoff"
  | "other";

/** 类型键：memo → 页面文案键；未知 memo 归 other、原样显示。 */
export type JobLedgerTypeKey =
  | "securedAmount"
  | "serviceFee"
  | "variation"
  | "variationServiceFee"
  | "variationPaymentFee"
  | "paymentFee"
  | "refund"
  | "variationRefund"
  | "variationServiceFeeRefund"
  | "variationPaymentFeeRefund"
  | "callOutFee"
  | "acceptance"
  | "dispute"
  | "topUp"
  | "warrantyRepairFee"
  | "warrantyGuarantee"
  | "warrantyRecovery"
  | "other";

/** 网关退款状态：已退 / 待派发 / 已派发等待网关 / 差额 / 网关外登记 /
 *  已线下转账退回 / 退款失败（#2999）。金额互相说明：分录金额 = 已退 +
 *  处理中（待派发 + 已派发）+ 差额 + 退款失败 + 线下转账退回（差额是
 *  终态时处理中为 0；退款失败的金额不计入已退 / 处理中，未作废时等运营
 *  作废后重新派发；已登记线下转账的 #3058，失败金额挪进
 *  offlineTransferCents、视为已退）。 */
export type JobLedgerRefundStatus = {
  state:
    | "refunded"
    | "awaitingDispatch"
    | "dispatched"
    | "shortfall"
    | "external"
    | "offlineTransfer"
    | "failed";
  refundedCents: Cents;
  /** 还没退到账的金额（待派发 + 已派发），含在分录金额、不含在
   *  refundedCents 里。 */
  processingCents: Cents;
  notAutoRefundedCents: Cents;
  failedCents: Cents;
  /** 已派发到网关、等网关确认的金额（REF-050）：pending /
   *  requires_action 的原路径退款与分笔之和，封顶到 processingCents；
   *  processingCents 里其余部分是还没派发的（含 failed /
   *  canceled 的失败金额被挪走后的余额）。有网关记录但没有 gatewayStatus
   *  不算已派发——没派发过就没有网关回音。 */
  dispatchedCents: Cents;
  /** 已登记线下转账的金额（#3058）：= 登记时该分录 failed / canceled
   *  合计（登记命令口径），失败上下文靠它保留；没有登记为 0。 */
  offlineTransferCents: Cents;
  /** 差额里已被网关外退回事件抵扣的部分（LEDG-022，#3661，展示字段）：
   *  只在 state = shortfall 且抵扣额 > 0 时带；不动 notAutoRefundedCents，
   *  合计里这笔从「Refund shortfall」移进 refundedOutsidePlatformCents
   *  （#3716，与发单方页把它抵扣进「已退」不同，是有意的）。 */
  refundedOutsideGatewayCents?: Cents;
};

/** Payout 状态：没进批次 → awaitingBatch（待打款）；进了批次 → 批次
 *  序号 + 批次行状态（待转账 / 已转账 / 失败）。 */
export type JobLedgerPayoutStatus =
  | { state: "awaitingBatch" }
  | {
      state: "inBatch";
      payoutSeq: number;
      lineStatus: "pending" | "paid" | "failed";
    };

/** 退款行退的是哪一项（#3427）：按来源账户 secured / fee / paymentFee →
 *  Job 价格 / 服务费 / 支付手续费；Guarantee 赔付不属于这三项（见
 *  refundOfKind）。 */
export type JobLedgerRefundOf = "jobPrice" | "serviceFee" | "paymentFee";

/** 页面一行的全部数据。账户只有种类；refund / payout 不适用为 null。 */
export interface JobLedgerRow {
  id: string;
  at: Date;
  typeKey: JobLedgerTypeKey;
  /** typeKey 为 other 时原样保留 memo，其余为 null。 */
  rawMemo: string | null;
  amountCents: Cents;
  fromKind: LedgerAccountKind;
  toKind: LedgerAccountKind;
  /** 退款行退的是哪一项（#3427）：类型列统一显示 Refund，用它标注备注；
   *  只给 typeKey 为 refund 的行；Dispute 等其他类型（即使退 Requester）、
   *  Guarantee 赔付为 null。 */
  refundOf: JobLedgerRefundOf | null;
  /** 价格补付行（#3499）：price_change 的 Top-up 到账生效（confirmTopUp）
   *  写下的三笔收款分录，memo 与首付完全相同，true 时类型列标成补付
   *  「Top-up · …」；首付行为 false，Variation Payment Fee 走自己的
   *  类型键（#3523）。 */
  topUp: boolean;
  refund: JobLedgerRefundStatus | null;
  payout: JobLedgerPayoutStatus | null;
}

/** 底部合计（按资金方向）：平台服务费、支付手续费是收款的分项（已包含
 *  在收款合计里，单列展示，按净额算、为 0 时页面不渲染）；其余口径互
 *  不重叠。退款合计只计实际退成功（#3427），待派发（仅未派发）、已派发
 *  等待 Stripe、差额、退款失败、网关外已退是它的分项（已从退款合计里
 *  排除，单列展示）：已退 + 网关外已退 + 待派发 + 已派发 + 差额 + 失败
 *  = 退款分录总额（差额是抵扣后的余额，#3716）。 */
export interface JobLedgerTotals {
  collectedCents: Cents;
  /** 实际退成功的金额：网关已退 + 已登记线下转账（#3058 登记后计入
   *  这里，#3427）。 */
  refundedCents: Cents;
  /** failed / canceled 的网关退款金额（未作废）；作废后重新派发成功时
   *  回到 refundedCents、这里归 0；登记线下转账后（#3058）同样归 0、
   *  金额计入 refundedCents。 */
  refundFailedCents: Cents;
  /** 未自动退回的差额（终态，#2335）：不会再派发，也不在 refundedCents
   *  里（#3427 单列）。已按下面的网关外已退抵扣后的余额（#3716）。 */
  refundShortfallCents: Cents;
  /** 已在网关外退回的金额（#3716，读时抵扣）：差额里被网关外 succeeded
   *  退款事件抵掉的部分（与行上 refundedOutsideGatewayCents 同源），从
   *  refundShortfallCents 里移到这里单列；没有抵扣时为 0、页面不渲染。 */
  refundedOutsidePlatformCents: Cents;
  /** 还没派发到网关的退款（无网关记录或已派发余额之外的未派发部分）：
   *  派发后先进 refundDispatchedCents、网关确认成功后回到 refundedCents
   *  （#3427 单列，不再计入已退）。 */
  refundProcessingCents: Cents;
  /** 已派发到网关、等网关确认的退款（REF-050）：pending /
   *  requires_action 的金额，refundProcessingCents 里已派发的那部分，
   *  单列展示（两行之和 = 处理中余额）。 */
  refundDispatchedCents: Cents;
  paidToWorkerCents: Cents;
  /** 平台服务费净额：进账减去退回发单方的部分（#3427）；全额退回后为
   *  0，页面不渲染该行。 */
  serviceFeeCents: Cents;
  /** 支付手续费净额：口径同 serviceFeeCents（#3427）。 */
  paymentFeeCents: Cents;
}

/** 网关退款读数：listGatewayRefundOutcomes + listGatewayRefundParts +
 *  listGuaranteeOfflineTransfers 的合并形状（记录按 ledgerEntryId 对到
 *  分录上）。 */
export interface JobLedgerOutcomes {
  refunds: GatewayRefundRecord[];
  shortfalls: GatewayRefundShortfallRecord[];
  parts: GatewayRefundPartRecord[];
  /** 线下转账登记（#3058）：每条分录最多一笔（存储层 UNIQUE），表只
   *  追加、没有作废，不过滤；loader 按 Job 一次查出，不下发给页面。 */
  offlineTransfers: GuaranteeOfflineTransfer[];
}

/** 账户 → 种类：精确账户（EXTERNAL/FEE/GUARANTEE/WRITEOFF）或带 id 的
 *  前缀账户；都不认识归 other。 */
export function ledgerAccountKind(account: string): LedgerAccountKind {
  if (account === "EXTERNAL") return "external";
  if (account === "FEE") return "fee";
  if (account === "PAYMENT_FEE") return "paymentFee";
  if (account === "GUARANTEE") return "guarantee";
  if (account === "WRITEOFF") return "writeoff";
  if (account.startsWith("REQUESTER:")) return "requester";
  if (account.startsWith("SECURED:")) return "secured";
  if (account.startsWith("PAYOUT_PENDING:")) return "payoutPending";
  if (account.startsWith("PAYABLE:")) return "payable";
  if (account.startsWith("PAIDOUT:")) return "paidout";
  if (account.startsWith("RECOVERY:")) return "recovery";
  return "other";
}

/** memo → 类型键：生产里出现过的分录各归各位，Refund / Dispute / Top-up
 *  按前缀（同一动作的变体文案一起收进来），其余归 other。
 *  质保分录（app/core/warranty-claim.ts）的 memo 拼了 claim id、workerId
 * （Guarantee 分录 R5-19 起不再拼 operatorId，存量的还带）：必须按前缀
 *  收成自己的类型键，不能落到 other（other 会原样下发 memo，把 id 暴露
 *  出去，验收标准 2）。 */
export function jobLedgerTypeKey(memo: string): JobLedgerTypeKey {
  if (memo === "Secured Amount") return "securedAmount";
  if (memo === "Service Fee") return "serviceFee";
  if (memo === "Variation") return "variation";
  if (memo === "Variation Service Fee") return "variationServiceFee";
  if (memo === "Variation Payment Fee") return "variationPaymentFee";
  // 支付手续费（#2995，PAYMENT_FEE 账户）的收款（Payment Fee）显示为
  // 「支付手续费」；Variation Payment Fee（#3523）走自己的类型键，和首
  // 付区分开。退款（Refund Payment Fee 等）自 #3427 起归入统一的 Refund
  // 类型（落到下面的 Refund 前缀），退的是哪一项由来源账户的 refundOf
  // 标注在备注里；开始前放弃退已付 Variation 的三条（#3048）例外，下面
  // 按常量精确匹配成独立类型键（#3660）。
  if (memo === "Payment Fee") {
    return "paymentFee";
  }
  // 开始前放弃退已付 Variation 的三条退款（#3048，LEDG-012/024）按常量
  // 精确匹配成独立类型键（#3660，LEDG-006），不再显示成通用的 Refund；
  // 其余 Refund 前缀仍归统一的 refund。合计不受影响：扣减看来源账户，
  // 不看类型键。
  if (memo === ABANDONMENT_VARIATION_MEMO) return "variationRefund";
  if (memo === ABANDONMENT_VARIATION_SERVICE_FEE_MEMO) {
    return "variationServiceFeeRefund";
  }
  if (memo === ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO) {
    return "variationPaymentFeeRefund";
  }
  if (memo === "Call-out Fee") return "callOutFee";
  if (memo === "Acceptance") return "acceptance";
  if (memo.startsWith("Refund")) return "refund";
  if (memo.startsWith("Dispute:")) return "dispute";
  if (memo.startsWith("Top-up ")) return "topUp";
  if (memo.startsWith("Repair fee payout for warranty claim ")) {
    return "warrantyRepairFee";
  }
  if (memo.startsWith("Guarantee payout for warranty claim ")) {
    return "warrantyGuarantee";
  }
  if (memo.startsWith("Recovery for ")) return "warrantyRecovery";
  return "other";
}

/** 价格补付行判定（#3499）：价格 Top-up 到账生效时，confirmTopUp 写下的
 *  三笔收款分录与首付的 memo 完全相同（"Secured Amount" / "Service Fee" /
 *  "Payment Fee"），也没有 topUpId 之类关联字段可认——唯一稳定信号是
 *  时间：ports/job.ts 保证 Top-up 的 appliedAt（applyTopUpPriceChange
 *  写进 applied_at 的生效时刻，#3779）与同一事务里分录的 at 取自同
 *  一次读时钟，毫秒相等。topUpAtMs 由 loader 一次查出本 Job 的 Top-up、
 *  只收 kind = price_change 且已生效的 Top-up 的 appliedAt（getTime()
 *  毫秒值；口径同 isEffectiveTopUp，#3780：appliedAt 不为空且状态是
 *  applied 或 refunded——生效后退满的补付照样算，所以不读退满时会被
 *  改掉的 updatedAt），没生效过的（pending / void / 未生效就退回的
 *  refunded）与 Variation Top-up（#3523）都不收。
 *  三个条件同时满足才算补付：来自 REQUESTER 账户、类型是首付三件
 *  （securedAmount / serviceFee / paymentFee）、at 毫秒值在集合里。
 *  注意不按 memo 识别：以 "Top-up " 开头的分录（typeKey = topUp）生产
 *  不写（只在契约测试 / 夹具里出现）。 */
export function jobLedgerRowIsTopUp(
  entry: LedgerEntry,
  typeKey: JobLedgerTypeKey,
  topUpAtMs: ReadonlySet<number>,
): boolean {
  return (
    ledgerAccountKind(entry.from) === "requester" &&
    (typeKey === "securedAmount" ||
      typeKey === "serviceFee" ||
      typeKey === "paymentFee") &&
    topUpAtMs.has(entry.at.getTime())
  );
}

/** 批次行状态的优先级：已转账 > 待转账 > 失败。失败的钱已退回 PAYABLE、
 *  会重进新批次，所以新批次的状态盖过失败。 */
const PAYOUT_RANK: Record<"pending" | "paid" | "failed", number> = {
  paid: 2,
  pending: 1,
  failed: 0,
};

/** 出资侧是不是退款派发纳入的退款分录：SECURED / FEE / PAYMENT_FEE，或
 *  新格式 Guarantee 赔付（#3037，与派发口径共用
 *  isDispatchableGuaranteePayout——带 by operator 的旧格式存量不派发，
 *  也不算已退、不显示退款状态，否则会一直停在「待派发」）。 */
function isRefundSourceEntry(
  entry: LedgerEntry,
  fromKind: LedgerAccountKind,
): boolean {
  return (
    fromKind === "secured" ||
    fromKind === "fee" ||
    fromKind === "paymentFee" ||
    (fromKind === "guarantee" && isDispatchableGuaranteePayout(entry))
  );
}

/** 退款分录退的是哪一项：来源账户 secured / fee / paymentFee → Job 价格
 *  / 服务费 / 支付手续费（#3427）；Guarantee 赔付不属于这三项，返回
 *  null（类型列维持 Guarantee payout，不加 Refund 备注）。 */
function refundOfKind(fromKind: LedgerAccountKind): JobLedgerRefundOf | null {
  if (fromKind === "secured") return "jobPrice";
  if (fromKind === "fee") return "serviceFee";
  if (fromKind === "paymentFee") return "paymentFee";
  return null;
}

/** 退款分录的网关状态（非退款分录返回 null）。金额直接用 Requester 退款
 *  状态页的 refundLineDisplay（同一口径，不在这里另算；记录按
 *  ledgerEntryId 取第一条，与 Requester 详情页 refundLineOf 一致）；本函数
 *  只在它之上判断状态：退款号在网关外事件集合里 → 网关外登记；有差额
 *  记录 → 差额（终态）；分录上有线下转账登记 → 已线下转账退回（#3058，
 *  登记金额从 failedCents 挪进 offlineTransferCents、failedCents 归 0，
 *  原失败记录不删、金额上下文仍可见）；有未作废的 failed / canceled
 *  网关退款（原路径或拆分 part）→ 退款失败（#2999：运营侧单独成态，
 *  不沿用发单方的「处理中」口径——运营要看到「作废后重新派发」的动作
 *  信号）；拆分路径（有 Top-up 的单，#2042）的已退只算已结分笔
 *  （isSettledRefundPart，与发单方详情页同一口径，#3498），pending /
 *  requires_action 的分笔金额进已派发等待网关（REF-050）；处理中余额
 *  全部已派发 → 已派发，没有处理中 → 已退；否则待派发（部分已派发的
 *  混合行仍为待派发，dispatchedCents 单列已派发金额）。优先级：网关外
 *  登记 > 差额 > 已线下转账退回 > 退款失败 > 已派发/待派发 > 已退
 *  （前两者已是终态说明，盖过失败）。导出给事件记录复用（#3327）：取消
 *  行的退款状态与资金流水同一函数、同一口径。 */
export function refundStatusFor(
  entry: LedgerEntry,
  outcomes: JobLedgerOutcomes,
  externalRefundIds: ReadonlySet<string>,
): JobLedgerRefundStatus | null {
  const fromKind = ledgerAccountKind(entry.from);
  const toKind = ledgerAccountKind(entry.to);
  if (
    toKind !== "requester" ||
    !isRefundSourceEntry(entry, fromKind)
  ) {
    return null;
  }
  const refund = outcomes.refunds.find((r) => r.ledgerEntryId === entry.id);
  const shortfall = outcomes.shortfalls.find(
    (s) => s.ledgerEntryId === entry.id,
  );
  const parts = outcomes.parts.filter((p) => p.ledgerEntryId === entry.id);
  // 拆分路径（#2042）的已退口径与发单方详情页一致（#3498，共用
  // isSettledRefundPart）：已退只算已结分笔（succeeded / 无事件行），
  // pending / requires_action 还没退到账，金额由 refundLineDisplay 落到
  // 待派发；failed / canceled 的 part 金额单独求和，按 #2999 单列失败。
  const isFailedStatus = (status: GatewayRefundStatus | undefined) =>
    status === "failed" || status === "canceled";
  const failedPartsCents = parts
    .filter((p) => isFailedStatus(p.gatewayStatus))
    .reduce((sum, p) => sum + p.amount, 0);
  const settledPartsCents =
    parts.length === 0
      ? undefined
      : parts
          .filter((p) => isSettledRefundPart(p.gatewayStatus))
          .reduce((sum, p) => sum + p.amount, 0);
  // 原路径 failed / canceled 时按「没有网关记录」算三格（refund 传
  // undefined），再把这笔退款自己的金额挪进 failedCents——与拆分路径用
  // 同一套挪法：失败金额封顶在待派发格内，从待派发里扣除。
  let failedRefundCents = 0;
  if (refund !== undefined && isFailedStatus(refund.gatewayStatus)) {
    failedRefundCents = refund.amount;
  }
  const display = refundLineDisplay(
    entry.amount,
    failedRefundCents > 0 ? undefined : refund,
    shortfall,
    settledPartsCents,
  );
  const rawFailedCents = Math.min(
    failedRefundCents + failedPartsCents,
    display.processingCents,
  );
  // 线下转账登记（#3058）：登记挂在分录上、每条分录最多一笔，登记金额
  // = 登记时该分录 failed / canceled 合计（命令层保证），即这里的失败
  // 金额。有登记时整段挪进 offlineTransferCents（行内显示登记金额，失败
  // 上下文靠它保留），failedCents 归 0——合计的已退按
  // refundedCents + offlineTransferCents 计（#3427），登记那笔自然从
  // 失败合计移到退款合计、不两边算（#3189 的 Totals 统一判定）。登记
  // 命令要求该分录全部网关退款已结清（无 pending）才放行，所以本状态
  // 不剩待派发余额。别条分录的登记不串（按 ledgerEntryId 匹配）。
  const transfer = outcomes.offlineTransfers.find(
    (candidate) => candidate.ledgerEntryId === entry.id,
  );
  const offlineTransferCents = transfer !== undefined ? rawFailedCents : 0;
  const failedCents = transfer !== undefined ? 0 : rawFailedCents;
  // 已派发到网关、等网关确认的金额（REF-050）：pending /
  // requires_action 的原路径退款与分笔之和。failed / canceled 的不算
  // （钱没退成，作废重派前不算已派发），有记录但还没有网关事件行
  // （gatewayStatus 不带）的也不算——没到过网关就不存在「已派发」。
  // 封顶到处理中余额（挪走失败金额之后），行金额保持
  // 已退 + 处理中 + 失败 = 分录金额。
  const gatewayDispatched = (status: GatewayRefundStatus | undefined) =>
    status === "pending" || status === "requires_action";
  const dispatchedRaw =
    (refund !== undefined && gatewayDispatched(refund.gatewayStatus)
      ? refund.amount
      : 0) +
    parts
      .filter((p) => gatewayDispatched(p.gatewayStatus))
      .reduce((sum, p) => sum + p.amount, 0);
  const dispatchedCents = Math.min(
    dispatchedRaw,
    display.processingCents - rawFailedCents,
  );
  const amounts = {
    ...display,
    processingCents: display.processingCents - rawFailedCents,
    failedCents,
    offlineTransferCents,
    dispatchedCents,
  };
  const references = [
    ...(refund === undefined ? [] : [refund.reference]),
    ...parts.map((p) => p.reference),
  ];
  if (references.some((reference) => externalRefundIds.has(reference))) {
    return { state: "external", ...amounts };
  }
  if (shortfall !== undefined) {
    return { state: "shortfall", ...amounts };
  }
  if (transfer !== undefined) {
    return { state: "offlineTransfer", ...amounts };
  }
  if (failedCents > 0) {
    return { state: "failed", ...amounts };
  }
  let state: JobLedgerRefundStatus["state"];
  if (amounts.processingCents === 0) {
    state = "refunded";
  } else if (amounts.dispatchedCents === amounts.processingCents) {
    // 处理中余额全部已派发：已派发等待网关（REF-050），不是待派发。
    state = "dispatched";
  } else {
    state = "awaitingDispatch";
  }
  return { state, ...amounts };
}

/**
 * 差额可抵扣的网关外退回额度（LEDG-022，#3661）：按 PaymentIntent 汇总
 * origin = "external" 且 succeeded 的退款事件（纯函数）。口径与发单方页
 * 一致（app/routes/requester.jobs.$jobId.tsx 的 externalByIntent）：
 * 财务已登记的网关外退款（registerExternalRefund）会写 gateway_refunds /
 * gateway_refund_parts，reference 就是退款号、金额已算进该行「已退」，
 * 退款号出现在 outcomes 里的事件不进额度（已是「网关外登记」，不能重复
 * 抵扣）；只收本单有差额记录的 PI，别的 PI 上的事件带不进额度。
 * webhook 可能被伪造或金额偏大：抵扣时每行封顶到本行差额（在
 * jobLedgerRows 里经 offsetExternalRefunds 做），额度多出的部分丢掉。
 */
export function externalRefundsByIntent(
  events: readonly GatewayRefundEventRecord[],
  outcomes: JobLedgerOutcomes,
): ReadonlyMap<string, Cents> {
  const byIntent = new Map<string, Cents>();
  if (outcomes.shortfalls.length === 0) return byIntent;
  const alreadyCounted = new Set([
    ...outcomes.refunds.map((record) => record.reference),
    ...outcomes.parts.map((part) => part.reference),
  ]);
  const shortfallIntents = new Set(
    outcomes.shortfalls.map((record) => record.paymentIntentId),
  );
  for (const event of events) {
    if (
      event.origin !== "external" ||
      event.status !== "succeeded" ||
      alreadyCounted.has(event.refundId) ||
      !shortfallIntents.has(event.paymentIntentId)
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

/** 付 Worker 分录的 Payout 状态（非 PAYABLE 分录返回 null）。在同一分录
 *  出现的多条批次行里取最靠前的状态，并列取最新批次。 */
function payoutStatusFor(
  entry: LedgerEntry,
  payoutLines: readonly WorkerPayoutLine[],
): JobLedgerPayoutStatus | null {
  if (ledgerAccountKind(entry.to) !== "payable") return null;
  const workerId = entry.to.slice("PAYABLE:".length);
  let best: WorkerPayoutLine | undefined;
  for (const line of payoutLines) {
    if (line.workerId !== workerId || !line.payableEntryIds.includes(entry.id)) {
      continue;
    }
    if (
      best === undefined ||
      PAYOUT_RANK[line.status] > PAYOUT_RANK[best.status] ||
      (line.status === best.status && line.payoutSeq > best.payoutSeq)
    ) {
      best = line;
    }
  }
  if (best === undefined) {
    return { state: "awaitingBatch" };
  }
  return { state: "inBatch", payoutSeq: best.payoutSeq, lineStatus: best.status };
}

/**
 * 把一个 Job 的账本分录整理成资金流水行（纯函数）。entries 是本 Job 的
 * 账本分录（loader 按单读 listLedgerEntriesForJob，#3572；按 jobId 过滤
 * 的旧逻辑保留，传入全量账本也兼容）；payoutLines 是
 * 本 Job 涉及的 Worker 的批次行（loader 按 Worker 取）；externalRefundIds
 * 是网关外退款号集合（origin=external 的事件）；topUpAtMs 是价格补付的
 * 生效时刻集合（#3499，见 jobLedgerRowIsTopUp，缺省为空集——没有 Top-up
 * 信息时全部行都不是补付）；externalByIntent 是差额可抵扣的网关外退回
 * 额度（LEDG-022，#3661，externalRefundsByIntent 的产出，缺省为空——
 * 不抵扣）。时间正序，同刻保持传入顺序（生产里同一动作写下的分录本来
 * 就有先后）。
 */
export function jobLedgerRows(
  jobId: string,
  entries: readonly LedgerEntry[],
  outcomes: JobLedgerOutcomes,
  payoutLines: readonly WorkerPayoutLine[],
  externalRefundIds: ReadonlySet<string>,
  topUpAtMs: ReadonlySet<number> = new Set(),
  externalByIntent: ReadonlyMap<string, Cents> = new Map(),
): { rows: JobLedgerRow[]; totals: JobLedgerTotals } {
  const totals: JobLedgerTotals = {
    collectedCents: 0,
    refundedCents: 0,
    refundFailedCents: 0,
    refundShortfallCents: 0,
    refundedOutsidePlatformCents: 0,
    refundProcessingCents: 0,
    refundDispatchedCents: 0,
    paidToWorkerCents: 0,
    serviceFeeCents: 0,
    paymentFeeCents: 0,
  };
  const rows: JobLedgerRow[] = entries
    .filter((entry) => entry.jobId === jobId)
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .map((entry) => {
      const fromKind = ledgerAccountKind(entry.from);
      const toKind = ledgerAccountKind(entry.to);
      // 收款 = 发单方实付合计（#3003）：REQUESTER 进 SECURED / FEE /
      // PAYMENT_FEE 三处都是发单方付的钱（首次付款、价格 Top-up、
      // Variation），三项之和等于该单成功 PaymentIntent 之和；限定来源
      // 是「发单方实付」的字面口径，非发单方出的进账不算。
      if (
        fromKind === "requester" &&
        (toKind === "secured" || toKind === "fee" || toKind === "paymentFee")
      ) {
        totals.collectedCents += entry.amount;
      }
      // 退款合计（#3427、LEDG-005）：与行状态同一份 refundStatusFor，
      // 只计实际退成功（已退 + 已登记线下转账，#3058 登记后金额在这里）；
      // 待派发（仅未派发）、已派发等待 Stripe、差额（终态）、退款失败
      // 各自单列，五段之和 = 退款分录总额（字段金额互相说明，见
      // JobLedgerRefundStatus 的注释）。
      const refund = refundStatusFor(entry, outcomes, externalRefundIds);
      const typeKey = jobLedgerTypeKey(entry.memo);
      // 退的是哪一项按来源账户算；净额扣减照旧看来源，但类型列备注
      // refundOf 只给 Refund 前缀的退款行（#3427 review）：Dispute 裁决
      // 退 Requester 的分录类型列仍显示 Dispute，不改成 Refund · …。
      const refundSource = refund === null ? null : refundOfKind(fromKind);
      const refundOf = typeKey === "refund" ? refundSource : null;
      if (refund !== null) {
        totals.refundedCents +=
          refund.refundedCents + refund.offlineTransferCents;
        totals.refundFailedCents += refund.failedCents;
        totals.refundShortfallCents += refund.notAutoRefundedCents;
        // 处理中拆两段合计（REF-050 拍板口径）：待派发只计未派发余额，
        // 已派发等待 Stripe 单列；行上的 processingCents 保持含已派发
        // 部分（事件时间线只累加 processingCents，不受影响）。
        totals.refundProcessingCents +=
          refund.processingCents - refund.dispatchedCents;
        totals.refundDispatchedCents += refund.dispatchedCents;
        // 服务费 / 手续费按净额（#3427）：退款从 fee / paymentFee 账户
        // 流回发单方时等额扣减，全额退回后净额为 0。
        if (refundSource === "serviceFee") {
          totals.serviceFeeCents -= entry.amount;
        }
        if (refundSource === "paymentFee") {
          totals.paymentFeeCents -= entry.amount;
        }
      }
      if (toKind === "payable") totals.paidToWorkerCents += entry.amount;
      if (toKind === "fee") totals.serviceFeeCents += entry.amount;
      if (toKind === "paymentFee") totals.paymentFeeCents += entry.amount;
      return {
        id: entry.id,
        at: entry.at,
        typeKey,
        rawMemo: typeKey === "other" ? entry.memo : null,
        amountCents: entry.amount,
        fromKind,
        toKind,
        refundOf,
        topUp: jobLedgerRowIsTopUp(entry, typeKey, topUpAtMs),
        refund,
        payout: payoutStatusFor(entry, payoutLines),
      };
    });
  // 差额里已在网关外退回的部分（LEDG-022，#3661）：行已按时间正序（取
  // 消单写分录顺序就是 Job 价格 → 服务费 → 支付手续费，与发单方页同一
  // 行序），把有差额的行一次交给 offsetExternalRefunds 按行序抵扣，抵扣
  // 额记进展示字段 refundedOutsideGatewayCents；合计里这笔从差额移进
  // refundedOutsidePlatformCents、从 refundShortfallCents 里扣掉
  // （#3716），行上的 notAutoRefundedCents 不动。「网关外登记」的行
  // （state = external，退款号本身命中事件）金额已计入已退，不重复抵扣。
  if (externalByIntent.size > 0) {
    const pending: {
      row: JobLedgerRow;
      refund: JobLedgerRefundStatus;
      paymentIntentId: string;
    }[] = [];
    for (const row of rows) {
      const refund = row.refund;
      if (
        refund === null ||
        refund.state !== "shortfall" ||
        refund.notAutoRefundedCents <= 0
      ) {
        continue;
      }
      const paymentIntentId = outcomes.shortfalls.find(
        (record) => record.ledgerEntryId === row.id,
      )?.paymentIntentId;
      if (paymentIntentId === undefined) continue;
      pending.push({ row, refund, paymentIntentId });
    }
    const offsetDisplays = offsetExternalRefunds(
      pending.map(({ refund, paymentIntentId }) => ({
        display: {
          refundedCents: refund.refundedCents,
          processingCents: refund.processingCents,
          notAutoRefundedCents: refund.notAutoRefundedCents,
        },
        paymentIntentId,
      })),
      externalByIntent,
    );
    pending.forEach((line, i) => {
      const offset =
        offsetDisplays[i]!.refundedCents - line.refund.refundedCents;
      if (offset > 0) {
        line.row.refund = {
          ...line.refund,
          refundedOutsideGatewayCents: offset,
        };
        // 合计同步抵扣（#3716）：这笔不再算在「Refund shortfall」里，
        // 单列进「Refunded outside platform」。
        totals.refundedOutsidePlatformCents += offset;
        totals.refundShortfallCents -= offset;
      }
    });
  }
  return { rows, totals };
}
