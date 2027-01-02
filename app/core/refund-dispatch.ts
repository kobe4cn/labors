import { recordGatewayRefundEvent } from "./gateway-refund-events";
import type { LedgerEntry } from "./ledger";
import { paymentRecipientsFor } from "./marketplace/shared";
import type { Cents } from "./money";
import { opsAlert } from "./ops-alert";
import { paymentTotal } from "./payment-fee";
import type {
  GatewayRefundInfo,
  GatewayRefundReplayHold,
  GatewayRefundStatus,
  JobFundingSource,
  JobPayment,
  Notifier,
  PaymentGateway,
  Repository,
} from "./ports";
import {
  RefundAlreadyCompletedError,
  isRefundBalanceInsufficientError,
  isRefundRejectedError,
} from "./ports";
import type { RefundDispatchAttempt } from "./ports";
import {
  refundedByIntent as computeRefundedByIntent,
  succeededExternalByIntent,
} from "./refund-ledger";

/**
 * 退款派发规则（#862）：账本里退给 Requester 的分录（从 SECURED:<job>
 * 或 FEE 转入 REQUESTER:）逐条调 payments.refund，原路退回该 Job 的
 * PaymentIntent。退款金额是分录金额（含 Service Fee，Stripe 手续费由
 * 平台承担），封顶到 PaymentIntent 的可退余额；是否退 Service Fee 仍由
 * 账本规则决定，本规则只照账派发。Guarantee 赔付（GUARANTEE →
 * REQUESTER）#3037 起新格式分录纳入派发，平台余额出资（ADR 0010），
 * 原路退回原支付方式；#3035 之前带 by operator 的存量不派发，判断见
 * app/core/guarantee-refund.ts。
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
 * 封顶（#863 决定 1B，#1037）：原路径（没有 Top-up 的分录，见下）可退
 * 余额 = PaymentIntent 实收（job_payments 的 price + fee + paymentFee，
 * paymentTotal 三项合计，#2958）− 这笔
 * PaymentIntent 已退出的金额（gateway_refunds 与 gateway_refund_parts
 * 的落库合计，按 gateway_refund_events 加上网关外退款、减去失败的落库
 * 退款，口径见 refund-ledger.ts，#2129；再加本轮已退），多条分录按分录
 * 顺序累计。失败的落库退款只把钱加回可退余额，那条分录仍按落库记录
 * 跳过、不自动重发（#1996 人的决定）。取消、Dispute
 * 的退款分录超出可退余额时只退可退余额，差额写一条
 * gateway_refund_shortfalls（终止状态，等人工处理，不重试），写成后
 * 告警一次（「refund capped」）；下一轮这条分录在已处理分录的集合里，
 * 不再派发、不再打日志。可退余额为 0 时不调网关，只写差额记录。
 *
 * 按资金来源拆（ADR 0018，#2087）：有 applied Top-up 的 Job，钱来自
 * 首次付款加几笔 Top-up，一条待退分录按「最新 Top-up → 较早 Top-up →
 * 首次付款」的顺序拆到各笔 PaymentIntent 上（来源顺序由
 * getJobFundingSources 排好），每笔最多退到它剩下的金额（含本轮已退）。
 * 拆分的幂等键是「分录 id:PaymentIntent id」（作废后重派按已作废次数
 * 追加 :v<n> 后缀，REF-039；原路径同理），网关侧 metadata 仍带分录
 * id；成功后只写 gateway_refund_parts、不写 gateway_refunds（同一笔钱
 * 只记一次）。以前「加价 / Variation 的补扣走网关扣款，钱不在
 * PaymentIntent 上」的封顶缺口已由 #1992 按资金来源处理：首次付款与每笔
 * Top-up 各是一个来源、各自封顶，分录超出所有来源合计的部分才记差额。
 * 一笔 Top-up 的来源确定到账的累计已退达到实收（amount + fee +
 * paymentFee）时，派发顺手把它标成 refunded、写退款凭据（#3781，见
 * markTopUpIfFullyRefunded）：之前轮次网关还没确认的退款不算退满
 * （#3946，到账后由退款 webhook 那条路径补标，#3947）；正常派发时累计
 * 的金额与退款凭据都取落库那条 part（#3945），与 gateway_refund_parts
 * 出自同一条记录。
 *
 * 中途失败的续退（#2088）：网关抛错（钱可能其实已退）或落记录失败时，
 * 那笔 PaymentIntent 本轮按已退金额不确定处理（见 uncertain），本轮
 * 不再派发它、差额也不记，抛给分录级兜底按「refund dispatch failed」
 * 告警。其中的可重试失败（不是拒绝、也不是「已全额退款」的重放）另按
 * 指数退避重试（#3635，见 recordRetryableFailure）：10 秒起每次翻倍、
 * 封顶 1 小时，到点之前整个 Job 不进待派发、排在后面的分录静默跳过；
 * 累计 15 次仍失败先向网关核对，查不到自家的退款才转失败（那一轮同
 * 一 Job 排在后面的分录同样跳过，下一轮照常）。平台余额不足（#3776）
 * 也按可重试处理，每条分录第一次遇到时另打一次
 * refund-balance-insufficient 告警；网关每答一次余额不足，下一次的幂等
 * 键就换一把，换过的键不回头——计数只能往前推，按来源拆分的分录要整条
 * 退完才清退避记录（见 withBalanceRetrySuffix）。下一轮按落库的 parts
 * 重算：已有 part 的来源跳过，失败那笔的
 * 金额由「分录金额 − parts 合计」和来源余额确定地算出来，幂等键和金
 * 额都与上一轮相同（只有平台余额不足是例外：每次被答余额不足后换
 * 键，见 withBalanceRetrySuffix）。listGatewayRefundEntryIds 已把 parts 合计满额的
 * 分录并进已处理集合（#2088），这里不用自己再跳过。
 *
 * 分录的路径与来源集合在它产生时固定（#2087 review）：每条分录只用
 * 首次付款，加上 effectiveAt 不晚于分录 at 的 Top-up——Top-up 的
 * effectiveAt 是生效时写入的 appliedAt，与分录的 at 取自同一个注入
 * 时钟。筛完没有 Top-up 的分录照走原路径，哪怕这个 Job 现在已经有了
 * Top-up。原因：重试之间幂等键必须稳定。第一轮原路径退款抛错（钱可
 * 能其实已退、记录没落）后 Top-up 才生效的话，换路径就是换键，旧键
 * 永远不再重放；拆分路径里更新的 Top-up 插队到前面同理，都会重复退
 * 款。按「effectiveAt <= 分录 at」筛，分录产生之后生效的 Top-up 既不
 * 改它的路径，也不插进它的来源顺序。
 *
 * 没有 Top-up 的 Job（来源只有 initial_payment 或不在资金来源里）仍走
 * 下面的原路径。
 *
 * 注入 createMarketplace 的 dueRules，在 advanceToNow 的
 * exclusive("advance") 锁里执行（结构同 jobExpiryRule）：规则内部不能
 * 再调 repo.exclusive，否则死锁。每条分录单独兜住异常（安全与部署
 * 约定）：一条失败不拖垮同轮其他分录；一旦异常抛出规则，
 * saveSystemState 不会执行，整轮下次重跑。没有付款记录（本功能上线前
 * 发布的 Job）或还没拿到 PaymentIntent id 的分录不进待派发列表
 * （listPendingRefundEntries 的条件③，#1014）——限量之后让它们留在
 * 列表前面的话，每轮都会占住名额，后面的分录饿死。
 */

/**
 * 每轮派发的分录上限（#1014）：一笔退款要串行调一次网关，限量把每轮
 * 的持锁时间压住，积压的留到下一轮继续派。要调整只改这个常量；测试里
 * 用 deps.limit 覆盖。
 */
export const REFUND_DISPATCH_BATCH_LIMIT = 50;

/**
 * 可重试的网关失败的指数退避（#3635，#3631 的决定）：首次失败后等 10 秒，
 * 之后每次翻倍，单次间隔封顶 1 小时；累计失败满 REFUND_RETRY_MAX_ATTEMPTS
 * 次仍失败就不再重试，先向网关核对再转失败。退避状态存
 * refund_dispatch_attempts（#3634），派发成功后清掉。和下面的作废重放
 * 退避（REPLAY_*）是两套状态，不共用行。
 */
export const REFUND_RETRY_BASE_MS = 10_000;
export const REFUND_RETRY_MAX_INTERVAL_MS = 3_600_000;
export const REFUND_RETRY_MAX_ATTEMPTS = 15;

/**
 * 网关回放已作废旧退款号时的告警限频与退避（#3690 决定 3，#3766）：
 * 同一分录同一个作废号首次命中立即告警，之后每小时最多一条；重试间隔从
 * 10 分钟起按次翻倍，封顶 1 小时，退避期内这条分录本轮不调网关。封顶与
 * 告警间隔都取 1 小时：到顶之后每次到点命中都距上一次告警满一小时，
 * 告警不会随退避拉长而断掉。
 */
const REPLAY_ALERT_INTERVAL_MS = 3_600_000;
const REPLAY_BACKOFF_INITIAL_MS = 600_000;
const REPLAY_BACKOFF_MAX_MS = 3_600_000;

/**
 * 「这笔已全额退款」重放的核对结果（#2131）：recorded——网关已退金额与
 * 账上对上，退款记录已补落，当作本轮退完；recordFailed——对上了但补落
 * 记录没写成，下一轮重放再核对、再补落；mismatch——对不上，差额记录
 * 已写、告警已打，这条分录交人工。后两种都不再继续本条分录剩下的派发。
 */
type ReconcileOutcome = "recorded" | "recordFailed" | "mismatch";

export function refundDispatchRule(deps: {
  repo: Repository;
  payments: PaymentGateway;
  /**
   * 退满的 Job 发 jobRefunded 站内通知用（#2886）。可选：不接通知的
   * 调用方（seed-demo）不传，规则照常派发、只是不发通知；生产接线传
   * getServerNotifier()（只写站内，不挂短信出口）。
   */
  notifier?: Notifier;
  /** 每轮派发上限，只给测试覆盖用；生产接线不传，走上面的常量。 */
  limit?: number;
}): (now: Date) => Promise<void> {
  return async (now) => {
    // 待派发分录按条件查出、每轮限量（#1014）：不在 gateway_refunds 与
    // 差额记录里、parts 不满额（已处理集合 listGatewayRefundEntryIds 的
    // 互补，#2088）、Job 的付款记录带 PaymentIntent 的才进来；取消、
    // 过期、降价、放弃单、Call-out 结算与 Dispute 退款的分录自然纳入，
    // 新格式 Guarantee 赔付同口径纳入（#3037，平台余额出资），带 by
    // operator 的旧格式存量排除。同一分录只退一次靠的就是已处理的不进
    // 这个列表，超出 limit 的下一轮接着派。带上本轮时钟（#3635）：有分录
    // 还在退避期内的 Job 整体排除，到点重新出现——退避中的分录不占名额、
    // 不调网关、不打日志，也就不计入 stalled
    const due = await deps.repo.listPendingRefundEntries(
      deps.limit ?? REFUND_DISPATCH_BATCH_LIMIT,
      now,
    );
    // 本轮是否有分录推进（#2202）：差额记录插入成功、对账补落成功、两条
    // 路径的退款记录落库成功都算；refund deferred、refund dispatch
    // failed、同 PaymentIntent 失败后跳过、静默跳过、「退款成功但落记录
    // 失败」都不算。置位都放在落库 await 成功之后，不能放在网关调用成功
    // 之后（roundRefundedByIntent 在落库前就累加，拿它判断会虚报推进）。
    // 轮末取满上限且零推进时打 stalled 告警交值班按 runbook 人工处理。
    // 闭包局部变量，不放模块级（多实例约束）
    let advanced = false;
    // 这一轮涉及的 Job 的资金来源与已拆退记录，按 jobId 各一次批量查出
    //（#1101：查库次数不随分录数增长）。每条分录再按「effectiveAt <=
    // 分录 at」从里面筛自己的来源（见上面的固定规则）；每条分录已拆退
    // 的合计与退过的 PI 决定拆分从哪接着退。缓存都是这一轮的闭包局部
    // 变量（多实例约束，不能放模块级）
    const jobIds = [...new Set(due.map((entry) => entry.jobId))];
    // 本轮各 Job 的派发结果（#2886）：每条分录处理完把它的 Job 归入其一
    // ——该 Job 的分录全部退满并落库的进 refunded，有一条被挡（deferred、
    // 网关失败、作废重放、落记录失败等）的进 blocked；「只因写差额」被挡
    // 的先进 shortfallByJob（#3717），轮末按网关外退款吸收判断后补进
    // refunded 或 blocked。轮末只给每条分录都在 refunded、没有一条在
    // blocked 的 Job 发一条 jobRefunded 站内通知。闭包局部变量，不放
    // 模块级（多实例约束）
    const refundedJobs = new Set<string>();
    const blockedJobs = new Set<string>();
    // 退款已被网关受理但还没到账（pending / requires_action，#2945）的
    // Job：本轮不发 jobRefunded，等 #2947 的 webhook 确认 succeeded 后
    // 再由那个入口补发。闭包局部变量，不放模块级（多实例约束）
    const pendingJobs = new Set<string>();
    // 网关同步返回 failed / canceled（#2974）的 Job：本轮同样不发
    // jobRefunded——钱没退出去，报「已退回」是误报；退款按已有的失败
    // 处理路径走（事件落库、首次转失败告警财务、已退口径由读侧回扣），
    // 不自动重新派发，恢复靠 Operator 作废后重派。不复用 pendingJobs
    // （语义不同）与 blockedJobs（它影响 #2886 的派发结果统计）。闭包
    // 局部变量，不放模块级（多实例约束）
    const failedJobs = new Set<string>();
    // 本轮「只因写差额」被挡的 Job（#3717，#3656 方案 A 读侧抵扣）：
    // jobId → 按 PaymentIntent 累计的本轮差额。派发与差额写入都不动，
    // 只在轮末判断这些 Job 的差额是否全部被 succeeded、未登记的网关外
    // 退款吸收，吸收完了补进 refundedJobs、照常发 jobRefunded 通知。
    // 闭包局部变量，不放模块级（多实例约束）
    const shortfallByJob = new Map<string, Map<string, Cents>>();
    const recordShortfallByJob = (
      jobId: string,
      paymentIntentId: string,
      shortfall: Cents,
    ): void => {
      const byIntent = shortfallByJob.get(jobId) ?? new Map<string, Cents>();
      byIntent.set(
        paymentIntentId,
        (byIntent.get(paymentIntentId) ?? 0) + shortfall,
      );
      shortfallByJob.set(jobId, byIntent);
    };
    const fundingByJob = await deps.repo.getJobFundingSources(jobIds);
    const partsByEntry = new Map<
      string,
      { total: Cents; intents: Set<string> }
    >();
    // 本轮分录已作废的退款号（#2375），一轮一次批量查（#1101）。重派
    // 的幂等键已带作废次数后缀（见下），网关不会再按原键重放旧退款号，
    // 这份集合只兜住网关侧异常回放旧号的情形：没有新退款发出、钱没退，
    // 不能当成功落记录（落了就又是一条未作废的失败退款）。识别到就打
    // 告警、这条分录留在待派发，下一轮重试
    const voidedReferencesByEntry =
      await deps.repo.listGatewayRefundVoidedReferences(
        due.map((entry) => entry.id),
      );
    // 已作废次数按路径 / 来源分开数（REF-039，#3697 sandcastle:decided），
    // 一轮一次批量查（#1101）：重派时幂等键在原键后追加 :v<n>（n 是这
    // 笔退款已作废的次数），Stripe 当成新请求真正重退，不再撞
    // idempotency_error。每个键只在它自己那笔退款被作废时才变化，与头
    // 注释「重试之间键必须稳定」一致；换路径仍换键，后缀只追加在路径键
    // 之后
    const voidCountsByEntry = await deps.repo.countGatewayRefundVoids(
      due.map((entry) => entry.id),
    );
    const withVoidSuffix = (base: string, n: number): string =>
      n > 0 ? `${base}:v${n}` : base;
    // 余额不足后的换键（#3776）：Stripe 在 API 开始执行后缓存结果，400
    // 错误也算，之后同一个幂等键重放拿回的是缓存的错误——平台充了值
    // 也恢复不了。所以网关每答一次 balance_insufficient，
    // recordRetryableFailure 就把库里的换键计数推到「答余额不足的那把键
    // 的计数 + 1」，下一次的键跟着变成 `<原键>:b<n>`（作废后缀在前，如
    // id:pi:v1:b2）。换键不会多退：某个键答的是余额不足，就说明这个键
    // 没建出退款（之前成功过的话，Stripe 会重放那笔成功的结果），新键
    // 最多把这笔本来该退的退出去。这个推理只在计数以答余额不足的那把
    // 键为准时成立，所以 record 传的是这一轮算键用的同一个值
    // （balanceRetryNOf），存储按它取大、不在库里的值上 +1：多实例并发
    // 派发同一分录（#3298）时，过期进程拿到旧键缓存的 400，不会把计数
    // 推过一把还没试过的键——不然另一进程用下一把键已经退成、但还没
    // 落库时，再换一把新键就是重复退款。
    // 同一个推理反过来说就是：键只能往前推，不能往回退（#3776 人审
    // N1）。答过余额不足的键没建出退款，所以往下一把键走是安全的；而
    // 用过的 :b<n> 键可能已经把钱退了出去（调用超时、落记录失败时这
    // 边不知道网关的结果），所以计数到了 n 之后不能再回到 n 以下的
    // 键——退回原键就是拿一把从没用过的键把同一笔钱再退一次。计数放
    // 在退避记录里，靠两条守住：
    // - 写入不往回写：recordRetryableFailure 不管这次失败是不是余额不
    //   足，都带上这一轮实际用的计数，存储在「用过的计数（余额不足再
    //   +1）」与库里的值之间取大（见上）；
    // - 只在整条分录退完后才清：按来源拆分的分录，本轮后面的来源仍按
    //   这一份计数带 :b<n> 调网关，不能一个来源落库就清（见
    //   refundByFundingSource）。
    // 只有余额不足换键：网络错误等其他可重试失败，钱可能其实已经退
    // 出去，必须用原来的键重放才拿得回结果。计数一轮批量读一次
    // （#1101）；读抛错就抛出去、这一轮不派发（同上面作废次数那次
    // 查）：键靠这个计数定，读不到不能猜——猜小了会回到换过的键，那
    // 一把如果其实已经把钱退出去（网络错误），再换到下一把就是重复退
    const attemptsByEntry: ReadonlyMap<string, RefundDispatchAttempt> =
      await deps.repo.listRefundDispatchAttempts(due.map((entry) => entry.id));
    // 这一轮算键用的换键计数：轮初快照与本轮里自己推过的值取大。with
    // BalanceRetrySuffix 与 recordRetryableFailure 都从这里取，两边的值
    // 必然相同
    // 本轮里这条分录的计数被余额不足推到过多少（只存在于这一轮调用里，
    // 多实例约束，不能放模块级）。平时用不上：来源失败会让这条分录本
    // 轮到此为止，不再调后面的来源。只有重试超限转失败（#3635）那一处
    // 不抛出、接着退分录后面的来源——这时库里的计数已经推到「答余额不
    // 足的那把 + 1」，后面的来源如果还按轮初快照带 :b<n>，下一轮却按新
    // 计数带 :b<n+1>：这一轮那把键要是已经把钱退了出去（调用超时、落
    // part 失败），下一轮换到的是一把从没用过的键，就是重复退款
    // （#3776 人审 N1 的同一种情形）。所以本轮内就按推过之后的计数
    // 算，和下一轮用同一把
    const pushedBalanceRetryN = new Map<string, number>();
    const balanceRetryNOf = (entryId: string): number =>
      Math.max(
        attemptsByEntry.get(entryId)?.balanceRetryN ?? 0,
        pushedBalanceRetryN.get(entryId) ?? 0,
      );
    const withBalanceRetrySuffix = (key: string, entryId: string): string => {
      const n = balanceRetryNOf(entryId);
      return n > 0 ? `${key}:b${n}` : key;
    };
    // 已作废退款号重放的限频与退避状态（#3690 决定 3，#3766），一轮一次
    // 批量查（#1101）。命中作废号时按它决定要不要告警，并记下下一次允许
    // 调网关的时间；退避期内这条分录本轮不调网关。状态只放库里，读出来
    // 的这份只存在于这一轮调用里（多实例约束，不能放模块级）。它不是
    // 事实来源（事实在 gateway_refund_voids 与网关事件上）：写失败只多告
    // 警一次、多调一次网关，不影响账
    const replayHolds = await deps.repo.listGatewayRefundReplayHolds(
      due.map((entry) => entry.id),
    );
    // 退避期内（#3766）：上次命中时记的下一次可试时间还没到，且 hold 里
    // 的作废号仍是这条分录的作废号。返回 hold 给调用方打日志
    const replayBackoffHold = (
      entry: LedgerEntry & { jobId: string },
    ): GatewayRefundReplayHold | undefined => {
      const hold = replayHolds.get(entry.id);
      if (
        hold === undefined ||
        now.getTime() >= hold.nextAttemptAt.getTime() ||
        !voidedReferencesByEntry.get(entry.id)?.has(hold.refundId)
      ) {
        return undefined;
      }
      return hold;
    };
    // 网关返回的退款号是这条分录已作废的那笔时返回 true。告警只带三个
    // id，金额、退款号都不写，按限频打；不累加本轮已退、不标 uncertain
    //（重放不动钱，同一 PaymentIntent 后面的分录照常派发）、不算推进
    const isReplayedVoidedRefund = async (
      entry: LedgerEntry & { jobId: string },
      intentId: string,
      reference: string,
    ): Promise<boolean> => {
      if (!voidedReferencesByEntry.get(entry.id)?.has(reference)) {
        return false;
      }
      const next = advanceReplayHold(replayHolds.get(entry.id), {
        ledgerEntryId: entry.id,
        reference,
        now,
      });
      if (next.alert) {
        opsAlert("refund-replayed-voided", {
          ledgerEntryId: entry.id,
          jobId: entry.jobId,
          paymentIntentId: intentId,
        });
      }
      try {
        await deps.repo.saveGatewayRefundReplayHold(next.hold);
        replayHolds.set(entry.id, next.hold);
      } catch (error) {
        // 状态没记上：下一轮照常重试、照常告警。不写成 refund dispatch
        // failed——重放已经识别，分录本身没出错
        console.error(
          `refund replay hold save failed for entry ${entry.id}: ${errorNameOf(error)}`,
        );
      }
      return true;
    };
    const gatewayRefundParts = await deps.repo.listGatewayRefundParts(jobIds);
    for (const part of gatewayRefundParts) {
      const aggregated = partsByEntry.get(part.ledgerEntryId) ?? {
        total: 0,
        intents: new Set<string>(),
      };
      aggregated.total += part.amount;
      aggregated.intents.add(part.paymentIntentId);
      partsByEntry.set(part.ledgerEntryId, aggregated);
    }
    // 每个 PaymentIntent 开轮时已经退出去的金额：整轮冻结，不再累加——
    // 本轮两条路径退出去的都记到下面的 roundRefundedByIntent，两条路径
    // 各扣「落库 + 本轮」两笔（#1996）。口径见 refund-ledger.ts（#2129）：
    // gateway_refunds 加上这一轮开始时已落库的 parts（同一笔 PI 可以两边
    // 都有，只算前者会高估可退余额，#2100 代理验收），再按
    // gateway_refund_events 加网关外退款、减失败的落库退款。落库退款按
    // 本批 Job 一次查出（#1014）：一个 PaymentIntent 只属于一个 Job，
    // 待派发分录涉及的 PI 都在里头，与全表读等价；reference 集合从读
    // 出来的记录里收集，不逐个 PI 查（#1101）。和付款记录缓存一样只
    // 存在于这一轮调用里（多实例约束，不能放模块级）
    const gatewayRefundOutcomes = await deps.repo.listGatewayRefundOutcomes(
      jobIds,
    );
    const gatewayRefunds = gatewayRefundOutcomes.refunds;
    // 开轮快照撕裂（#4027）：due 是最先读的，之后这几次查询之间，别的
    // 进程可能已经把 due 里的某条分录退掉并落库——这里读到的 outcomes /
    // parts 已经含它，余额也已扣过它。照旧处理就是按扣过自己的余额再退
    // 自己：金额和那边发出的不同，同键撞 idempotency_error，被当成可重试
    // 写 Job 级退避（#4021），整个 Job 两轮都没人占位。按这份快照把已经
    // 处理过的分录剔掉，当作别的进程已经处理：不算余额、不调网关、不记
    // 推进，也不归入 refunded / blocked——该 Job 的通知由落库的那边，或
    // 本轮其余分录退满后的占位照常决定（占位在库内核对，不会重复发）。
    // 口径与 listPendingRefundEntries 的「已处理」一致，只看未作废的记录
    //（读出来的 refunds 与 parts 本来就不含作废行）：有一行未作废的
    // gateway_refunds，或未作废的 parts 合计满额。作废过的分录回到待派发，
    // 照常重派；parts 没满额的（拆分退到一半）留在本轮接着退。生产上派发
    // 在 exclusive("advance") 锁里跑，两轮不会交错，这里是并发派发时的
    // 健壮性兜底
    const refundRecordedEntryIds = new Set(
      gatewayRefunds.map((record) => record.ledgerEntryId),
    );
    const dispatchable = due.filter(
      (entry) =>
        !refundRecordedEntryIds.has(entry.id) &&
        (partsByEntry.get(entry.id)?.total ?? 0) < entry.amount,
    );
    const recordedReferences = new Set(
      [...gatewayRefunds, ...gatewayRefundParts].map((record) => record.reference),
    );
    const gatewayRefundEvents = await deps.repo.listGatewayRefundEvents();
    const refundedByIntent = computeRefundedByIntent(
      [...gatewayRefunds, ...gatewayRefundParts],
      gatewayRefundEvents,
      (refundId) => recordedReferences.has(refundId),
    );
    // 已作为 external 事件落库的网关外退款号，都不当补落 reference 的候
    // 选（#2302 代理验收）：
    // - 状态有效的已计入账上已退，核对一致时在「账上已退」那一侧，不可
    //   能是凑出「这次要退的」那笔钱；取它会让下一轮按 reference 把它的
    //   事件也排除，账上已退少算一笔。
    // - 已 failed / canceled 的（网关列表上同一笔通常也不是有效状态，已
    //   被候选条件挡下；两边不一致时由这里挡）：取它会被 refund-ledger
    //   当「失败的落库退款」减掉，同样少算。
    // 拆分路径的 source.refunded 比这里早读一次事件：两次读之间刚落库的
    // external 事件会被这里排除而 source.refunded 没计它，结果落占位、
    // 下一轮多算一笔——方向是多算（最多被封顶写差额），不会多退，和占
    // 位的口径偏差同类；反过来先读事件会变成少算。
    const countedExternalRefundIds = new Set(
      gatewayRefundEvents
        .filter((event) => event.origin === "external")
        .map((event) => event.refundId),
    );
    // 网关退款当前状态是否还没到账（#2945）：pending 与 requires_action
    // 都算（Stripe 受理了、钱没到）；适配器没给 status 的按 succeeded 处理
    const isUndisbursedRefundStatus = (
      status: GatewayRefundStatus | undefined,
    ): status is GatewayRefundStatus =>
      status === "pending" || status === "requires_action";
    // 网关同步判定这笔退款不会到账（#2974）：failed 与 canceled 都算，
    // 与 gateway-refund-events 的首次失败告警、refund-ledger 的读侧回扣
    // 同一状态口径
    const isFailedRefundStatus = (
      status: GatewayRefundStatus | undefined,
    ): status is GatewayRefundStatus =>
      status === "failed" || status === "canceled";
    // 开轮快照（#3946）：每个 PaymentIntent 上已经落库、但网关还没确认
    // 到账的退款金额——之前轮次发出的 pending / requires_action，以及没
    // 有任何事件的 part（#3981）。来源的
    // refunded（同 refundedByIntent 的口径）是封顶口径，这些钱也算已
    // 退：封顶要这样算（钱在网关上处理中，再退会超额），但判「Top-up
    // 退没退满」不能算，钱没到账就标 refunded 是标错（宁可不标，也不
    // 标错）。按 PaymentIntent 累加三类，和 refundedByIntent 计入的是同
    // 一批钱：
    // - 落库的记录，gatewayStatus 是 pending / requires_action；
    // - part，gatewayStatus 是 pending / requires_action，或者为空
    //   （#3981）。状态取自 gateway_refund_events，为空就是这笔
    //   reference 还没有任何事件：派发先写 part、后写 pending 事件，两
    //   步之间（或事件写入失败后）就是这种形状，分不清钱到没到，按在
    //   途扣，和 webhook 侧的标记（markRefundedTopUp）同一条口径——派
    //   发只标不撤；webhook 的撤回不把这种 part 算在途，见
    //   unmarkRefundedTopUp。算已到账的话，本轮新分录同步成功、两笔凑
    //   够实收就标了，那笔的钱却没到（多标）。落库记录（原路径）的状态
    //   为空照旧算已到账：原路径不退 Top-up 的 PI。代价只是漏标：同步成
    //   功、Stripe 的 refund.created 还没落库的 part 也算在途，这一轮不
    //   标，由之后到达的事件补标；重放核对落的占位 reference
    //   （reconciled:<PI>，见 reconcileAlreadyCompleted）永远没有事件，
    //   那个 PI 派发侧一直不标。没有事件的历史数据由 #3952 的 runbook
    //   SQL 兜底补标；
    // - 网关外退款事件（origin=external）里状态是 pending /
    //   requires_action、退款号还不是落库 reference 的——已落库的那笔按
    //   它自己的记录数过一次，这里再数就重复扣减（这个条件只是防重：
    //   已登记的网关外事件就是那条落库记录 JOIN 出来的同一事件）。
    // failed / canceled 不数：refundedByIntent 已经把落库的那笔从已退里
    // 扣回去了。只在按来源拆退的路径里读（见 markTopUpIfFullyRefunded），
    // 只在开轮时建这一次：本轮新落的 part、重放核对补落的 part、以及
    // 补落时加进 recordedReferences 的退款号都不进快照——这些钱不在来源
    // 的 refunded 里，再扣一遍就重复了。和上面几份一样只存在于这一轮
    // 调用里（多实例约束，不放模块级）
    const unsettledByIntent = new Map<string, Cents>();
    const addUnsettled = (paymentIntentId: string, amount: Cents) => {
      unsettledByIntent.set(
        paymentIntentId,
        (unsettledByIntent.get(paymentIntentId) ?? 0) + amount,
      );
    };
    for (const record of gatewayRefunds) {
      if (isUndisbursedRefundStatus(record.gatewayStatus)) {
        addUnsettled(record.paymentIntentId, record.amount);
      }
    }
    for (const part of gatewayRefundParts) {
      if (
        part.gatewayStatus === undefined ||
        isUndisbursedRefundStatus(part.gatewayStatus)
      ) {
        addUnsettled(part.paymentIntentId, part.amount);
      }
    }
    for (const event of gatewayRefundEvents) {
      if (
        event.origin === "external" &&
        !recordedReferences.has(event.refundId) &&
        isUndisbursedRefundStatus(event.status)
      ) {
        addUnsettled(event.paymentIntentId, event.amount);
      }
    }
    // 本轮两条路径已经退出去的金额，按 PaymentIntent 累加，网关一成功
    // 就先记。同一笔 PI 在同一轮可以被两条路径都退到：按分录筛来源之
    // 后，同一个 Job 的分录可以一边走原路径、一边走拆分（分录产生在
    // Top-up 生效前后两边，#1996），两条路径算可退余额时都扣这张表——
    // 原路径在 refundedByIntent（落库）之外再扣它，拆分路径在来源
    // refunded（落库）之外扣它。不扣的话交叠的第二条会照没扣的余额调
    // 网关，超出实收被拒（fake 与 Stripe 同样拒），按「refund dispatch
    // failed」告警、下一轮按落库记录重算；扣了当轮就封顶，不用等下一
    // 轮，两条路径也不会互相多退
    const roundRefundedByIntent = new Map<string, Cents>();
    // 本轮已退金额不确定的 PaymentIntent：网关调用抛错（例如超时，钱可能
    // 其实已经退出去），或者退款成功但记录没落下。本轮跳过它剩下的分录
    // （不调网关；被挡的分录打一条「refund deferred」，两条路径同口径；
    // 因可重试的网关失败进退避的 Job 例外——它排在后面的分录在循环顶部
    // 按 backoffJobs 静默跳过，#3635），下一轮按落库的记录重算——否则
    // 后面的分录会
    // 按没扣掉这笔的余额去退，下一轮重放时同一个幂等键的金额也会变
    const uncertain = new Set<string>();
    // 本轮有分录因可重试的网关失败记了退避的 Job（#3635；到上限转失败
    // 的那一轮也在内）：它排在后面的分录本轮不派发、也不打日志（退避按
    // Job 生效，下一轮它们整个被查询排除，本轮同口径；转失败那一轮则留
    // 到下一轮按落库记录重算——查到自家退款时那笔 PI 仍按不确定处理，
    // 接着派发要么打「refund deferred」、要么按没扣掉这笔的余额去退）。
    // 只在记退避的那一轮有效，闭包局部变量，不放模块级（多实例约束）
    const backoffJobs = new Set<string>();
    // 「refund dispatch failed」告警（#863）：只写分录 id、job id、
    // PaymentIntent id 与错误类型——message、金额可能含隐私。PaymentIntent
    // id 只有一种情况拿不到——查付款记录这一步就抛错，这时不写这个字段。
    // 分录级兜底与重试超限（#3635）共用，两处格式一致
    const logDispatchFailure = (
      error: unknown,
      entry: LedgerEntry & { jobId: string },
      paymentIntentId: string | undefined,
    ): void => {
      const paymentIntentPart =
        paymentIntentId === undefined
          ? ""
          : `, paymentIntent ${paymentIntentId}`;
      console.error(
        `refund dispatch failed for entry ${entry.id} (job ${entry.jobId}${paymentIntentPart}): ${errorNameOf(error)}${gatewayErrorDetail(error)}`,
      );
    };
    // 钱确定没退出去、按「网关同步 failed」落库时用的合成退款号与状态：
    // Stripe 拒绝创建退款（#3633）与重试超限（#3635）共用。带时间戳，
    // 事件主键不冲突、作废重派后再转失败也不冲突；createdAt 取本轮时钟，
    // 满 24 小时作废的判断才对得上派发时钟
    const synthesizeFailedRefund = (
      entry: LedgerEntry & { jobId: string },
      cause: "rejected" | "retry_exhausted",
    ): { reference: string; status: GatewayRefundStatus; createdAt: Date } => ({
      reference: `${cause}_${entry.id}_${now.getTime()}`,
      status: "failed",
      createdAt: now,
    });
    // 可重试的网关失败（#3635；不是拒绝、也不是「已全额退款」的重放）记
    // 一次退避，返回累计失败次数。读旧次数是为了先算出下次重试时间（端口
    // 的 record 要它当输入），超限与否以库里累加后的次数为准。读或写自己
    // 抛错只记一行日志：退避状态不是事实来源，记不上无非是下一轮照旧重
    // 试、多调一次网关，不能盖掉网关失败这件事本身。只写 id 与错误类型
    const recordRetryableFailure = async (
      entry: LedgerEntry & { jobId: string },
      error: unknown,
      paymentIntentId: string,
    ): Promise<number> => {
      // 平台余额不足（#3776）是暂时的，同样走退避；但第一次遇到时打一次
      // 运营告警——不然充值之前会一直静默重试。「第一次」按库里上一条
      // 记录的错误类别判断，不按次数：先遇网络错误、后遇余额不足的那
      // 一次也要告警。读旧记录抛错时看不出是不是第一次，按第一次处理、
      // 照样告警（宁可多报一条，也不静默）。去重状态只能在库里，不能放
      // 进程内存（多实例）。告警只带三个 id，不带金额和错误 message。
      // 卡支付余额不足时 Stripe 不报这个错，而是先建一笔 pending 退款，
      // 所以这条告警主要覆盖非卡支付与 Connect 的情形。
      // 换键计数只能往前推（见 withBalanceRetrySuffix）：不管这次失败
      // 是不是余额不足，都带上这一轮实际用的计数（算键时的同一个值
      // balanceRetryNOf），由存储取大——余额不足推到「那把 + 1」，别的
      // 失败至少保持在那把。计数不取自上面读到的旧记录：这一行被别的
      // 进程清掉后重新记时，写回 0 就会让下一轮用从没用过的原键，而
      // 这轮用的键可能已经把钱退了；读旧记录失败也照样算得对
      const balanceInsufficient = isRefundBalanceInsufficientError(error);
      let previous: Awaited<
        ReturnType<Repository["getRefundDispatchAttempt"]>
      > = null;
      try {
        previous =
          (await deps.repo.getRefundDispatchAttempt(entry.id)) ?? null;
      } catch (readError) {
        console.error(
          `refund dispatch attempt read failed for entry ${entry.id} (job ${entry.jobId}): ${errorNameOf(readError)}`,
        );
      }
      const previousAttempts = previous?.attempts ?? 0;
      if (
        balanceInsufficient &&
        previous?.lastErrorKind !== "balance_insufficient"
      ) {
        opsAlert("refund-balance-insufficient", {
          ledgerEntryId: entry.id,
          jobId: entry.jobId,
          paymentIntentId,
        });
      }
      let attempts = previousAttempts + 1;
      // 这次调网关用的计数（算键时的同一个值）
      const balanceRetryNUsed = balanceRetryNOf(entry.id);
      let recorded = false;
      try {
        attempts = (
          await deps.repo.recordRefundDispatchAttempt({
            ledgerEntryId: entry.id,
            jobId: entry.jobId,
            nextAttemptAt: new Date(
              now.getTime() +
                Math.min(
                  REFUND_RETRY_BASE_MS * 2 ** (previousAttempts),
                  REFUND_RETRY_MAX_INTERVAL_MS,
                ),
            ),
            // 余额不足按 Stripe 的错误码记（固定值），别的仍是错误类型名
            errorKind: balanceInsufficient
              ? "balance_insufficient"
              : errorNameOf(error),
            at: now,
            balanceRetryNUsed,
            balanceInsufficient,
          })
        ).attempts;
        recorded = true;
      } catch (writeError) {
        console.error(
          `refund dispatch attempt record failed for entry ${entry.id} (job ${entry.jobId}): ${errorNameOf(writeError)}`,
        );
      }
      // 库里的计数推成功了，本轮里跟着推（见 pushedBalanceRetryN）。写失
      // 败时库里的计数没动，本轮后面的来源仍按快照算，下一轮重放同一
      // 把键
      if (recorded && balanceInsufficient) {
        pushedBalanceRetryN.set(entry.id, balanceRetryNUsed + 1);
      }
      return attempts;
    };
    // 重试超限（累计满 15 次）仍失败后的去向（#3635）：不再重试。可重试
    // 错误可能其实已经退了钱（例如超时），所以先向网关核对这笔 PI 上
    // 有没有本分录自家的有效退款——认法同 reconcileAlreadyCompleted 的
    // ownRefund（metadata 带分录 id、挂本 PI、succeeded / pending；只看
    // metadata，不看幂等键，所以余额不足换过键也认得出）：
    // - found：钱退了只是没记上，用那笔退款的退款号与状态照常落库；
    // - notFound：钱没退出去，合成 failed 走拒绝（#3633）同一条落库路径
    //   （事件与 refund-failed 告警由落库路径自己发）；
    // - unknown：核对本身抛错（listRefunds 网关故障），已退金额不确定，
    //   本轮放弃，退避记录留着、到点再试。
    // 退避记录不在这里清：found 与 notFound 都会走到落库成功后的那一步
    const exhaustedRetryRefund = async (
      entry: LedgerEntry & { jobId: string },
      paymentIntentId: string,
    ): Promise<
      | {
          kind: "found" | "notFound";
          reference: string;
          status: GatewayRefundStatus;
          createdAt: Date | undefined;
        }
      | { kind: "unknown" }
    > => {
      let gatewayRefunds: GatewayRefundInfo[];
      try {
        gatewayRefunds = await deps.payments.listRefunds(paymentIntentId);
      } catch (reconcileError) {
        console.error(
          `refund retry exhausted reconcile failed for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${paymentIntentId}): ${errorNameOf(reconcileError)}`,
        );
        return { kind: "unknown" };
      }
      const ownRefund = findOwnGatewayRefund(
        gatewayRefunds,
        entry.id,
        paymentIntentId,
      );
      if (ownRefund === undefined) {
        return {
          kind: "notFound",
          ...synthesizeFailedRefund(entry, "retry_exhausted"),
        };
      }
      // 网关的退款列表不带创建时间：落事件时退回本轮时钟
      return {
        kind: "found",
        reference: ownRefund.id,
        status: ownRefund.status,
        createdAt: undefined,
      };
    };
    // 退款记录落库成功后清掉这条分录的退避记录（#3635）：分录退完了，
    // 留着的话作废重派后第一次失败就直接到上限。清失败只记一行日志：
    // 钱已经退了、记录也落了，不能把已落库的成功变成失败；行过期为过去
    // 时刻后不再排除任何 Job，留着只是这一种情形下的隐患
    // （#3776 人审 N1：清的前提是整条分录退完。按来源拆分的分录里换键
    // 计数按分录记，一个来源落库就清，下一轮没退完的来源会退回到用过的
    // 键之前，见 refundByFundingSource）
    const clearRetryBackoff = async (
      entry: LedgerEntry & { jobId: string },
    ): Promise<void> => {
      try {
        await deps.repo.clearRefundDispatchAttempt(entry.id);
      } catch (clearError) {
        console.error(
          `refund dispatch attempt clear failed for entry ${entry.id} (job ${entry.jobId}): ${errorNameOf(clearError)}`,
        );
      }
    };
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
    ): Promise<boolean> => {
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
        // 已经退过钱：原路径的 gateway_refunds 已写成，这条分录下一轮会被
        // 跳过，差额标记只能人工补；拆分路径的 parts 不满额，下一轮会按
        // 落库的 parts 重算、再写一次差额（写不成就每轮告警一次）。两种
        // 都必须在这里告警。只写错误类型，不写金额和 message
        const errorName = errorNameOf(error);
        console.error(
          `refund shortfall record failed for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${paymentIntentId}): ${errorName}`,
        );
        // 差额没写成：调用方按失败阻断，不进「只因写差额」的吸收判断
        return false;
      }
      // 插入成功才算推进（refundedAmount=0 时插入失败会在上面抛出，到
      // 不了这里）；插入失败时本轮不算，让 stalled 告警能反映积压
      advanced = true;
      // 不写金额和错误 message：只凭分录 id、job id、PaymentIntent id 查库
      console.error(
        `refund capped for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${paymentIntentId}): shortfall recorded for manual handling`,
      );
      return true;
    };
    // 网关同步返回未到账状态时的事件记录（#2945、#2974）：按实际状态记
    // 事件。主键是退款号，refund.created webhook 之后写同一行同状态无副
    // 作用。at 用网关退款创建时间而不是规则时钟：存储的乱序守卫是
    // updated_at <= at 才覆盖，规则时钟可能晚于随后到达的 refund.updated
    // 事件时间，把 succeeded 当成旧事件丢掉、通知永远不发。写失败只打
    // 一行日志（只带分录 id 与退款号，不带金额与错误 message）——不算
    // 派发失败、不进 blockedJobs、不影响 advanced：pending 侧由 webhook
    // 入口兜（#2947），failed / canceled 侧落库记录还在、读侧照常回扣
    //（#2974）
    const recordUnsettledRefundEvent = async (input: {
      entry: LedgerEntry & { jobId: string };
      paymentIntentId: string;
      amount: Cents;
      reference: string;
      status: GatewayRefundStatus;
      createdAt: Date | undefined;
    }): Promise<void> => {
      try {
        if (isFailedRefundStatus(input.status)) {
          // failed / canceled（#2974）：按已有的失败处理路径走——调 core
          // 的 recordGatewayRefundEvent（带 ledgerEntryId 记成 platform），
          // 首次转失败告警财务，已退口径由 refund-ledger 读事件回扣；
          // 不自动重新派发，恢复靠 Operator 作废后重派
          await recordGatewayRefundEvent(deps, {
            refundId: input.reference,
            paymentIntentId: input.paymentIntentId,
            amount: input.amount,
            status: input.status,
            ledgerEntryId: input.entry.id,
            at: input.createdAt ?? now,
          });
          return;
        }
        // pending / requires_action（#2945）：先落一条 origin=platform、
        // status=实际状态的事件（#2946 详情页显示「退款处理中」、#2947
        // webhook 确认后补发通知用）
        await deps.repo.recordGatewayRefundEvent({
          refundId: input.reference,
          paymentIntentId: input.paymentIntentId,
          amount: input.amount,
          origin: "platform",
          status: input.status,
          at: input.createdAt ?? now,
        });
      } catch (error) {
        console.error(
          `refund ${isFailedRefundStatus(input.status) ? "failed" : "pending"} event record failed for entry ${input.entry.id} (reference ${input.reference}): ${errorNameOf(error)}`,
        );
      }
    };
    // 本轮确定到账的退款，按 PaymentIntent 累加（#3781）：只在网关对这一
    // 笔回 succeeded（没给 status 的同样按 succeeded）时记，pending /
    // requires_action（钱没到）与 failed / canceled（不会到）都不记。与
    // roundRefundedByIntent 分开：那一份是封顶口径，同步 failed /
    // rejected 也累加，拿它判「补付退没退满」会虚高——同一笔 PI 上前一
    // 条分录同步失败时，没退满的补付会被误标成 refunded。只在按来源拆
    // 退的路径里读（原路径不退 Top-up 的 PI）；闭包局部变量，不放模块
    // 级（多实例约束）
    const roundSucceededByIntent = new Map<string, Cents>();
    // 一笔退款落了记录之后调用（#3781，VAR-015 派发路径；正常派发与重放
    // 核对两处）：先把这一笔记进本轮确定到账的累计，再看这笔来源是不
    // 是退满的 Top-up——确定到账的累计（开轮时已到账的 refunded 加本
    // 轮确定到账的）达到实收（amount + fee + paymentFee）就调
    // markTopUpRefunded，退款凭据写这一笔的网关退款号；只退了一部分的
    // 不改状态。「已到账」的口径（#3946，和本轮一致）：之前轮次已落库、
    // 但网关还没确认的退款不算退满——pending / requires_action 的，以及
    // 网关状态为空的（#3981：没有任何事件，派发两步写之间、或 pending
    // 事件写入失败后就是这种形状，按在途算，口径见 unsettledByIntent）
    // ——它们在开轮的 refunded 里，按开轮快照 unsettledByIntent 扣掉再
    // 比。例如第一轮退 500 网关回 pending、第二轮退 762 同步成功，合计
    // 等于实收 1262 也不标（宁可不标，也不标错）：下一轮可退额是 0，派
    // 发这边不会再回来标，到账后由退款 webhook 那条路径补标（#3947）。
    // 落库记录（原路径）网关状态为空的照旧算已到账。
    // 正常派发传进来的金额与退款号都是落库那条 part 的
    // （recordGatewayRefundPart 幂等返回的记录，#3945）：库里落的与这次
    // 发出的对不上时按库里的算，标记与 gateway_refund_parts 不脱节。
    // 不区分 Top-up 的 kind（#3685 的决定）：Price Change 与 Variation
    // 一样，Abandonment 写的退款分录经派发退满同样标。标 refunded 不
    // 影响派发：已经是 refunded（返回 false）静默跳过，抛错只打一行日
    // 志，分录照常推进、返回值不变。这里只标不撤回（#3952 的代拍板）：
    // 派发只在发出退款的那一刻知道网关状态，拿不到「后来失败了」的信
    // 号；网关事后报 failed / canceled 的由退款 webhook 撤回 applied
    // （gateway-refund-events.ts 的 unmarkRefundedTopUp）。撤回只把
    // pending / requires_action 算在途，网关状态为空的 part 按已到账计，
    // 和这里的标记不对称（错撤回会多退，原因见那里）。撤回后那笔 part
    // 作废重派成功时这里重新标、退款凭据是新那笔的。
    // 已知缺口，由后续议题处理、本片不做：撤回抛错、Stripe 重投之前那
    // 笔 part 已作废重派成功的，这里返回 false 不覆盖，重投时已确认的
    // 又够了、不撤回，refund_reference 仍是作废的那笔；这里抛错、或重
    // 放核对没有网关退款号（落占位 reference，见
    // reconcileAlreadyCompleted）时没有下一轮补标
    const markTopUpIfFullyRefunded = async (input: {
      entry: LedgerEntry & { jobId: string };
      source: JobFundingSource;
      /**
       * 记进本轮确定到账累计的金额：正常派发传落库那条 part 的金额；重
       * 放核对补落时拿不到落库记录（record 返回 unknown），传这次要退的
       * 金额。
       */
      amount: Cents;
      /** 写进退款凭据的网关退款号。 */
      reference: string;
      /** 网关对这一笔给的状态。 */
      status: GatewayRefundStatus | undefined;
    }): Promise<void> => {
      const { source, amount, status } = input;
      if (isUndisbursedRefundStatus(status) || isFailedRefundStatus(status)) {
        return;
      }
      const succeededThisRound =
        (roundSucceededByIntent.get(source.paymentIntentId) ?? 0) + amount;
      roundSucceededByIntent.set(source.paymentIntentId, succeededThisRound);
      if (source.kind !== "top_up" || source.topUpId === undefined) {
        return;
      }
      const settledBeforeRound =
        source.refunded - (unsettledByIntent.get(source.paymentIntentId) ?? 0);
      if (settledBeforeRound + succeededThisRound < source.amount) {
        return;
      }
      try {
        await deps.repo.markTopUpRefunded(source.topUpId, input.reference);
      } catch (error) {
        // 只写错误类型与三个 id，不写金额和错误 message。不往上抛：
        // 钱已经退了、part 也落了，补付的状态留给人工按日志补标
        console.error(
          `top-up refunded mark failed for top-up ${source.topUpId} (job ${input.entry.jobId}, paymentIntent ${source.paymentIntentId}): ${errorNameOf(error)}`,
        );
      }
    };
    // 幂等键过期后的重放：网关答「这笔已全额退款」（端口错误
    // RefundAlreadyCompletedError，#1341），钱多半是已经退过——但账上
    // 也可能有一笔不知道的网关外退款（Stripe 后台手工退、webhook 漏
    // 掉），不能直接当成退完。向网关核对（listRefunds，列表接口强一
    // 致）这笔 PaymentIntent 实际已退的金额（succeeded 与 pending 之
    // 和），和账上口径（已落库已退 + 这次要退的）比：一致就当作本轮
    // 退完、把退款记录补上；对不上说明这笔 PI 的退款状态已经说不清，
    // 写差额记录终止重试并告警（refundedAmount 是这条分录在本 PI 之前
    // 各来源已退的合计：原路径 0，拆分路径是之前的 parts 加本轮已退的
    // 来源，和拆分路径其他差额同口径）。差额记录挂的 PI 和拆分路径其他
    // 差额同口径（#2088）：拆分路径挂首次付款的 PI（调用方传
    // shortfallPaymentIntentId；Job 没有首次付款来源时退回本次核对的
    // PI），原路径就是本次核对的 PI。告警的 paymentIntentId 是差额挂的
    // PI，sourcePaymentIntentId 是本次核对（出问题）的 PI，uncertain 也
    // 记它。核对本身抛错（listRefunds 网关故障）或 refundedAmount 为 0
    // 的差额记录写不成：抛回调用方按「refund dispatch failed」兜底、下
    // 一轮重试，不当成已核对完
    const reconcileAlreadyCompleted = async (input: {
      entry: LedgerEntry & { jobId: string };
      paymentIntentId: string;
      /** 对不上时差额记录挂的 PI：拆分路径传首次付款的 PI（#2088），不传时挂 paymentIntentId。 */
      shortfallPaymentIntentId?: string;
      /** 这次重放要退的金额：核对基准 = 账上已退 + 它。 */
      toRefund: Cents;
      /** 账上口径的已退金额（两条路径各用自己的：原路径 refundedByIntent 加本轮已退，拆分路径来源 refunded 加本轮已退）。 */
      refundedOnLedger: Cents;
      /** 这条分录在本 PI 之前各来源已退的合计，对不上时写进差额记录的 refundedAmount：原路径 0，拆分路径 entry.amount - remaining。 */
      refundedForEntry: Cents;
      /** 补落退款记录：原路径写 gateway_refunds、拆分路径写 gateway_refund_parts。 */
      record: (reference: string) => Promise<unknown>;
      /**
       * 补落成功后回调（#3781），带上补落的那笔网关退款号与它在网关上的
       * 状态；只有拆分路径传（把退满的 Top-up 标成 refunded）。补落的是
       * 占位 reference 时没有网关退款号可给，不回调。
       */
      onRecorded?: (recorded: {
        reference: string;
        status: GatewayRefundStatus;
      }) => Promise<void>;
    }): Promise<ReconcileOutcome> => {
      const {
        entry,
        paymentIntentId,
        toRefund,
        refundedOnLedger,
        refundedForEntry,
      } = input;
      const gatewayRefunds = await deps.payments.listRefunds(paymentIntentId);
      // 端口约定 listRefunds 只返回本 PI 的退款（真实实现与 Fake 版都按
      // PI 查），合计这里再按 PI 过滤一道只是防御：万一混进别的 PI 的行
      // （测试用 mock 造得出来），不能抬高了合计、也不能被当成下面的
      // ownRefund——ownRefund 一直按 PI 过滤
      const gatewayTotal = gatewayRefunds
        .filter(
          (refund) =>
            refund.paymentIntentId === paymentIntentId &&
            (refund.status === "succeeded" || refund.status === "pending"),
        )
        .reduce((total, refund) => total + refund.amount, 0);
      // 网关上这笔 PI 里本分录自家发的有效退款（metadata 带分录 id，
      // #1474）。只认 succeeded / pending（#2210 代理验收）：已 failed /
      // canceled 的自家退款不计入合计，它的退款号一旦落成 reference，
      // refund-ledger 会按「失败的落库退款」把金额减掉，账上已退被少算、
      // 同一 PI 后面的分录可能被误判一致。对不上时它决定告警的
      // ownRefundFound，一致时它是补落的 reference
      const ownRefund = findOwnGatewayRefund(
        gatewayRefunds,
        entry.id,
        paymentIntentId,
      );
      if (gatewayTotal !== refundedOnLedger + toRefund) {
        // 对不上：写差额记录终止重试，交人工。告警放在差额写成之后
        // （同「refund capped」的道理）：差额写不成时抛回去兜底、下一
        // 轮重试，不会每轮重复告警。告警带分录 id、差额 PI
        // （paymentIntentId）、来源 PI（sourcePaymentIntentId）和
        // ownRefundFound，金额、message 都不写，处理的人凭 id 查库对账。
        // refundedForEntry 大于 0（拆分路径之前的来源已退过）时差额写
        // 不成不会抛（recordShortfall 只打日志）：告警与 uncertain 照常，
        // 下一轮按落库的 parts 重算、重放撞同一个错再核对一次——和拆分
        // 差额「写不成就每轮告警一次」同一口径。ownRefundFound 只是标志
        // （网关上已有本分录自家的有效退款），处理的人据此避免按差额再
        // 退一遍；字段顺序即输出顺序
        const shortfallIntentId =
          input.shortfallPaymentIntentId ?? paymentIntentId;
        await recordShortfall(entry, shortfallIntentId, refundedForEntry);
        opsAlert("refund-reconcile-mismatch", {
          ledgerEntryId: entry.id,
          paymentIntentId: shortfallIntentId,
          sourcePaymentIntentId: paymentIntentId,
          ownRefundFound: ownRefund ? "yes" : "no",
        });
        uncertain.add(paymentIntentId);
        return "mismatch";
      }
      // 一致：网关已退的就是账上已退加这次要退的，当作本轮退完。
      // reference 优先用上面找到的自家有效退款——同一条分录拆分到同一
      // PI 只有一份。查不到自家退款时（#2221）：合计里恰好一笔「有效状
      // 态、没有分录 id（网关外退款）、挂本 PI、退款号还没被落库记录用
      // 掉」且金额等于这次要退的退款，就用它的退款号——之后那笔退款的
      // 事件（origin=external）到达时，refund-ledger 按退款号已是落库
      // reference 排除，账上已退不翻倍，事件之后 failed 也能把已退减回。
      // 开轮时已作为 external 事件计入账上已退的退款排除（#2302 代理
      // 验收，推翻 #2211 拆票时「不排除」的取舍）：核对一致说明合计 = 账上
      // 已退 + 这次要退的，它已在账上那一侧，凑出这次要退的是别的钱；
      // 取它的退款号会让下一轮按 reference 把它的事件也排除，账上已退少
      // 算一笔，同一 PI 后面的分录再撞「已全额退款」会被误判一致、吞掉
      // 本该写的差额。候选为 0 笔或多于 1 笔
      // （说不清合计是哪笔钱凑的）用 reconciled:<PI> 占位，处理的人凭前
      // 缀能看出这条记录来自对账而非直接派发，占位时的口径偏差见
      // runbook「幂等键过期后重放」
      let reference: string;
      // 补落的那笔网关退款（自家的有效退款，或唯一候选的网关外退款）：
      // 退款号与状态在补落成功后交给 onRecorded（#3781）；落占位时没有
      let recordedRefund:
        | { id: string; status: GatewayRefundStatus }
        | undefined = ownRefund;
      if (ownRefund !== undefined) {
        reference = ownRefund.id;
      } else {
        const externalCandidates = gatewayRefunds.filter(
          (refund) =>
            refund.paymentIntentId === paymentIntentId &&
            (refund.status === "succeeded" || refund.status === "pending") &&
            refund.ledgerEntryId === undefined &&
            !recordedReferences.has(refund.id) &&
            !countedExternalRefundIds.has(refund.id) &&
            refund.amount === toRefund,
        );
        // 候选恰有一笔时，补落的就是它（退款号与状态交给 onRecorded）
        const recordedCandidate =
          externalCandidates.length === 1 ? externalCandidates[0] : undefined;
        if (recordedCandidate !== undefined) {
          recordedRefund = recordedCandidate;
          reference = recordedCandidate.id;
        } else {
          reference = `reconciled:${paymentIntentId}`;
        }
      }
      // 与正常路径同序：先累计本轮已退再落记录，同一 PaymentIntent
      // 后面的封顶按扣掉这笔算
      roundRefundedByIntent.set(
        paymentIntentId,
        (roundRefundedByIntent.get(paymentIntentId) ?? 0) + toRefund,
      );
      // 补落单独兜住：钱确实退了、只是没记上，下一轮重放同一幂等键
      // 会再核对一次、再补落，自愈；本轮把它当 uncertain，同一 PI
      // 剩下的分录跳过
      try {
        await input.record(reference);
      } catch (error) {
        const errorName = errorNameOf(error);
        console.error(
          `refund succeeded but record failed for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${paymentIntentId}, reference ${reference}): ${errorName}`,
        );
        uncertain.add(paymentIntentId);
        return "recordFailed";
      }
      // 补落成功：本轮算有推进（recordFailed 不算，下一轮重放再核对）
      advanced = true;
      // 这条分录若因可重试的失败退避过，退避记录由调用方在补落成功后
      // 一并清掉（#3635）。不在这里清：按来源拆分的分录这时可能还有
      // 来源没退，要等整条分录退完（#3776 人审 N1）
      // 自家的有效退款还没到账（pending / requires_action，#2945）时该
      // Job 同样不发本轮的 jobRefunded：钱没到账，等 webhook 确认
      // succeeded 后由那个入口补发（#2947）。金额判断与上面的
      // succeeded/pending 过滤不改——pending 计入合计的口径不变
      if (
        ownRefund !== undefined &&
        isUndisbursedRefundStatus(ownRefund.status)
      ) {
        pendingJobs.add(entry.jobId);
      }
      // 退款号记进本轮已用掉的集合（#2221）：同一轮同一 PI 后面的分录再
      // 核对时不再把它当候选，不会两条分录落同一个 reference。对开轮时
      // 已算完的 refundedByIntent 没有影响——这笔钱刚补落进落库记录，本
      // 来就在「账上已退 + 本轮已退」的封顶口径里（roundRefundedByIntent
      // 已在落库前累加）
      recordedReferences.add(reference);
      // 拆分路径据此把退满的 Top-up 标成 refunded（#3781）：退款号与它在
      // 网关上的状态原样交给回调，自家退款还是 pending / requires_action
      // （钱没到）时回调里不标，到账后由退款 webhook 那条路径补标
      // （#3947）。占位 reference 不是网关的退款号：不回调，补付保持
      // applied（已知缺口，见 markTopUpIfFullyRefunded）
      if (recordedRefund !== undefined && input.onRecorded !== undefined) {
        await input.onRecorded({
          reference: recordedRefund.id,
          status: recordedRefund.status,
        });
      }
      return "recorded";
    };
    // 有 applied Top-up 的 Job：一条分录按资金来源顺序（最新 Top-up 在
    // 先、首次付款最后，端口已排好）拆着退。parts 是这条分录已拆退的
    // 合计与退过的 PI；网关抛错抛回给分录级的兜底按「refund dispatch
    // failed」告警。返回退满并落库（remaining 归零，#2886）、只因写差额
    // 被挡（差额已写成，#3717）还是被失败挡住：deferred、重放核对没对上、
    // 网关失败、作废重放、落记录失败、差额写不成与防御分支都返回
    // "blocked"，调用方按它把该 Job 归入 refunded / shortfallByJob / blocked
    const refundByFundingSource = async (
      entry: LedgerEntry & { jobId: string },
      sources: readonly JobFundingSource[],
      parts: { total: Cents; intents: Set<string> } | undefined,
    ): Promise<"refunded" | "shortfall" | "blocked"> => {
      let remaining = entry.amount - (parts?.total ?? 0);
      // 这条分录的 parts 已合计满额：整条已处理。已处理集合
      // （listGatewayRefundEntryIds）已把满额分录并进来，正常走不到这里，
      // 防御
      if (remaining <= 0) {
        return "blocked";
      }
      // 差额记录的 paymentIntentId 放首次付款的 PI（#2088）：表里这一列
      // 只能放一个，而来源顺序里首次付款排最后（端口排好），所有来源退
      // 完还不够时最后走到的一笔就是它（Top-up 都已耗尽）。本轮没有来源
      // 可退（sources 不会为空：走这条路径的 Job 至少有一笔 Top-up）时
      // 保持 undefined。重放核对对不上时同一口径，差额也挂首次付款的
      // PI（见 reconcileAlreadyCompleted 的 shortfallPaymentIntentId）
      const initialPaymentIntentId = sources.find(
        (source) => source.kind === "initial_payment",
      )?.paymentIntentId;
      let shortfallIntentId: string | undefined;
      for (const source of sources) {
        if (remaining === 0) {
          break;
        }
        shortfallIntentId = source.paymentIntentId;
        // 这条分录已经退过这笔来源（中途失败的续退）：份额已记上，跳过
        if (parts?.intents.has(source.paymentIntentId)) {
          continue;
        }
        // 本轮这个 PaymentIntent 的已退金额不确定（前面分录的网关调用
        // 抛错或落记录失败）：本轮放弃这条分录剩下的来源，不调网关、差
        // 额也不记，下一轮按落库的记录重算。不能跳过它接着退后面的来源：
        // 一条分录只按来源顺序的前缀推进，否则下一轮这笔来源恢复可退时
        // 分录会改从它退、换了幂等键，本轮在后面来源上抛错（钱可能已退）
        // 的那个键永远不再重放，就是重复退款（#2100 代理验收）
        if (uncertain.has(source.paymentIntentId)) {
          // 被挡住的分录每轮打一条日志（#2100 代理验收，以前静默）：只带
          // 分录与 PaymentIntent 两个 id，处理的人能看出这条分录本轮卡在
          // 哪笔 PI 上、为什么没有推进
          console.error(
            `refund deferred for entry ${entry.id} (paymentIntent ${source.paymentIntentId}): refunded amount uncertain this round`,
          );
          return "blocked";
        }
        // 这笔来源还剩下的可退额 = 实收 − 落库已退 − 本轮已退，下限 0
        const refundable = Math.max(
          source.amount -
            source.refunded -
            (roundRefundedByIntent.get(source.paymentIntentId) ?? 0),
          0,
        );
        const toRefund = Math.min(remaining, refundable);
        if (toRefund === 0) {
          continue;
        }
        // 退避期内（#3766）：上次调网关拿回的是已作废的旧退款号，还没到
        // 下一次可试时间——本轮不调网关，和重放命中时一样放弃这条分录剩下
        // 的来源（只按来源顺序的前缀推进）。不写 part、不标 uncertain（同一
        // PaymentIntent 上后面的分录照常派发）、不算推进；到点用同一把键
        // 重试
        const backoffHold = replayBackoffHold(entry);
        if (backoffHold !== undefined) {
          console.error(
            `refund deferred for entry ${entry.id} (paymentIntent ${source.paymentIntentId}): replayed voided refund, backing off until ${backoffHold.nextAttemptAt.toISOString()}`,
          );
          return "blocked";
        }
        paymentIntentId = source.paymentIntentId;
        let reference: string;
        let refundStatus: GatewayRefundStatus | undefined;
        let refundCreatedAt: Date | undefined;
        try {
          ({ reference, status: refundStatus, createdAt: refundCreatedAt } =
            await deps.payments.refund({
              paymentIntentId: source.paymentIntentId,
              amount: toRefund,
              idempotencyKey: withBalanceRetrySuffix(
                withVoidSuffix(
                  `${entry.id}:${source.paymentIntentId}`,
                  voidCountsByEntry.get(entry.id)?.parts.get(
                    source.paymentIntentId,
                  ) ?? 0,
                ),
                entry.id,
              ),
              // 分录 id 写进网关退款的 metadata，对账用（#1474）
              ledgerEntryId: entry.id,
            }));
        } catch (error) {
          // 幂等键过期后的重放（#2131）：网关答「这笔已全额退款」时不当
          // 成失败——向网关核对这笔来源的 PI 实际已退金额，一致当作这
          // 份退完（记进本轮已退、按网关那笔退款补落 part）、续退分录
          // 剩下的来源；对不上（差额已写、告警已打）或补落没写成，本
          // 条分录剩下的来源本轮放弃，下一轮按落库记录重算（recordFailed
          // 的下一轮重放同一幂等键会再核对一次、再补落）
          if (error instanceof RefundAlreadyCompletedError) {
            let reconciled: ReconcileOutcome;
            try {
              reconciled = await reconcileAlreadyCompleted({
                entry,
                paymentIntentId: source.paymentIntentId,
                // 差额挂首次付款的 PI（#2088）；Job 没有首次付款来源时
                // （端口允许）undefined，退回挂本来源的 PI
                shortfallPaymentIntentId: initialPaymentIntentId,
                toRefund,
                refundedOnLedger:
                  source.refunded +
                  (roundRefundedByIntent.get(source.paymentIntentId) ?? 0),
                // 这条分录在本来源之前已退的合计（之前的 parts 加本轮
                // 已退的来源）：对不上时差额记录照拆分路径的口径写它
                refundedForEntry: entry.amount - remaining,
                record: (reference) =>
                  deps.repo.recordGatewayRefundPart({
                    ledgerEntryId: entry.id,
                    jobId: entry.jobId,
                    paymentIntentId: source.paymentIntentId,
                    amount: toRefund,
                    reference,
                    createdAt: now,
                  }),
                // 累计金额仍是这次要退的 toRefund：上面的 record 不返回
                // 落库记录，拿不到库里的金额（正常派发用落库那条 part
                // 的，#3945）；退款号是网关那笔退款的，状态是它在网关上的
                onRecorded: ({ reference, status }) =>
                  markTopUpIfFullyRefunded({
                    entry,
                    source,
                    amount: toRefund,
                    reference,
                    status,
                  }),
              });
            } catch (reconcileError) {
              // 核对本身抛错：已退金额不确定，与普通网关错误同口径——
              // 标记 uncertain 再抛给分录级的兜底告警，下一轮重试
              uncertain.add(source.paymentIntentId);
              throw reconcileError;
            }
            if (reconciled === "recorded") {
              remaining -= toRefund;
              // 整条分录随这笔补落退完，才清退避记录（道理同下面落
              // part 之后那一步，#3776 人审 N1）
              if (remaining === 0) {
                await clearRetryBackoff(entry);
              }
              continue;
            }
            return "blocked";
          }
          // Stripe 明确拒绝创建退款（#3633）：钱确定没退出去，不算
          // uncertain——同一 PaymentIntent 后面的分录照常派发。拒绝不因
          // 重试改变，当成本次调用同步返回 failed 处理：合成退款号（带
          // 时间戳，事件主键不冲突、作废重派后再被拒也不冲突）走下面与
          // 网关同步 failed 完全相同的落库路径；恢复靠 Operator 作废后重派
          if (isRefundRejectedError(error)) {
            console.error(
              `refund rejected by gateway for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${source.paymentIntentId}): ${error.name}${gatewayErrorDetail(error)}`,
            );
            ({ reference, status: refundStatus, createdAt: refundCreatedAt } =
              synthesizeFailedRefund(entry, "rejected"));
          } else {
            // 钱可能其实已经退出去、已退金额不确定：记下来跳过同一
            // PaymentIntent 剩下的分录，再抛给分录级的兜底告警
            uncertain.add(source.paymentIntentId);
            // 可重试的失败按指数退避（#3635）：记一次退避，这个 Job 排在
            // 后面的分录本轮静默跳过，下一轮起到点前整个 Job 不进待派发；
            // 没到上限就照旧抛给兜底打「refund dispatch failed」
            const attempts = await recordRetryableFailure(
              entry,
              error,
              source.paymentIntentId,
            );
            backoffJobs.add(entry.jobId);
            if (attempts < REFUND_RETRY_MAX_ATTEMPTS) {
              throw error;
            }
            // 到上限仍失败：不再重试。这一行自己打（与兜底同格式），不
            // 再往外抛——每次真正调网关失败只打一行
            logDispatchFailure(error, entry, source.paymentIntentId);
            const exhausted = await exhaustedRetryRefund(
              entry,
              source.paymentIntentId,
            );
            if (exhausted.kind === "unknown") {
              return "blocked";
            }
            ({ reference, status: refundStatus, createdAt: refundCreatedAt } =
              exhausted);
          }
        }
        // 重放的是已作废的旧退款号：本轮放弃这条分录剩下的来源（只按来
        // 源顺序的前缀推进，同 uncertain 的道理），不写 part
        if (await isReplayedVoidedRefund(entry, source.paymentIntentId, reference)) {
          return "blocked";
        }
        // 网关一成功就先累计：同一 PaymentIntent 后面的封顶（两条路径
        // 都算）按扣掉这笔算
        roundRefundedByIntent.set(
          source.paymentIntentId,
          (roundRefundedByIntent.get(source.paymentIntentId) ?? 0) + toRefund,
        );
        // 只写 gateway_refund_parts，不写 gateway_refunds（同一笔钱只记
        // 一次）。落记录单独兜住：钱已经退了、只是没记上，告警文案同老
        // 路径（#1035）；放弃这条分录剩下的来源，下一轮同一个幂等键重放
        // 补落记录
        try {
          const recorded = await deps.repo.recordGatewayRefundPart({
            ledgerEntryId: entry.id,
            jobId: entry.jobId,
            paymentIntentId: source.paymentIntentId,
            amount: toRefund,
            reference,
            createdAt: now,
          });
          // 落库成功即算推进（只写成一笔 part 也算）：part mismatch 只是
          // 打日志交人工对账，落库已成功、不改变派发
          advanced = true;
          // 整条分录随这一笔退完（remaining 减掉这笔归零；或是重试超限
          // 转的失败之后没有别的来源了，#3635），退避记录才清掉。不能
          // 每个来源落库就清（#3776 人审 N1）：退避记录连着换键计数是按
          // 分录记的，本轮后面的来源仍按这一份计数带 :b<n> 调网关；那
          // 一笔在网关上退成了、这边却拿到超时或落 part 失败时，
          // 记录一清，下一轮它就按计数 0 用从没用过的原键把钱再退一
          // 次。没退完的几种去向（差额、超限转失败后还有来源没退）记
          // 录留着：到点时间已过，不挡任何 Job
          if (remaining === toRefund) {
            await clearRetryBackoff(entry);
          }
          // 幂等返回的是已落的那条：金额或参考号和这次发出的不一致，说
          // 明库里的记录与网关对不上（脏数据、并发写），打日志交人工对
          // 账，不改变派发（#2088）。只带分录与 PaymentIntent 两个 id，
          // 金额与参考号靠它们查库
          if (
            recorded.amount !== toRefund ||
            recorded.reference !== reference
          ) {
            console.error(
              `refund part record mismatch for entry ${entry.id} (paymentIntent ${source.paymentIntentId}): recorded amount or reference differs from the dispatched refund`,
            );
          }
          // 网关同步返回未到账状态：金额与 parts 照常落。pending /
          // requires_action（#2945）另记一条 platform 事件（失败只打日志）
          // 并把 Job 归入 pendingJobs——本轮不发 jobRefunded，等 webhook
          // 确认 succeeded 后补发（#2947）；failed / canceled（#2974）按
          // 失败路径记事件（首次转失败告警财务、读侧回扣），Job 归入
          // failedJobs——同样不发，也不自动重新派发
          if (
            isUndisbursedRefundStatus(refundStatus) ||
            isFailedRefundStatus(refundStatus)
          ) {
            await recordUnsettledRefundEvent({
              entry,
              paymentIntentId: source.paymentIntentId,
              amount: toRefund,
              reference,
              status: refundStatus,
              createdAt: refundCreatedAt,
            });
            if (isFailedRefundStatus(refundStatus)) {
              failedJobs.add(entry.jobId);
            } else {
              pendingJobs.add(entry.jobId);
            }
          }
          // 这一笔确定到账时看这笔来源是不是退满的 Top-up（#3781）。累计
          // 金额与退款号都以落库的那条 part 为准、出自同一个 part：幂等
          // 返回的记录与这次发出的不一致时（上面已打日志交人工），退没
          // 退满按库里落的金额算，补付的退款凭据跟 gateway_refund_parts
          // 保持一致
          await markTopUpIfFullyRefunded({
            entry,
            source,
            amount: recorded.amount,
            reference: recorded.reference,
            status: refundStatus,
          });
        } catch (error) {
          const errorName = errorNameOf(error);
          console.error(
            `refund succeeded but record failed for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${source.paymentIntentId}, reference ${reference}): ${errorName}`,
          );
          uncertain.add(source.paymentIntentId);
          return "blocked";
        }
        remaining -= toRefund;
      }
      if (remaining > 0 && shortfallIntentId !== undefined) {
        // 告警要带 PaymentIntent id（#2100 代理验收）：一笔都没退时下面
        // 的 paymentIntentId 还没赋值（每笔来源的可退余额都是 0、没走到
        // 网关那一步），先补上
        paymentIntentId = shortfallIntentId;
        // 所有来源退完还不够：沿用差额分支，refundedAmount 是这条分录
        // 所有来源合计退出的金额（含之前的 parts 与本轮）。差额挂在来源
        // PI 上：写成了算「只因写差额」被挡（#3717），记进 shortfallByJob、
        // 轮末按网关外退款吸收判断；写库失败仍按失败阻断
        const shortfallRecorded = await recordShortfall(
          entry,
          shortfallIntentId,
          entry.amount - remaining,
        );
        if (shortfallRecorded) {
          // 记的是差额（没退出去的 remaining），不是已退的合计
          recordShortfallByJob(entry.jobId, shortfallIntentId, remaining);
          return "shortfall";
        }
        return "blocked";
      }
      return remaining === 0 ? "refunded" : "blocked";
    };
    // 这条分录当前对应的 PaymentIntent id：拆分路径里随来源推进、原路径
    // 里查到付款记录之后才有，下面的告警都带上它
    let paymentIntentId: string | undefined;
    for (const entry of dispatchable) {
      paymentIntentId = undefined;
      // 本轮这个 Job 已有分录因可重试的网关失败进了退避（#3635）：排在
      // 后面的分录本轮不派发、不打日志（包括「refund deferred」），
      // 算被挡——轮末不发该 Job 的 jobRefunded；下一轮起到点前整个 Job
      // 在查询阶段排除，到点一起重新派发
      if (backoffJobs.has(entry.jobId)) {
        blockedJobs.add(entry.jobId);
        continue;
      }
      // 每条分录单独兜住：一个失败（查付款记录、网关退款抛错）不拖垮
      // 同一轮其他分录，打「refund dispatch failed」，失败的下次推进重试
      // （网关抛的可重试错误按退避到期再试，#3635）；
      // 退款已发出的几种失败在下面各自单独告警
      try {
        // 这条分录可用的来源：首次付款加上 effectiveAt 不晚于分录 at 的
        // Top-up（路径与来源集合在分录产生时固定，见文件头注释）。筛完
        // 有 Top-up 的走按资金来源拆分的路径；没有 Top-up 的（产生时还
        // 没有，或不在资金来源里——付款状态不是 succeeded 的用例靠原路
        // 径处理）走下面的原代码不动，哪怕这个 Job 现在已经有了 Top-up
        const funding = fundingByJob
          .get(entry.jobId)
          ?.filter(
            (source) =>
              source.kind === "initial_payment" ||
              source.effectiveAt.getTime() <= entry.at.getTime(),
          );
        if (
          funding !== undefined &&
          funding.some((source) => source.kind === "top_up")
        ) {
          const dispatchOutcome = await refundByFundingSource(
            entry,
            funding,
            partsByEntry.get(entry.id),
          );
          // 退满并落库记入 refunded，失败挡住的记入 blocked，只因写差额
          // 被挡的（"shortfall"，差额已记进 shortfallByJob）轮末按网关外
          // 退款吸收判断（#3717）：轮末给每条分录都退满、或差额被全部
          // 吸收的 Job 发 jobRefunded 通知（#2886）
          if (dispatchOutcome === "refunded") {
            refundedJobs.add(entry.jobId);
          } else if (dispatchOutcome === "blocked") {
            blockedJobs.add(entry.jobId);
          }
          continue;
        }
        // 有 parts 的分录不能走原路径：幂等键会从「分录 id:PaymentIntent
        // id」变回分录 id，网关侧会把同一条分录再退一次。防御（#2100 代
        // 理验收）：来源集合在分录产生时固定、applied 的 Top-up 没有代码
        // 会改掉，现在走不到这里；真出现这种数据（Top-up 被改成非
        // applied 之类）就整条跳过——不调网关、不落记录，等人工处理（与
        // 「没有付款记录」的分录同口径）。每轮打一条日志（#1996 验收 6，
        // 以前静默）：人工处理的信号，文案写明是已有 parts、和本轮
        // uncertain 挡住的那条区分开；只带分录与 PI id，不写金额
        const entryParts = partsByEntry.get(entry.id);
        if (entryParts !== undefined) {
          console.error(
            `refund deferred for entry ${entry.id} (paymentIntent ${[...entryParts.intents].join(", ")}): entry already has refund parts, waiting for manual handling`,
          );
          blockedJobs.add(entry.jobId);
          continue;
        }
        if (!paymentByJob.has(entry.jobId)) {
          paymentByJob.set(
            entry.jobId,
            await deps.repo.getJobPayment(entry.jobId),
          );
        }
        const payment = paymentByJob.get(entry.jobId);
        if (payment?.paymentIntentId === undefined) {
          blockedJobs.add(entry.jobId);
          continue;
        }
        // 被本轮 uncertain 挡住的分录每轮打一条日志（#1996 验收 6，以前
        // 静默）：与拆分路径的「refund deferred」同口径，只带分录与 PI
        // 两个 id。下面的局部 paymentIntentId 还没赋值，用付款记录里的
        if (uncertain.has(payment.paymentIntentId)) {
          console.error(
            `refund deferred for entry ${entry.id} (paymentIntent ${payment.paymentIntentId}): refunded amount uncertain this round`,
          );
          blockedJobs.add(entry.jobId);
          continue;
        }
        paymentIntentId = payment.paymentIntentId;
        // 可退余额 = PaymentIntent 实收（三项合计，#2958）− 已经退出去的
        // （开轮时已落库的 gateway_refunds 与 parts，加本轮两条路径已退的，
        // #1996），下限 0
        const refundable = Math.max(
          paymentTotal(payment) -
            (refundedByIntent.get(paymentIntentId) ?? 0) -
            (roundRefundedByIntent.get(paymentIntentId) ?? 0),
          0,
        );
        const toRefund = Math.min(entry.amount, refundable);
        if (toRefund === 0) {
          // 可退余额为 0：不调网关、不写 gateway_refunds，只写差额记录。
          // 写成了算「只因写差额」被挡（#3717）：记进 shortfallByJob，轮末
          // 按网关外退款吸收判断；写库失败（一分没退）抛给分录级兜底、
          // 返回 false 的按失败阻断
          if (
            await recordShortfall(entry, paymentIntentId, 0)
          ) {
            recordShortfallByJob(entry.jobId, paymentIntentId, entry.amount);
          } else {
            blockedJobs.add(entry.jobId);
          }
          continue;
        }
        // 退避期内（#3766）：上次调网关拿回的是已作废的旧退款号，还没到
        // 下一次可试时间——本轮不调网关。不落 gateway_refunds、不标
        // uncertain（同一 PaymentIntent 上后面的分录照常派发）、不算推进；
        // 分录留在待派发，到点再用同一把键重试
        const backoffHold = replayBackoffHold(entry);
        if (backoffHold !== undefined) {
          console.error(
            `refund deferred for entry ${entry.id} (paymentIntent ${paymentIntentId}): replayed voided refund, backing off until ${backoffHold.nextAttemptAt.toISOString()}`,
          );
          blockedJobs.add(entry.jobId);
          continue;
        }
        let reference: string;
        let refundStatus: GatewayRefundStatus | undefined;
        let refundCreatedAt: Date | undefined;
        try {
          ({ reference, status: refundStatus, createdAt: refundCreatedAt } =
            await deps.payments.refund({
              paymentIntentId,
              amount: toRefund,
              idempotencyKey: withBalanceRetrySuffix(
                withVoidSuffix(
                  entry.id,
                  voidCountsByEntry.get(entry.id)?.refunds ?? 0,
                ),
                entry.id,
              ),
              // 分录 id 写进网关退款的 metadata，对账用（#1474）：幂等键只存
              // 24 小时，过期后的重放会真的再退一次，靠它查出重复退款
              ledgerEntryId: entry.id,
            }));
        } catch (error) {
          // 幂等键过期后的重放（#2131）：网关答「这笔已全额退款」时不当
          // 成失败重试——重试只会每轮撞同一个错。向网关核对实际已退金
          // 额：一致当作退完、补落记录（下一轮分录进已处理集合，不再
          // 调网关）；对不上写差额终止并告警。核对吞掉的几种结果都不进
          // 下面的兜底
          if (error instanceof RefundAlreadyCompletedError) {
            // 局部常量：下面的 record 闭包取不到外层变量的收窄（let 声明
            // 在闭包里会退回 string | undefined）
            const intentId = paymentIntentId;
            let reconciled: ReconcileOutcome;
            try {
              reconciled = await reconcileAlreadyCompleted({
                entry,
                paymentIntentId: intentId,
                toRefund,
                refundedOnLedger:
                  (refundedByIntent.get(intentId) ?? 0) +
                  (roundRefundedByIntent.get(intentId) ?? 0),
                // 原路径一条分录只退一个 PI，之前没有已退的份额
                refundedForEntry: 0,
                record: (reference) =>
                  deps.repo.recordGatewayRefund({
                    ledgerEntryId: entry.id,
                    jobId: entry.jobId,
                    paymentIntentId: intentId,
                    amount: toRefund,
                    reference,
                    // 与拆分路径一致：createdAt 取本轮注入的时间，
                    // 满 24 小时作废的判断才对得上派发时钟
                    createdAt: now,
                  }),
              });
            } catch (reconcileError) {
              // 核对本身抛错（listRefunds 网关故障、差额记录写不成）：
              // 已退金额不确定，与普通网关错误同口径——标记 uncertain 再
              // 抛给分录级的兜底告警，下一轮重试
              uncertain.add(intentId);
              throw reconcileError;
            }
            if (reconciled === "recorded") {
              // 重试时网关答「已全额退款」、核对一致并补落了：这条分录
              // 若因可重试的失败退避过，退避记录一并清掉（#3635）。原路
              // 径一条分录只退这一个 PI，补落即整条处理完
              await clearRetryBackoff(entry);
              if (toRefund < entry.amount) {
                // 照常走差额分支：本来就不满额的分录（可退余额封顶过的）
                // 差额记录在这里补上。写成了算「只因写差额」被挡
                // （#3717）：记进 shortfallByJob，轮末按网关外退款吸收
                // 判断；写库失败仍按失败阻断
                if (await recordShortfall(entry, intentId, toRefund)) {
                  recordShortfallByJob(
                    entry.jobId,
                    intentId,
                    entry.amount - toRefund,
                  );
                } else {
                  blockedJobs.add(entry.jobId);
                }
              } else {
                // 对账一致（recorded）且退满：钱已退回、记录已补落，与
                // 拆分路径的 remaining 归零同口径，算退满并落库（#2886）
                refundedJobs.add(entry.jobId);
              }
            } else {
              // 补落没写成（recordFailed）、对不上（mismatch）都算被挡
              blockedJobs.add(entry.jobId);
            }
            continue;
          }
          // Stripe 明确拒绝创建退款（#3633）：钱确定没退出去，不算
          // uncertain——同一 PaymentIntent 后面的分录照常派发。拒绝不因
          // 重试改变，当成本次调用同步返回 failed 处理：合成退款号（带
          // 时间戳，事件主键不冲突、作废重派后再被拒也不冲突）走下面与
          // 网关同步 failed 完全相同的落库路径；恢复靠 Operator 作废后重派
          if (isRefundRejectedError(error)) {
            console.error(
              `refund rejected by gateway for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${paymentIntentId}): ${error.name}${gatewayErrorDetail(error)}`,
            );
            ({ reference, status: refundStatus, createdAt: refundCreatedAt } =
              synthesizeFailedRefund(entry, "rejected"));
          } else {
            // 钱可能其实已经退出去、已退金额不确定：记下来跳过同一
            // PaymentIntent 剩下的分录，再抛给分录级的兜底告警
            uncertain.add(paymentIntentId);
            // 可重试的失败按指数退避（#3635）：记一次退避，这个 Job 排在
            // 后面的分录本轮静默跳过，下一轮起到点前整个 Job 不进待派发；
            // 没到上限就照旧抛给兜底打「refund dispatch failed」
            const attempts = await recordRetryableFailure(
              entry,
              error,
              paymentIntentId,
            );
            backoffJobs.add(entry.jobId);
            if (attempts < REFUND_RETRY_MAX_ATTEMPTS) {
              throw error;
            }
            // 到上限仍失败：不再重试。这一行自己打（与兜底同格式），不
            // 再往外抛——每次真正调网关失败只打一行
            logDispatchFailure(error, entry, paymentIntentId);
            const exhausted = await exhaustedRetryRefund(
              entry,
              paymentIntentId,
            );
            if (exhausted.kind === "unknown") {
              // 核对没做成：已退金额不确定，分录留在待派发（退避记录还在，
              // 一小时后再试），本轮按被挡处理
              blockedJobs.add(entry.jobId);
              continue;
            }
            ({ reference, status: refundStatus, createdAt: refundCreatedAt } =
              exhausted);
          }
        }
        // 重放的是已作废的旧退款号：不写 gateway_refunds、不写差额
        if (await isReplayedVoidedRefund(entry, paymentIntentId, reference)) {
          blockedJobs.add(entry.jobId);
          continue;
        }
        // 网关一成功就先累计进本轮已退（#1996）：同一 PaymentIntent 后面
        // 的分录（两条路径都算）按扣掉这笔之后的余额封顶；落库数留给下
        // 一轮从 gateway_refunds 起算，refundedByIntent 整轮冻结
        roundRefundedByIntent.set(
          paymentIntentId,
          (roundRefundedByIntent.get(paymentIntentId) ?? 0) + toRefund,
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
            // 与拆分路径一致：createdAt 取本轮注入的时间
            createdAt: now,
          });
          // 落库成功才算推进；退款成功但落记录失败不算（下一轮重放）
          advanced = true;
          // 这条分录退完了（或是重试超限转的失败，#3635），退避记录清掉
          await clearRetryBackoff(entry);
          // 网关同步返回未到账状态：金额与 gateway_refunds 照常落。
          // pending / requires_action（#2945）另记一条 platform 事件（失败
          // 只打日志）并把 Job 归入 pendingJobs——本轮不发 jobRefunded，
          // 等 webhook 确认 succeeded 后补发（#2947）；failed / canceled
          //（#2974）按失败路径记事件（首次转失败告警财务、读侧回扣），
          // Job 归入 failedJobs——同样不发，也不自动重新派发
          if (
            isUndisbursedRefundStatus(refundStatus) ||
            isFailedRefundStatus(refundStatus)
          ) {
            await recordUnsettledRefundEvent({
              entry,
              paymentIntentId,
              amount: toRefund,
              reference,
              status: refundStatus,
              createdAt: refundCreatedAt,
            });
            if (isFailedRefundStatus(refundStatus)) {
              failedJobs.add(entry.jobId);
            } else {
              pendingJobs.add(entry.jobId);
            }
          }
        } catch (error) {
          // 不往外抛：下一轮同一个幂等键重放补落记录。只写分录 id、
          // job id、PaymentIntent id、reference 与错误类型：message、金额
          // 可能含隐私
          const errorName = errorNameOf(error);
          console.error(
            `refund succeeded but record failed for entry ${entry.id} (job ${entry.jobId}, paymentIntent ${paymentIntentId}, reference ${reference}): ${errorName}`,
          );
          // 差额记录也不写：下一轮重放补落退款记录之后一起补
          uncertain.add(paymentIntentId);
          blockedJobs.add(entry.jobId);
          continue;
        }
        if (toRefund < entry.amount) {
          // 封顶过（差额已另写）：写成了算「只因写差额」被挡（#3717），
          // 记进 shortfallByJob，轮末按网关外退款吸收判断；写库失败仍按
          // 失败阻断
          if (await recordShortfall(entry, paymentIntentId, toRefund)) {
            recordShortfallByJob(
              entry.jobId,
              paymentIntentId,
              entry.amount - toRefund,
            );
          } else {
            blockedJobs.add(entry.jobId);
          }
        }
        // 落库成功（advanced 已置位）：退满的算本轮退完，轮末发通知
        //（#2886）；封顶过的走上面的「只因写差额」判断
        if (toRefund === entry.amount) {
          refundedJobs.add(entry.jobId);
        }
      } catch (error) {
        // 文案与字段见 logDispatchFailure（重试超限的那一行也走它，
        // #3635）。抛到兜底的整条被挡（#2886）：网关失败、查付款记录失败、
        // 核对抛错、差额写不成（一分没退）等，轮末不发该 Job 的通知
        logDispatchFailure(error, entry, paymentIntentId);
        blockedJobs.add(entry.jobId);
      }
    }
    // 退满的 Job 给 Requester 一侧发一条 jobRefunded 站内通知（#2886，
    // kind 与跳转由 #2885 定义）：只发给「本轮 due 里它的每条分录都退满
    // 并落库、没有一条被挡」的 Job，一轮一 Job 至多一条；分录被上限切到
    // 后一轮的 Job（#3298）与多调度进程并发都不重复发——发之前按
    // claimJobRefundedNotice 在库内取的该 Job 最后一条退款分录 id 占位
    // （#3432，键不再由调用方按自己的待派发窗口传），还有待派发分录时
    // 占不了位（跨批第一轮不发），只在最后一轮发一条；本轮被挡的下一轮
    // 补退成功时再发。
    // 发送失败不丢（#3434）：查收件人或 publish 抛错时把占位标失败，
    // 每轮开头先把失败的占位限量重新占回并重发（没有新退款的轮次也做），
    // 保证通知最终会发出且只发一次；多收件人里有一个失败就整条标失败
    // 重发，已收到的人可能再收一次，换不漏发（#3369 的 decided）。
    // 放在整轮循环之后：通知侧的失败不能被当成派发失败，也不能影响
    // advanced 与 stalled 判定。查收件人（含 getJob）、每个 publish 与
    // 失败占位的标记、占回各自兜住，只记日志；日志只带 kind 与 jobId，
    // 不打 userId、金额与错误 message。收件人由 paymentRecipientsFor
    // 现查，企业单的 Org Admin 也收（#3429）。不注入 notifier 的调用方
    // （seed-demo）跳过，也不碰失败占位的仓库方法
    const notifier = deps.notifier;
    if (notifier !== undefined) {
      // 发一个 Job 的 jobRefunded 通知：查收件人并逐个 publish。所有
      // 收件人都发成功才返回 true；getJob 查不到返回 true——没有收件人
      // 可算，视为已发，免得同一条失败占位每轮都重试。任一步抛错照旧
      // 只记日志并按失败处理，由调用方标占位、下一轮重发
      const sendJobRefunded = async (jobId: string): Promise<boolean> => {
        let recipients: string[];
        try {
          const job = await deps.repo.getJob(jobId);
          // 分录都来自这张 Job，正常查得到；查不到就算了，没有收件人可算
          if (job === undefined) {
            return true;
          }
          recipients = await paymentRecipientsFor(deps, job.requesterId, jobId);
        } catch (error) {
          console.error(
            `notification jobRefunded ${jobId}: ${errorNameOf(error)}`,
          );
          return false;
        }
        let delivered = true;
        for (const userId of recipients) {
          try {
            await notifier.publish(userId, { kind: "jobRefunded", jobId });
          } catch (error) {
            console.error(
              `notification jobRefunded ${jobId}: ${errorNameOf(error)}`,
            );
            delivered = false;
          }
        }
        return delivered;
      };
      // 先重发上一轮发送失败的占位（#3434）：publish 或查收件人抛错的
      // 通知已标失败，这里按派发同款上限限量重新占回并重发。放在下面
      // 新占位循环之前：第一轮刚标失败的不在同一轮重发；没有新退款的
      // 轮次也要走到这里。每一步单独兜住，只记日志，不冒出规则、不影响
      // 派发与 stalled 判定。占回落败（并发进程已抢走）就跳过：对方
      // 会发，再把占位标回去反而会造成重复发
      let failedNotices: { jobId: string; lastEntryId: string }[] = [];
      try {
        failedNotices = await deps.repo.listFailedJobRefundedNotices(
          deps.limit ?? REFUND_DISPATCH_BATCH_LIMIT,
        );
      } catch (error) {
        // 没有 jobId 可带，只记错误类型名；这轮不重发，下一轮列表还在
        console.error(`list failed jobRefunded notices: ${errorNameOf(error)}`);
      }
      for (const { jobId, lastEntryId } of failedNotices) {
        try {
          const reclaimed = await deps.repo.reclaimJobRefundedNotice(
            jobId,
            lastEntryId,
          );
          if (!reclaimed) {
            continue;
          }
        } catch (error) {
          console.error(
            `notification jobRefunded ${jobId}: ${errorNameOf(error)}`,
          );
          continue;
        }
        let delivered: boolean;
        try {
          delivered = await sendJobRefunded(jobId);
        } catch (error) {
          console.error(
            `notification jobRefunded ${jobId}: ${errorNameOf(error)}`,
          );
          delivered = false;
        }
        if (!delivered) {
          try {
            await deps.repo.markJobRefundedNoticeFailed(jobId, lastEntryId);
          } catch (error) {
            console.error(
              `notification jobRefunded ${jobId}: ${errorNameOf(error)}`,
            );
          }
        }
      }
      // 本轮只因写差额被挡的 Job（#3717，#3656 方案 A 读侧抵扣）：先按
      // PaymentIntent 合并该 Job 的本轮差额与已落库的全部差额（落库差额
      // 挂在本轮没出差额的 PI 上也算），再逐个 PI 和 succeeded、未登记的
      // 网关外退款额度比，口径同 webhook 补发入口。每个 PI 的差额都被
      // 吸收（≤ 额度）的 Job 算退完，补进 refundedJobs 照常发
      // jobRefunded；分录全是 shortfall 的 Job 原本不会进 refundedJobs，
      // 由这里补。没吸收完的（部分吸收、pending 未确认、登记过的网关外
      // 退款不算额度）加回 blockedJobs，不发。已落库差额来自开轮那次
      // listGatewayRefundOutcomes（本轮写的差额在 shortfallByJob 里）；
      // 判断用的额度与 reference 在轮末现读（见下）
      if (shortfallByJob.size > 0) {
        // 已落库差额按 jobId → PI 预先汇总一次
        const recordedShortfallByJob = new Map<string, Map<string, Cents>>();
        for (const record of gatewayRefundOutcomes.shortfalls) {
          if (!shortfallByJob.has(record.jobId)) {
            continue;
          }
          const byIntent =
            recordedShortfallByJob.get(record.jobId) ??
            new Map<string, Cents>();
          byIntent.set(
            record.paymentIntentId,
            (byIntent.get(record.paymentIntentId) ?? 0) + record.shortfall,
          );
          recordedShortfallByJob.set(record.jobId, byIntent);
        }
        // 吸收判断用的三样数据在轮末各现读一次（#3963，#3979）：网关外
        // 退款事件、落库退款与拆分（只取 reference）。一轮各一条 SQL、
        // 一次带上本轮出差额的全部 Job（#1101），不按 Job 逐个查；PI 取
        // 本轮出差额与已落库差额涉及的并集。结果只交给下面这一处吸收
        // 判断，封顶口径和 countedExternalRefundIds 照旧用开轮的
        // gatewayRefundEvents。
        // 事件重读堵的是漏发的竞态（#3963）：开轮时网关外退款还在
        // pending，它的 succeeded 在开轮之后、写差额之前提交——那时
        // webhook 入口读不到差额（shortfalls 为空）直接返回，这里再按开轮
        // 数据判「没吸收完」就两边都不发。重读没看到它的 succeeded，说明
        // 它是在重读之后提交的，webhook 入口读 outcomes 时差额都已落库，
        // 由那边发；两边都发由占位去重（#3369：宁可重复、不可漏发）。
        // reference 现读堵的是提前发（#3979）：recordedReferences 是开轮
        // 数据加本轮补落，财务在轮中把一笔 succeeded 的网关外退款 E 登记
        // 到别的分录后，E 的钱已经记在那条分录上、不能再吸收这里的差额，
        // 按旧的 reference 它却还算额度，差额会被判成「已吸收」而提前发。
        // 所以 reference 用现读结果与 recordedReferences 的并集：并集只会
        // 多排除事件、额度只会变小，方向偏保守。recordedReferences 本身
        // 不动（封顶与补落候选还在用）；现读的 shortfalls 已经包含本轮写
        // 的差额，不进合计，否则重复计算会变成永远漏发。
        // 残余窗口：现读之后、占位之前才提交的登记本轮看不到，仍按登记
        // 前的 reference 判断——多算额度，方向是提前发。登记与派发轮同在
        // exclusive("advance") 锁内，轮中提交不了，派发轮实际碰不到；
        // webhook 入口不进锁，读与占位之间有同样的窗口，那边碰得到。
        // 读侧没有事务，本票不处理（#3985）。
        const absorptionIntentIds = new Set<string>();
        for (const byIntent of shortfallByJob.values()) {
          for (const intentId of byIntent.keys()) {
            absorptionIntentIds.add(intentId);
          }
        }
        for (const byIntent of recordedShortfallByJob.values()) {
          for (const intentId of byIntent.keys()) {
            absorptionIntentIds.add(intentId);
          }
        }
        // 重读单独兜住，任一读失败即不发（#3979）：只记一行日志（带 PI，
        // 不带金额和错误 message），本轮所有出差额的 Job 都当没吸收，不
        // 退回开轮数据判断——开轮的 reference 同样可能过期（上面的提前发
        // 在重读之前就有），读不到就不发。代价是漏发：之后只靠 webhook
        // 入口在这个 PI 上 pending → succeeded 的事件补发。正好撞上
        // 「succeeded 在开轮之后、写差额之前提交」那个竞态的轮次，两边
        // 都不发，漏一条 jobRefunded；开轮时网关外退款已经 succeeded、
        // 之后没有新事件的也补不回来。这是已知缺口，与 #3369 的 decided
        // 里「占位成功后、发送前进程崩溃会漏发」同一类：都取宁可漏发、
        // 不可提前发。webhook 入口同样是先读后判、且不在锁里：差额还没
        // 落库时读到 shortfalls 为空就不发，也只是漏发，由这里的重读补上。
        const absorptionJobIds = [...shortfallByJob.keys()];
        // undefined 表示任一读失败
        let externalByIntent: Map<string, Cents> | undefined;
        try {
          const [outcomes, parts, events] = await Promise.all([
            deps.repo.listGatewayRefundOutcomes(absorptionJobIds),
            deps.repo.listGatewayRefundParts(absorptionJobIds),
            deps.repo.listExternalGatewayRefundEvents([
              ...absorptionIntentIds,
            ]),
          ]);
          const absorptionReferences = new Set(recordedReferences);
          for (const record of [...outcomes.refunds, ...parts]) {
            absorptionReferences.add(record.reference);
          }
          externalByIntent = succeededExternalByIntent(
            events,
            absorptionReferences,
          );
        } catch (error) {
          console.error(
            `refund shortfall absorption reread failed (paymentIntent ${[...absorptionIntentIds].join(", ")}): ${errorNameOf(error)}`,
          );
        }
        for (const [jobId, shortfallsThisRound] of shortfallByJob) {
          if (externalByIntent === undefined) {
            blockedJobs.add(jobId);
            continue;
          }
          const totalByIntent = new Map(recordedShortfallByJob.get(jobId));
          for (const [intentId, shortfall] of shortfallsThisRound) {
            totalByIntent.set(
              intentId,
              (totalByIntent.get(intentId) ?? 0) + shortfall,
            );
          }
          const absorbed = [...totalByIntent].every(
            ([intentId, shortfall]) =>
              shortfall <= (externalByIntent.get(intentId) ?? 0),
          );
          if (absorbed) {
            refundedJobs.add(jobId);
          } else {
            blockedJobs.add(jobId);
          }
        }
      }
      for (const jobId of jobIds) {
        // pending（#2945）的 Job 不发：退款被网关受理了但还没到账，
        // 通知由 webhook 确认 succeeded 后的入口补发（#2947）；failed /
        // canceled（#2974）的 Job 也不发：钱没退出去，报「已退回」是
        // 误报，作废重派成功的轮次再发。都避免误报
        if (
          !refundedJobs.has(jobId) ||
          blockedJobs.has(jobId) ||
          pendingJobs.has(jobId) ||
          failedJobs.has(jobId)
        ) {
          continue;
        }
        // 发之前先占位（#3298）：键是 claim 时仓库内取的该 Job 最后一条
        // 退款分录 id（#3432），两个进程取到的待派发窗口不同也算出的键
        // 相同，多进程并发或跨批派发都只发一条；该 Job 还有待派发分录时
        // 占不了位——跨批的第一轮不发，只在最后一轮发。占位成功而发送
        // 失败会把占位标失败（#3434），下一轮开头重发，不丢也不重复：
        // 站内通知是附带效果。抛错照 publish 的写法只记日志跳过，不
        // 影响派发结果与 stalled 判定
        let claimed: string | null;
        try {
          claimed = await deps.repo.claimJobRefundedNotice(jobId);
        } catch (error) {
          console.error(
            `notification jobRefunded ${jobId}: ${errorNameOf(error)}`,
          );
          continue;
        }
        // null：还有待派发分录、已被其他进程占过，或没有任何退款分录
        if (claimed === null) {
          continue;
        }
        // sendJobRefunded 内部已各自兜住，这里再兜一层防意外抛错漏标：
        // 按失败处理。标记这一步抛错同样只记日志，占位留在未标失败的
        // 状态、不重发——占位成功后发送前进程崩溃是同一类已知缺口
        // （与 #3352 相同，#3369 的 decided）
        let delivered: boolean;
        try {
          delivered = await sendJobRefunded(jobId);
        } catch (error) {
          console.error(
            `notification jobRefunded ${jobId}: ${errorNameOf(error)}`,
          );
          delivered = false;
        }
        if (!delivered) {
          try {
            await deps.repo.markJobRefundedNoticeFailed(jobId, claimed);
          } catch (error) {
            console.error(
              `notification jobRefunded ${jobId}: ${errorNameOf(error)}`,
            );
          }
        }
      }
    }
    // 一轮取满上限且零推进（#2202）：积压在前面的分录被持续挡住（失败、
    // deferred、跳过），后面的分录在本轮没机会派发，一直这样积下去。打
    // 一条 stalled 告警交值班按 runbook 人工处理；有任意一条推进就不打，
    // 查询阶段整体抛错时循环没跑、也到不了这里。只带本轮条数与被挡住的
    // 第一条分录 id，不带金额、message。告警不改变派发行为，stalled 期间
    // 每轮重复打（这正是要人工介入的信号）
    if (
      due.length > 0 &&
      due.length === (deps.limit ?? REFUND_DISPATCH_BATCH_LIMIT) &&
      !advanced
    ) {
      console.error(
        `refund dispatch batch stalled for entry ${due[0].id} (${due.length} entries this round): no entry advanced`,
      );
    }
  };
}

/**
 * 命中已作废退款号之后的告警限频与退避状态（#3690 决定 3）。同一个
 * 作废号算同一轮：次数加一、下次可试时间从现在起按次翻倍，距上一次
 * 告警不满一小时不再告警、沿用原来的告警时间。换了作废号、或者没有上
 * 一次的状态（首次命中）算新一轮：立即告警、次数从 1 起、从 10 分钟
 * 起。返回新的 hold 和这一次要不要告警。
 */
function advanceReplayHold(
  previous: GatewayRefundReplayHold | undefined,
  hit: { ledgerEntryId: string; reference: string; now: Date },
): { hold: GatewayRefundReplayHold; alert: boolean } {
  const { ledgerEntryId, reference, now } = hit;
  // 同一个作废号才接得上上一轮的状态
  const sameRound = previous?.refundId === reference ? previous : undefined;
  const attempts = sameRound === undefined ? 1 : sameRound.attempts + 1;
  const nextAttemptAt = new Date(
    now.getTime() +
      Math.min(
        REPLAY_BACKOFF_INITIAL_MS * 2 ** (attempts - 1),
        REPLAY_BACKOFF_MAX_MS,
      ),
  );
  if (
    sameRound === undefined ||
    now.getTime() - sameRound.alertedAt.getTime() >=
      REPLAY_ALERT_INTERVAL_MS
  ) {
    return {
      hold: {
        ledgerEntryId,
        refundId: reference,
        alertedAt: now,
        nextAttemptAt,
        attempts,
      },
      alert: true,
    };
  }
  return {
    hold: {
      ledgerEntryId,
      refundId: reference,
      alertedAt: sameRound.alertedAt,
      nextAttemptAt,
      attempts,
    },
    alert: false,
  };
}

/**
 * 网关退款列表里本分录自家发的有效退款（#1474）：metadata 带这条分录的
 * id、挂在本 PaymentIntent 上、状态是 succeeded / pending。幂等键过期后的
 * 重放核对与重试超限的核对（#3635）共用这一个认法——已 failed / canceled
 * 的自家退款不认，理由见 reconcileAlreadyCompleted
 */
function findOwnGatewayRefund(
  gatewayRefunds: readonly GatewayRefundInfo[],
  ledgerEntryId: string,
  paymentIntentId: string,
): GatewayRefundInfo | undefined {
  return gatewayRefunds.find(
    (refund) =>
      refund.ledgerEntryId === ledgerEntryId &&
      refund.paymentIntentId === paymentIntentId &&
      (refund.status === "succeeded" || refund.status === "pending"),
  );
}

/** 错误类型名（Error 取 name，非 Error 取 typeof）：日志不打 message，可能含隐私。 */
function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * 网关错误的 type/code/message（#3631 owner 补充）：真实 SDK 下 Stripe
 * 错误的 name 都是 "Error"，只打 name 看不出原因。错误带字符串 type 或
 * code（Stripe 错误、RefundRejectedError）时追加这几项；message 是网关
 * 返回的文案，其中形如 pi_xxx / ch_xxx 的对象 ID 遮成「前缀_***」，截断
 * 到 200 字。别的错误不追加（message 可能含隐私）。
 */
function gatewayErrorDetail(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return "";
  }
  const { type, code } = error as { type?: unknown; code?: unknown };
  if (typeof type !== "string" && typeof code !== "string") {
    return "";
  }
  const message =
    error instanceof Error
      ? error.message
          .replace(/\b([a-z]{2,8})_[A-Za-z0-9]{6,}\b/g, "$1_***")
          .slice(0, 200)
      : "";
  const typePart = typeof type === "string" ? type : "-";
  const codePart = typeof code === "string" ? code : "-";
  return ` type=${typePart} code=${codePart} message=${JSON.stringify(message)}`;
}
