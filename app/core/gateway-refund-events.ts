// Stripe 退款事件落库与失败告警（#2130，#1996 拆 5/6）：webhook 收到的
// refund.created / refund.updated / refund.failed 经这里写进
// gateway_refund_events，已退金额口径（#2129 的 refund-ledger）从那里读：
// 网关外退款计入、失败的落库退款加回可退余额。
//
// 人的决定（#1996「人的决定」2026-12-18）：metadata 带 ledgerEntryId 的
// 记为 platform（退款派发规则发出的），否则记为 external（Stripe 后台
// 手工退、refundFailedJobPayment / pf-refund / topup-refund 发起的退款都
// 显式不带分录 id）；退款失败扣回已退金额并告警给财务，不自动重新派发。
// 所以这里不调网关、不触发派发，只落事件、打告警，#3782 起再把退满的
// 补付标 refunded。
//
// 告警只在「首次转失败」时打一条：以写入后存储里的 status 为准，不看
// 入参——迟到的旧 failed 事件被乱序守卫挡住（存储仍是 succeeded）时不
// 告警，同一 failed 事件重放时 previousStatus 已是终态，也不告警。告警
// 字段只有退款号、PaymentIntent 和发起方，不带金额、失败原因这类内容。
//
// 平台退款补发 jobRefunded（#2947，退款状态 3a/3）：#2945 起派发在退款
// 还 pending 时先不发通知，Stripe 之后的 refund.updated（pending /
// requires_action → succeeded）经这里补发。只在「pending /
// requires_action → succeeded 的迁移」时发：派发当场 succeeded 的退款
// 由派发规则发过，它的首个 webhook 事件 previousStatus 是 undefined 或
// succeeded，不会重发。同一 Job 的其他退款仍在途（pending /
// requires_action）时不发——等最后一笔确认的那次事件再发。有差额记录时
// 原样不发（#2947），#3717 起差额全部被 succeeded、未登记的网关外退款
// 吸收的照常发（#3656 方案 A 读侧抵扣）。
//
// 网关外退款后来才确认成功时补发 jobRefunded（#3848，#3717 的已知缺口）：
// 派发轮末只认轮末那一刻已经 succeeded 的网关外退款（判断前把涉及的
// PaymentIntent 的事件重读一次，#3963），还在 pending 的不算；之后
// Stripe 推来它的 pending → succeeded（首个事件就是 succeeded 也一样，
// 派发轮从没给网关外退款发过），按 PaymentIntent 找回 Job、用同一套吸收
// 判断，差额被全部吸收才算退完。没有差额的 Job 不发（和以前一样）。
//
// 两个入口发之前都先占位（claimJobRefundedNotice，#3962，和派发轮末共用
// 同一张表，#3960 方案 B）：平台入口、网关外入口、派发轮末对同一张 Job
// 的同一条退款分录只发一条——事件重放、succeeded 后晚到的 pending
// （#3830 已挡）、别的入口已经发过的都不重复发，两个 webhook 入口并发
// 也只占得到一个位。占不到位就不发：该 Job 还有待派发分录时留给派发轮
// 最后一轮发。发送失败（查收件人或任一收件人 publish 抛错）把占位标
// 失败，由派发轮每轮开头重发（#3434）。通知不写账本、不改已有分录。
//
// 占位带 reference 条件（#3985）：webhook 不进 exclusive("advance") 锁，
// 入口「读已登记的退款号」与「占位」之间，财务可能把一笔 succeeded 的
// 网关外退款登记到别的分录上。那笔钱记在了那条分录上、不能再当额度吸
// 收差额，入口手上却是登记前读出的 reference，照它判「差额已吸收」会提
// 前发。所以两个入口都把读出的 reference 集合带进占位，占位在同一条
// 语句里核对「与库里已登记的一致」，对不上就不占、不发。已接受的代价
// 是漏发，不是提前发：并发登记时这一轮不发，要等这张 Job 之后的
// webhook 事件或派发轮再判；平台入口上没有差额的 Job，之后的派发轮
// 也不会回头补这一条。
//
// 退满的补付标 refunded（#3782，VAR-015 webhook 路径，ADR 0018）：Stripe
// 后台手工退的款没有分录，派发路径（#3781）碰不到，由这里在事件落库、
// 存储里的状态是 succeeded 时标；派发发出时网关回 pending、当时没标的
// 也靠这个事件补上。已退只算网关已确认的（#3947）：同一 PI 上还有在途
// 的退款就不标，等最后一笔确认的那次事件再标。标成之后那笔退款才在网
// 关失败 / 取消的，存储里的状态是 failed / canceled 时把不再退满的补付
// 撤回 applied（#3952）。标与撤回读同一份数据，但对「没有事件的拆分」
// 取法不同：标记算在途，撤回算已到账（#3981 打回，见
// unmarkRefundedTopUp）。和通知一样是可选的一组依赖：派发自己调这个函
// 数时不传，标与撤回都由 webhook 这边做。

import { paymentRecipientsFor } from "./marketplace/shared";
import { opsAlert } from "./ops-alert";
import {
  isPendingStatus,
  settledTopUpRefund,
  succeededExternalByIntent,
  type SettledTopUpRefund,
} from "./refund-ledger";
import type { Cents } from "./money";
import type {
  GatewayRefundPartRecord,
  GatewayRefundRecord,
  GatewayRefundStatus,
  LedgerRepository,
  Notifier,
  Repository,
  TopUp,
} from "./ports";

/** webhook 解析出的一条退款事件（字段已判型）。 */
export interface GatewayRefundEventNotice {
  refundId: string;
  paymentIntentId: string;
  amount: Cents;
  status: GatewayRefundStatus;
  /** 退款 metadata 里的账本分录 id；没有就是平台外发起的退款。 */
  ledgerEntryId?: string;
  /** 事件时间（Stripe 事件的 created），乱序守卫按它比先后。 */
  at: Date;
}

function isFailedStatus(status: GatewayRefundStatus | undefined): boolean {
  return status === "failed" || status === "canceled";
}

/** 还没到账：在途，或已失败 / 取消（等作废重派后的新退款确认）。 */
function isUnsettledStatus(status: GatewayRefundStatus | undefined): boolean {
  return isPendingStatus(status) || isFailedStatus(status);
}

/**
 * 补发 jobRefunded 通知的依赖（#2947）：单独一组，不改原 `repo` 的
 * Pick——别的调用方（包括退款派发里的 recordGatewayRefundEvent 调用）
 * 不传 notify，Pick 变宽会让它们类型报错。
 */
export interface GatewayRefundNotifyDeps {
  notifier: Notifier;
  repo: Pick<
    Repository,
    | "findGatewayRefundJobId"
    | "findJobIdByPaymentIntent"
    | "listGatewayRefundOutcomes"
    | "listGatewayRefundParts"
    | "listExternalGatewayRefundEvents"
    | "getJob"
    | "getOrganization"
    | "getOrganizationMember"
    | "listOrganizationMembers"
    | "claimJobRefundedNotice"
    | "markJobRefundedNoticeFailed"
  >;
}

/** 判断一张 Job 退没退完要读的那几条查询（两个补发入口共用）。 */
type RefundOutcomeReader = Pick<
  Repository,
  | "listGatewayRefundOutcomes"
  | "listGatewayRefundParts"
  | "listExternalGatewayRefundEvents"
>;

/**
 * 退满的补付标 refunded 的依赖（#3782）：同 notify 的写法，单独一组、
 * 可选——退款派发里的 recordGatewayRefundEvent 调用不传，标由派发路径
 * 自己做（#3781）。读退款记录的三个方法和 RefundOutcomeReader 是同一组
 * （#3947）：按 Job 读落库退款与拆分、按 PI 读网关外退款事件。
 * revertTopUpRefund 是反方向（#3952）：退款失败 / 取消后撤回，只有
 * webhook 这条路径做。
 */
export type GatewayRefundTopUpDeps = Pick<
  Repository,
  | "getTopUpByPaymentIntent"
  | "listGatewayRefundOutcomes"
  | "listGatewayRefundParts"
  | "listExternalGatewayRefundEvents"
  | "markTopUpRefunded"
  | "revertTopUpRefund"
>;

export async function recordGatewayRefundEvent(
  deps: {
    repo: Pick<LedgerRepository, "recordGatewayRefundEvent">;
    notify?: GatewayRefundNotifyDeps;
    topUps?: GatewayRefundTopUpDeps;
  },
  event: GatewayRefundEventNotice,
): Promise<void> {
  const origin = event.ledgerEntryId === undefined ? "external" : "platform";
  const { previousStatus, status } = await deps.repo.recordGatewayRefundEvent({
    refundId: event.refundId,
    paymentIntentId: event.paymentIntentId,
    amount: event.amount,
    origin,
    status: event.status,
    at: event.at,
  });
  if (isFailedStatus(status) && !isFailedStatus(previousStatus)) {
    opsAlert("refund-failed", {
      refundId: event.refundId,
      paymentIntentId: event.paymentIntentId,
      origin,
    });
  }
  if (
    deps.notify !== undefined &&
    origin === "platform" &&
    isPendingStatus(previousStatus) &&
    status === "succeeded"
  ) {
    await notifyRequesterOfGatewayRefund(deps.notify, event.refundId);
  }
  // 网关外退款确认成功（#3848）：和上面一样只看写入后存储里的 status，
  // 首次转 succeeded 才查（previousStatus 已是 succeeded 的是重放）
  if (
    deps.notify !== undefined &&
    origin === "external" &&
    status === "succeeded" &&
    previousStatus !== "succeeded"
  ) {
    await notifyAbsorbedShortfall(
      deps.notify,
      event.refundId,
      event.paymentIntentId,
    );
  }
  // 放在通知之后：通知只在「pending → succeeded 的迁移」时发、重投时不
  // 再发，标却每次 succeeded 都能补。反过来先标的话，标抛错让 webhook 回
  // 500，重投时事件已是 succeeded，那条通知就永远发不出去了。
  // 不看入参 event.status，看写入后存储里的 status（#2130）：乱序的旧
  // succeeded 事件被状态守卫挡住时存储里还是 failed，不能标。撤回同理
  // （#3952）：迟到的旧 failed 事件被挡住时存储里还是 succeeded，不撤回。
  if (deps.topUps === undefined) {
    return;
  }
  if (status === "succeeded") {
    await markRefundedTopUp(deps.topUps, event.paymentIntentId, event.refundId);
  } else if (isFailedStatus(status)) {
    await unmarkRefundedTopUp(deps.topUps, event.paymentIntentId);
  }
}

/**
 * 这笔补付所在的 Job / PI 上，网关已确认的已退与两种在途的退款
 * （settledTopUpRefund，#3947）：标与撤回共用同一份读法、看到同一个数
 * 据形状，再各按自己的口径取用——哪种在途拦哪一侧，见
 * markRefundedTopUp 和 unmarkRefundedTopUp。按 Job 读落库退款与拆分、按
 * PI 读网关外退款事件，各读一次。
 */
async function settledTopUpRefundOf(
  deps: GatewayRefundTopUpDeps,
  topUp: TopUp,
  paymentIntentId: string,
): Promise<SettledTopUpRefund> {
  const [outcomes, parts, externalEvents] = await Promise.all([
    deps.listGatewayRefundOutcomes([topUp.jobId]),
    deps.listGatewayRefundParts([topUp.jobId]),
    deps.listExternalGatewayRefundEvents([paymentIntentId]),
  ]);
  return settledTopUpRefund(
    paymentIntentId,
    outcomes.refunds,
    parts,
    externalEvents,
  );
}

/** Top-up 的实收：amount + fee + paymentFee（同资金来源里 Top-up 的 amount）。 */
function topUpReceived(topUp: Pick<TopUp, "amount" | "fee" | "paymentFee">): Cents {
  return topUp.amount + topUp.fee + topUp.paymentFee;
}

/**
 * 这笔 PaymentIntent 上有一笔已生效的补付、并且已确认的已退达到实收时，
 * 把补付标成 refunded、退款凭据写这条退款的退款号（#3782）。
 *
 * 只认 status 是 applied 且 appliedAt 非空的补付：markTopUpRefunded 也
 * 允许 void → refunded（ADR 0018「到账不能生效就退回」），pending / void
 * 的退款由各自的发起方处理；已经是 refunded 的（派发路径 #3781 先标
 * 过、或同一事件重放）读到补付那一步就返回，不读退款记录、不调标记，
 * 退款号以先标的为准。找不到补付（首次付款那笔 PI）同样只读这一次。
 * 已知缺口、这里不处理：读到 applied 之后、标之前，补付可能被并发改成
 * void，那样会被标成 refunded；本票不加条件更新。
 *
 * 已退的口径是 settledTopUpRefund（refund-ledger.ts，#3947）：只算网关
 * 已确认的——落库退款里状态为空或 succeeded 的、拆分里状态 succeeded
 * 的，加网关外 succeeded 的退款。同一 PI 上还有在途的就不标，等最后一笔
 * 确认的那次事件再标，退款号就是那一笔。在途有两种，这里都拦：
 * - pending / requires_action（落库的、拆分、没登记的网关外事件）；
 * - 状态为空的拆分（#3981）：状态为空就是这笔 part 还没有任何事件，
 *   派发先写 part、后写 pending 事件，两步之间（或事件写入失败后）就是
 *   这种形状，算已确认会让同一 PI 上另一笔的 succeeded 事件提前标（多
 *   标）。
 * 不能拿 getJobFundingSources 的 refunded 来比：它把在途的也算进去，第
 * 一轮网关回 pending、第二轮同步补足时，第二笔的事件会把还 pending 的
 * 第一笔算成已退、提前标（多标）。实收是 amount + fee + paymentFee（同
 * 资金来源里 Top-up 的 amount），不另读资金来源。只退了一部分不改。
 *
 * 标记这一侧最坏只能漏标、不会多标：多拦的（同步成功、refund.created
 * 还没落库的 part）只会晚标，由之后到达的事件补标。这句只说标记——标
 * 成之后那笔退款才在网关失败的，由 unmarkRefundedTopUp 撤回（#3952），
 * 撤回那一侧不把没有事件的拆分算在途，判错的代价是另一头（多退），所
 * 以两侧的口径不对称，原因写在那里。
 *
 * webhook 不在 exclusive("advance") 锁里，也不能加：几次读之间没有事务，
 * 不确定就不标。读库、标记抛错一律往上抛（#3782 的决定）：事件已经落
 * 库，路由回 500 后 Stripe 重投，这里幂等，重投时把没标成的补上。
 */
async function markRefundedTopUp(
  deps: GatewayRefundTopUpDeps,
  paymentIntentId: string,
  refundId: string,
): Promise<void> {
  const topUp = await deps.getTopUpByPaymentIntent(paymentIntentId);
  if (
    topUp === undefined ||
    topUp.status !== "applied" ||
    topUp.appliedAt === undefined
  ) {
    return;
  }
  const { hasPending, hasPartWithoutEvent, settled } =
    await settledTopUpRefundOf(deps, topUp, paymentIntentId);
  // 两种在途都拦（见上面的注释），有在途就不比金额
  if (hasPending || hasPartWithoutEvent || settled < topUpReceived(topUp)) {
    return;
  }
  await deps.markTopUpRefunded(topUp.id, refundId);
}

/**
 * 这笔 PaymentIntent 上有一笔生效过、被标成 refunded 的补付，而已确认
 * 的已退不再达到实收时，把补付撤回 applied（#3952）：标成 refunded 之后
 * 那笔退款才在网关失败 / 取消，钱实际没退回去。
 *
 * 只认 status 是 refunded 且 appliedAt 非空的补付（revertTopUpRefund 也
 * 只对这种起作用）：从没生效过的 refunded（pending / void 到账时不能
 * 生效、整笔退回，marketplace/jobs.ts 的 refundTopUp）是终态，和网关上
 * 这个 PI 后来的退款成不成功无关。applied 的（没标过、已撤回、同一事
 * 件重放）和找不到补付的，读到补付那一步就返回，不读退款记录、不调撤
 * 回。
 *
 * 撤回的条件：同一 PI 上有 pending / requires_action 的（落库的、拆
 * 分、没登记的网关外事件），或已确认的已退小于实收。读法与标记共用
 * （settledTopUpRefundOf），但不是标记条件的取反——两种在途里撤回只
 * 认 pending / requires_action，没有事件的拆分按已到账计
 * （settled + partWithoutEventAmount，#3981 打回）。
 *
 * 两侧口径不对称，因为判错的代价不一样。标记多拦一次只是晚标，之后到
 * 达的事件会补上；撤回多拦一次，补付就回到 applied，之后放弃时按
 * applied 的补付再出一遍退款分录，而钱在网关上其实已经退满——多退。
 * 「没有事件的拆分」在撤回的时候会自然出现，不能当在途拦：
 * 1. 一笔退款把补付退满、事件 succeeded，补付标成 refunded；
 * 2. 这笔退款在网关上失败、failed 事件到达，撤回 applied（这一步是对
 *    的）；
 * 3. Operator 作废这笔，下一轮派发重派、网关同步成功，派发当场把补付
 *    标回 refunded。新派那笔的 refund.created 还没落库，part 的状态是
 *    空的；
 * 4. Stripe 重投第 2 步那条 failed 事件。旧那笔作废后读不到，PI 上只剩
 *    新派那笔、没有事件。按标记的口径它算在途，就会把第 3 步刚标的
 *    refunded 撤回，落到上面的多退。
 * 新派那笔之后真的失败，状态变成 failed：不在已确认的合计里，合计不够
 * 实收，照常撤回。
 *
 * 不看失败的是不是退款凭据那一笔——分两笔退满时凭据是后一笔，失败的
 * 可以是前一笔。也不只认「首次转失败」：撤回抛错后 Stripe 重投时这笔退
 * 款的状态已经是 failed，按首次判断会漏掉；重放靠上面的幂等，数据仍然
 * 退满的（失败的是多退的那笔）也不调撤回。撤回之后在途的那笔确认成功，
 * succeeded 事件会把它重新标上，退款号是那一笔。
 *
 * 派发那边不撤回（#3952 的代拍板）：派发只在发出退款的那一刻知道网关
 * 状态，拿不到「后来失败了」的信号；撤回后那笔 part 作废重派成功，派
 * 发自己会重新标。
 *
 * 已知缺口、这里不处理：几次读之间没有事务——succeeded 事件读完退款记
 * 录之后、标之前，并发的 failed 事件读到补付还是 applied 就返回，随后
 * 补付被标成 refunded，这一回会漏撤回，要等这个 PI 上再来一条 failed /
 * canceled 事件。读库、撤回抛错一律往上抛（同标记）：事件已经落库，路
 * 由回 500 后 Stripe 重投，这里幂等。
 */
async function unmarkRefundedTopUp(
  deps: GatewayRefundTopUpDeps,
  paymentIntentId: string,
): Promise<void> {
  const topUp = await deps.getTopUpByPaymentIntent(paymentIntentId);
  if (
    topUp === undefined ||
    topUp.status !== "refunded" ||
    topUp.appliedAt === undefined
  ) {
    return;
  }
  const { hasPending, settled, partWithoutEventAmount } =
    await settledTopUpRefundOf(deps, topUp, paymentIntentId);
  // 没有事件的拆分按已到账计（hasPartWithoutEvent 在这里不看）：它的
  // 金额加进已确认的合计再比
  if (hasPending || settled + partWithoutEventAmount < topUpReceived(topUp)) {
    await deps.revertTopUpRefund(topUp.id);
  }
}

/**
 * 平台退款确认成功后给发单方一侧补发恰好一条 jobRefunded（#2947）。整段
 * try/catch：通知只是附带效果，任何一步失败都不让 webhook 回 5xx（重投
 * 的旧事件被状态守卫挡住，不会再走到这里，重试也补不回来）；失败只打
 * 一行日志（写法同 refund-dispatch，不带金额、userId、错误 message）。
 * 收件人由 paymentRecipientsFor 现查：个人 Requester 只发本人，企业单
 * 发给发布 Member + 全部 Org Admin（去重，#3429）。派发当场确认的退款
 * 由派发规则发，走不到这里。
 *
 * 发之前先占位（#3962，#3960 方案 B）：和网关外入口、派发轮末共用同一
 * 张占位表，同一张 Job 的同一条退款分录三个入口只发一条（占位、标失败
 * 见 claimAndSendJobRefunded）。占不到位的两种情况都交给派发轮：别的
 * 入口已经发过的不重复发；该 Job 还有待派发分录的，等派发轮把它退
 * 完、轮末发。
 *
 * 占位带 reference 条件（#3985）：判断「退完了」读出的 reference 集合
 * 原样交给占位核对。读与占位之间财务登记了一笔网关外退款时，库里的
 * reference 已经对不上，这里不占、不发——已接受的代价是这一轮漏发；
 * 这张 Job 没有差额、也没有待派发分录的话，派发轮不会再碰它，没有人
 * 补发这一条。
 */
async function notifyRequesterOfGatewayRefund(
  deps: GatewayRefundNotifyDeps,
  refundId: string,
): Promise<void> {
  // jobId 先定下来再做事：后面的失败日志都能带上它是哪张单；还没查到
  // 就抛错时只有退款号可定位，日志里以退款号顶替
  let jobId: string | undefined;
  try {
    jobId = await deps.repo.findGatewayRefundJobId(refundId);
    // 查不到（未知退款号、已作废）：没有收件人可算
    if (jobId === undefined) {
      return;
    }
    // outcomes / parts 各一条 SQL，只查这张 Job（#1101）
    const [outcomes, parts] = await Promise.all([
      deps.repo.listGatewayRefundOutcomes([jobId]),
      deps.repo.listGatewayRefundParts([jobId]),
    ]);
    if (hasUnsettledRefund(outcomes.refunds, parts)) {
      return;
    }
    if (await hasUnabsorbedShortfall(deps.repo, outcomes, parts)) {
      return;
    }
    await claimAndSendJobRefunded(
      deps,
      jobId,
      registeredReferences(outcomes.refunds, parts),
    );
  } catch (error) {
    console.error(
      `notification jobRefunded ${jobId ?? refundId}: ${errorNameOf(error)}`,
    );
  }
}

/**
 * 占位并发一条 jobRefunded（两个 webhook 入口共用，#3962；派发轮末在
 * refund-dispatch 里有同一段）。占位是一条独立的单条语句、不进事务，
 * 两个入口并发去占同一个键也只有一方占得到，不发的一方直接返回。
 *
 * 发送失败（查收件人或任一收件人 publish 抛错）把占位标失败，由派发轮
 * 每轮开头重发（#3434）：webhook 侧重投补不回来，事件已是 succeeded、
 * 不算迁移，走不到这两个入口。标记这一步抛错只记日志，占位留在未标
 * 失败的状态、不重发；占位成功后、发送之前进程崩溃也一样会漏发——
 * 与派发轮末同一类已知缺口（#3369 的 decided）。占位本身抛错往上抛，
 * 由入口的外层 try/catch 记日志（那时 jobId 已经查到）。
 *
 * references 是入口判断「退完了」时读出的这张 Job 已登记的退款号，原样
 * 交给占位核对（#3985）：读与占位之间财务登记了一笔网关外退款的话，
 * 库里的 reference 已经和它对不上，占位返回 null、不发。这一轮漏发，
 * 留给之后的事件或派发轮再判——宁可漏发，不可提前发。派发轮末不传
 * （它和登记在同一把锁里，见 refund-dispatch）。
 */
async function claimAndSendJobRefunded(
  deps: GatewayRefundNotifyDeps,
  jobId: string,
  references: readonly string[],
): Promise<void> {
  // null：已被占过（任一入口发过、派发轮末发过），或该 Job 还有待派发
  // 分录（派发轮发最后一轮时会发）——都不发；或已登记的 reference 与
  // 读出来的对不上（#3985，并发登记，留给之后的事件）——也不发
  const claimed = await deps.repo.claimJobRefundedNotice(jobId, references);
  if (claimed === null) {
    return;
  }
  const delivered = await sendJobRefunded(deps, jobId);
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

/**
 * 网关外退款确认成功后，差额被它全部吸收的 Job 补发恰好一条 jobRefunded
 * （#3848，#3717 的已知缺口）。整段 try/catch：通知只是附带效果，任何
 * 一步失败都不让 webhook 回 5xx，只打一行日志（同上）。
 *
 * 只在 Job 有退款差额时才走：网关外退款吸收的是派发退不出去的那部分，
 * 没有差额的 Job 不发（和以前一致）。退没退完用和平台入口同一套判断
 * （hasUnsettledRefund、hasUnabsorbedShortfall）：同 Job 的别的退款还在途
 * 或已失败、差额只被吸收一部分的都不发，等后面的了结。
 *
 * 发且只发一次靠占位（claimJobRefundedNotice，和平台入口、派发轮末共用
 * 同一张表，#3962）：事件重放、succeeded 后晚到的 pending 到不了这里
 * （状态守卫与 previousStatus 判断），别的入口已经发过的占不到位，都
 * 不重复发。发送失败把占位标失败，由派发轮每轮开头重发（#3434）；不
 * 写账本、不改已有分录（#3656 方案 A：网关外退款只在读时抵扣）。
 *
 * 占位带 reference 条件（#3985，同平台入口）：判断用的 reference 集合
 * 原样交给占位核对，读与占位之间财务登记了一笔网关外退款时不占、不
 * 发，这一轮漏发，等这张 Job 之后的 webhook 事件或派发轮再判。
 */
async function notifyAbsorbedShortfall(
  deps: GatewayRefundNotifyDeps,
  refundId: string,
  paymentIntentId: string,
): Promise<void> {
  // 同上：还没查到 Job 就抛错时，日志里以退款号顶替
  let jobId: string | undefined;
  try {
    jobId = await deps.repo.findJobIdByPaymentIntent(paymentIntentId);
    // 这笔 PaymentIntent 不属于任何 Job（或形状非法）：没有收件人可算
    if (jobId === undefined) {
      return;
    }
    const [outcomes, parts] = await Promise.all([
      deps.repo.listGatewayRefundOutcomes([jobId]),
      deps.repo.listGatewayRefundParts([jobId]),
    ]);
    // 没有差额：网关外退款吸收不了什么，不发，也不多查
    if (outcomes.shortfalls.length === 0) {
      return;
    }
    if (hasUnsettledRefund(outcomes.refunds, parts)) {
      return;
    }
    if (await hasUnabsorbedShortfall(deps.repo, outcomes, parts)) {
      return;
    }
    await claimAndSendJobRefunded(
      deps,
      jobId,
      registeredReferences(outcomes.refunds, parts),
    );
  } catch (error) {
    console.error(
      `notification jobRefunded ${jobId ?? refundId}: ${errorNameOf(error)}`,
    );
  }
}

/**
 * 这张 Job 还有没了结的退款：已落库的退款或拆分（gateway_refunds /
 * gateway_refund_parts，带事件的最新状态）里有一笔在途（pending /
 * requires_action）或已失败 / 取消。两个补发入口都先看它：在途的等最后
 * 一笔确认的那次事件再发（两笔 pending 时发一条，一条 Job 一条）；失败
 * 的等作废重派后的新退款确认（#2974）。
 */
function hasUnsettledRefund(
  refunds: readonly Pick<GatewayRefundRecord, "gatewayStatus">[],
  parts: readonly Pick<GatewayRefundPartRecord, "gatewayStatus">[],
): boolean {
  return [...refunds, ...parts].some((record) =>
    isUnsettledStatus(record.gatewayStatus),
  );
}

/**
 * 这张 Job 的退款差额有没有被吸收完（#3717，#3656 方案 A 读侧抵扣）：按
 * PaymentIntent 归集差额，逐个 PI 和 succeeded、未登记的网关外退款额度比
 * （只认 succeeded；每行封顶到该行差额，结果和按 PI 比合计一样）。有一
 * 个 PI 的差额超出额度就是没退完：部分吸收、pending 未确认、登记过的网关
 * 外退款不算额度。没有差额记录时不算没吸收，也不多查；有差额时额度按
 * PI 一次查出（多一条 SQL，#1101）。recordedReferences 用调用方已读的
 * refunds 与 parts 的 reference（registeredReferences）——财务登记过的
 * 网关外退款已在落库记录里，同一笔钱只算一次。
 */
async function hasUnabsorbedShortfall(
  repo: RefundOutcomeReader,
  outcomes: Awaited<ReturnType<Repository["listGatewayRefundOutcomes"]>>,
  parts: readonly Pick<GatewayRefundPartRecord, "reference">[],
): Promise<boolean> {
  const shortfallsByIntent = new Map<string, Cents>();
  for (const record of outcomes.shortfalls) {
    shortfallsByIntent.set(
      record.paymentIntentId,
      (shortfallsByIntent.get(record.paymentIntentId) ?? 0) + record.shortfall,
    );
  }
  if (shortfallsByIntent.size === 0) {
    return false;
  }
  const externalByIntent = succeededExternalByIntent(
    await repo.listExternalGatewayRefundEvents([...shortfallsByIntent.keys()]),
    new Set(registeredReferences(outcomes.refunds, parts)),
  );
  return [...shortfallsByIntent].some(
    ([intentId, shortfall]) => shortfall > (externalByIntent.get(intentId) ?? 0),
  );
}

/**
 * 这张 Job 已登记的退款号（gateway_refunds 与 gateway_refund_parts 的
 * reference，不含已作废的），取自入口第 1 步读出的结果。吸收判断拿它
 * 排除登记过的网关外退款；占位拿同一份去核对「读出之后没有并发登记」
 * （#3985）——读数变了，按旧读数算出的「已吸收」就不能作数。
 */
function registeredReferences(
  refunds: readonly Pick<GatewayRefundRecord, "reference">[],
  parts: readonly Pick<GatewayRefundPartRecord, "reference">[],
): string[] {
  return [
    ...refunds.map((refund) => refund.reference),
    ...parts.map((part) => part.reference),
  ];
}

/**
 * 给发单方一侧发一条 jobRefunded（不带金额）：所有收件人都发成功返回
 * true；getJob 查不到也返回 true——分录都来自这张 Job，正常查得到，
 * 查不到就是没有收件人可算，免得占位被反复重发。查收件人、每个 publish
 * 各自兜住，只记一行日志（不带 userId、金额、错误 message），照旧发给
 * 其余收件人；任一步失败返回 false，由调用方决定要不要标失败占位。
 * 收件人由 paymentRecipientsFor 现查：个人 Requester 只发本人，企业单
 * 发给发布 Member + 全部 Org Admin（去重，#3429）。
 */
async function sendJobRefunded(
  deps: GatewayRefundNotifyDeps,
  jobId: string,
): Promise<boolean> {
  let recipients: string[];
  try {
    const job = await deps.repo.getJob(jobId);
    if (job === undefined) {
      return true;
    }
    recipients = await paymentRecipientsFor(deps, job.requesterId, jobId);
  } catch (error) {
    console.error(`notification jobRefunded ${jobId}: ${errorNameOf(error)}`);
    return false;
  }
  let delivered = true;
  for (const userId of recipients) {
    try {
      await deps.notifier.publish(userId, { kind: "jobRefunded", jobId });
    } catch (error) {
      console.error(`notification jobRefunded ${jobId}: ${errorNameOf(error)}`);
      delivered = false;
    }
  }
  return delivered;
}

/** 错误类型名（Error 取 name，非 Error 取 typeof）：日志不打 message，可能含隐私。 */
function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
