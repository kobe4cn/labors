// 网关外退款登记的 core 命令（#2093 拆 1/2，#1995，ADR 0018）：财务
// Operator 给出 Job、退款分录、Stripe 退款号与原因，命令向网关
// （getRefund，#2091）核对这笔退款确实存在且已成功、退在该分录的资金
// 来源上、金额与该来源本应退的金额相等，通过后才在 exclusive("advance")
// 锁内调存储层写 gateway_refund_parts（拆分路径，#2096）或
// gateway_refunds（原路径）与审计表 gateway_refund_registrations。网关
// 调用与资金来源核对都在锁外（不在 advance 锁里调 Stripe）；核对与写
// 库之间被派发规则抢先时，存储层的 alreadyRecorded / duplicateRefundId
// 兜住并发冲突。财务权限门禁在命令层之上（ADR 0006 / 0012），由下一张
// 子票接到 commandsFor；页面见 #2094。原路径（分录产生时没有已生效
// Top-up）登记首次付款上的全额退款；拆分路径（有 effectiveAt 不晚于
// 分录 at 的已生效 Top-up，与退款派发 #2087 的固定规则同一口径）按
// PaymentIntent 逐笔登记到 gateway_refund_parts，其余来源留给派发规则
// 接着退（ADR 0018）。原路径上的部分退款（首次付款、金额小于分录）
// 要 Operator 确认差额，确认后同一事务写 gateway_refund_shortfalls
// （#2274）；refund.failed 去 #2096。

import { MAX_REJECTION_REASON_LENGTH } from "../acceptance";
import type { RegistrableRefundEntry } from "../ports";
import type { GatewayRefundInfo } from "../ports/payments";
import { parseStrictText } from "../text-fields";
import type { MarketplaceContext } from "./context";

export type RefundRegistrationErrorCode =
  /** jobId / ledgerEntryId 不是字符串。 */
  | "invalidInput"
  /** 退款号不是 re_ 开头的合法 Stripe 退款号。 */
  | "invalidRefundId"
  /** 原因不是合法的非空单行文本。 */
  | "invalidReason"
  /** 分录不在该 Job 待登记的退款分录里（listRegistrableRefundEntries）。 */
  | "entryNotRegistrable"
  /** 网关上没有这个退款号（手工抄错是正常输入，不是故障）。 */
  | "refundNotFound"
  /** 退款在网关上还没成功（pending / failed 等）。 */
  | "refundNotSucceeded"
  /** 退款不在该分录的资金来源上（原路径：首次付款；拆分路径：首次付款
   * 加 effectiveAt 不晚于分录 at 的 Top-up。别的 Job、还没生效的
   * Top-up、或该 Job 还没有首次付款都算）。 */
  | "paymentNotOfJob"
  /** 网关退款金额与分录金额不相等（原路径），或与该来源本应退的金额不相等（拆分路径）。
   * 原路径上退款金额小于分录金额时错误带 refundAmount 与
   * shortfallConfirmable: true，Operator 确认差额（acceptShortfall: true）
   * 后可以登记（#2274）。 */
  | "amountMismatch"
  /** 退款号已登记过（全平台只能登记一次）。 */
  | "duplicateRefundId"
  /** 分录已有网关退款、差额或拆分记录（拆分路径：该 PaymentIntent 已有 part）。 */
  | "alreadyRecorded"
  /** 向网关核对时网关故障（不回显网关原文）。 */
  | "gatewayUnavailable";

export class RefundRegistrationError extends Error {
  readonly code: RefundRegistrationErrorCode;
  /** amountMismatch 时网关上的退款金额（含 Service Fee），供页面出确认步骤。 */
  readonly refundAmount?: number;
  /** 只有「原路径、首次付款、退款金额小于分录金额」时为 true：确认差额后可登记。 */
  readonly shortfallConfirmable?: boolean;

  constructor(
    code: RefundRegistrationErrorCode,
    message: string,
    details?: { refundAmount?: number; shortfallConfirmable?: boolean },
  ) {
    super(`refund registration rejected (${code}): ${message}`);
    this.name = "RefundRegistrationError";
    this.code = code;
    this.refundAmount = details?.refundAmount;
    this.shortfallConfirmable = details?.shortfallConfirmable;
  }
}

/** instanceof 之外再认 name：路由层与 core 在测试里可能落在两个模块实例上（vi.resetModules）。 */
export function isRefundRegistrationError(
  error: unknown,
): error is RefundRegistrationError {
  if (error instanceof RefundRegistrationError) {
    return true;
  }
  return (
    error instanceof Error && error.name === "RefundRegistrationError"
  );
}

/**
 * Stripe 退款号（手工从 Stripe 后台抄进来的，按不可信输入处理）：re_
 * 后跟 1–250 个字母、数字、下划线。不合法回落 undefined——控制字符、
 * 反斜杠、协议与 @、全角近形字符等都进不了这个白名单。
 */
const STRIPE_REFUND_ID = /^re_[A-Za-z0-9_]{1,250}$/;

export function parseStripeRefundId(input: unknown): string | undefined {
  if (typeof input !== "string") {
    return undefined;
  }
  return STRIPE_REFUND_ID.test(input) ? input : undefined;
}

/** 登记命令的输入：Operator 填写的字段一律按不可信输入先校验再用。 */
export interface RegisterExternalRefundInput {
  jobId: unknown;
  ledgerEntryId: unknown;
  /** Stripe 退款号（re_…），抄自 Stripe 后台。 */
  refundId: unknown;
  /** Operator 写明的原因（自由文本，不进日志、不回显）。 */
  reason: unknown;
  /** 调用方已确认的操作人（requireUser 得到，非用户输入）。 */
  operatorId: string;
  /**
   * Operator 确认接受差额（#2274）：只认布尔 true，其他值（"yes"、1、
   * 数组等）一律按未确认处理。只对原路径、首次付款上的部分退款起作用。
   */
  acceptShortfall?: unknown;
}

/** 网关外退款登记命令（#2133 挂到 createMarketplace）。 */
export interface RefundRegistrationCommands {
  /**
   * 登记一笔网关外退款：先校验全部输入，再向网关核对（存在、已成功、
   * 退在该分录的资金来源上、金额与该来源本应退的金额相等），通过才在
   * exclusive("advance") 锁内写库——原路径写 gateway_refunds、拆分路径
   * 写 gateway_refund_parts。任一步不通过抛 RefundRegistrationError，
   * 不写库。
   */
  registerExternalRefund(input: RegisterExternalRefundInput): Promise<void>;
  /** 该 Job 还能登记的退款分录（给登记页选分录用）；jobId 不是字符串按查无处理。 */
  listRegistrableRefundEntries(
    jobId: unknown,
  ): Promise<RegistrableRefundEntry[]>;
}

/**
 * 拆分路径上该来源本应退的金额（#2096，续退重算的同一口径，#2088）：
 * min(该来源可退余额, 分录剩余金额)。可退余额 = 实收 − 已退；
 * countedRefund 为真时这笔退款已被 gateway_refund_events 的 external
 * 事件计入已退（站外退款的 webhook 先到），把它加回来——登记落下的
 * part 会正式记一次，不能再扣第二次。填小了剩余部分没有来源可退
 * （part 已占住该 PaymentIntent），填大了把同一来源的已退算两次。
 */
export function expectedSplitPartAmount(input: {
  /** 该来源实收金额（含 Service Fee）。 */
  sourceAmount: number;
  /** 该来源按 refund-ledger 口径已退的金额。 */
  sourceRefunded: number;
  /** 分录剩余可登记金额。 */
  entryRemaining: number;
  /** 这笔退款是否已被 external 事件计入 sourceRefunded。 */
  countedRefund: boolean;
  /** 这笔网关退款的金额。 */
  refundAmount: number;
}): number {
  const refundable = Math.max(
    input.sourceAmount -
      input.sourceRefunded +
      (input.countedRefund ? input.refundAmount : 0),
    0,
  );
  return Math.min(refundable, input.entryRemaining);
}

/** 校验登记原因（外部输入）：parseStrictText 之上再拒空串 / 只有空白。 */
function parseRegistrationReason(input: unknown): string {
  if (typeof input !== "string") {
    throw new RefundRegistrationError(
      "invalidReason",
      "reason must be a string",
    );
  }
  const parsed = parseStrictText(input, MAX_REJECTION_REASON_LENGTH);
  if ("error" in parsed) {
    throw new RefundRegistrationError(
      "invalidReason",
      `reason rejected (${parsed.error})`,
    );
  }
  if (parsed.text === "") {
    throw new RefundRegistrationError(
      "invalidReason",
      "reason must not be empty or blank",
    );
  }
  return parsed.text;
}

export function createRefundRegistrationCommands(
  ctx: MarketplaceContext,
): RefundRegistrationCommands {
  const { clock, repo, payments } = ctx;

  return {
    async registerExternalRefund(input) {
      if (input.operatorId === "") {
        throw new Error("operator id must not be empty");
      }
      const operatorId = input.operatorId;
      // 进锁、查库、调网关之前把全部输入校验完：失败路径无副作用。
      if (
        typeof input.jobId !== "string" ||
        typeof input.ledgerEntryId !== "string"
      ) {
        throw new RefundRegistrationError(
          "invalidInput",
          "job id and ledger entry id must be strings",
        );
      }
      const jobId = input.jobId;
      const ledgerEntryId = input.ledgerEntryId;
      const refundId = parseStripeRefundId(input.refundId);
      if (refundId === undefined) {
        throw new RefundRegistrationError(
          "invalidRefundId",
          "refund id must look like re_…",
        );
      }
      const reason = parseRegistrationReason(input.reason);

      // 分录白名单：必须在 listRegistrableRefundEntries(jobId) 的结果里
      // （形状口径同退款派发的待派发查询 listPendingRefundEntries，且三张
      // 网关表都还没有记录）。
      // 分录属于别的 Job、不是退款分录、已经登记 / 派发过，都落在这里。
      const entry = (await repo.listRegistrableRefundEntries(jobId)).find(
        (candidate) => candidate.id === ledgerEntryId,
      );
      if (entry === undefined) {
        throw new RefundRegistrationError(
          "entryNotRegistrable",
          "ledger entry is not a registrable refund entry of this job",
        );
      }

      // 向网关核对：手工抄错退款号是正常输入（refundNotFound），网关
      // 自己的故障按 gatewayUnavailable 拒，不回显 Stripe 原文。
      let refund: GatewayRefundInfo | undefined;
      try {
        refund = await payments.getRefund(refundId);
      } catch {
        throw new RefundRegistrationError(
          "gatewayUnavailable",
          "payment gateway is unavailable",
        );
      }
      if (refund === undefined) {
        throw new RefundRegistrationError(
          "refundNotFound",
          "refund does not exist on the gateway",
        );
      }
      if (refund.status !== "succeeded") {
        throw new RefundRegistrationError(
          "refundNotSucceeded",
          "refund is not succeeded on the gateway",
        );
      }

      // 资金来源核对按分录的路径分流（#2096）：原路径只认首次付款、金额
      // 与分录相等；拆分路径按退款的 PaymentIntent 在该分录的资金来源
      // （首次付款 + effectiveAt 不晚于分录 at 的 Top-up，#2087 固定
      // 规则）里逐笔登记。
      const sources =
        (await repo.getJobFundingSources([jobId])).get(jobId) ?? [];
      const paymentIntentId = refund.paymentIntentId;
      if (entry.path === "split") {
        const source = sources.find(
          (candidate) =>
            (candidate.kind === "initial_payment" ||
              candidate.effectiveAt.getTime() <= entry.at.getTime()) &&
            candidate.paymentIntentId === paymentIntentId,
        );
        // PI 不在该分录的资金来源里：jobId 填错、退在还没生效的 Top-up
        // 上、或该来源还没有 PI，都会把已退算到不该算的地方。
        if (source === undefined) {
          throw new RefundRegistrationError(
            "paymentNotOfJob",
            "refund is not on a funding source of this entry",
          );
        }
        // 该 PaymentIntent 已有 part：份额已记上（登记与派发都可能写），
        // 同一来源不登记第二次。
        const parts = (await repo.listGatewayRefundParts([jobId])).filter(
          (part) => part.ledgerEntryId === entry.id,
        );
        if (
          parts.some((part) => part.paymentIntentId === paymentIntentId)
        ) {
          throw new RefundRegistrationError(
            "alreadyRecorded",
            "this payment intent already has a refund part on this entry",
          );
        }
        // 站外退款的 webhook 可能已把这笔退款作为 external 事件算进来源
        // 的 refunded（refund-ledger 口径，#2129）：确认计入时把这笔加
        // 回来，不扣第二次。判定与 refund-ledger 同口径——事件落在同一
        // PI 上、origin external、非失败、退款号还没落库（reference 只
        // 收本 Job 的落库记录；登记到别的 Job 的极端数据由存储层的
        // duplicateRefundId 兜住）。
        const [outcomes, events] = await Promise.all([
          repo.listGatewayRefundOutcomes([jobId]),
          repo.listGatewayRefundEvents(),
        ]);
        const recordedReferences = new Set(
          [...outcomes.refunds, ...parts].map((record) => record.reference),
        );
        const event = events.find((item) => item.refundId === refundId);
        const counted =
          event !== undefined &&
          event.paymentIntentId === paymentIntentId &&
          event.origin === "external" &&
          event.status !== "failed" &&
          event.status !== "canceled" &&
          !recordedReferences.has(refundId);

        // 金额必须等于该来源本应退的金额（#2088 续退重算的同一口径）。
        if (
          refund.amount !==
          expectedSplitPartAmount({
            sourceAmount: source.amount,
            sourceRefunded: source.refunded,
            entryRemaining: entry.remainingAmount,
            countedRefund: counted,
            refundAmount: refund.amount,
          })
        ) {
          throw new RefundRegistrationError(
            "amountMismatch",
            "refund amount differs from the amount this source owes",
          );
        }

        // 只有写库进 advance 锁（与退款派发规则同一把锁）：派发已调网关、
        // 还没落记录时并发登记，登记先写、派发的 recordGatewayRefundPart
        // 会被幂等语义吞掉——网关侧退了两次钱，记录只剩手工那次。锁内
        // 不再调网关；校验与写库之间被派发规则抢先拆满时，存储层的
        // alreadyRecorded 兜住（parts 合计不超分录金额）。
        const result = await repo.exclusive("advance", () =>
          repo.registerExternalRefundPart({
            ledgerEntryId,
            jobId,
            paymentIntentId,
            amount: refund.amount,
            refundId,
            reason,
            operatorId,
            at: clock.now(),
          }),
        );
        if (!result.ok) {
          throw new RefundRegistrationError(
            result.reason,
            "registration conflicts with an existing record",
          );
        }
        return;
      }

      // 原路径（分录产生时没有已生效 Top-up）：必须退在该 Job 的首次
      // 付款上，金额与分录相等。jobId 填错会把已退算到别的 Job；Job
      // 没有首次付款（付款记录还没拿到 PI）或只有 Top-up 匹配都拒。
      const initialPayment = sources.find(
        (source) => source.kind === "initial_payment",
      );
      if (
        initialPayment === undefined ||
        initialPayment.paymentIntentId !== paymentIntentId
      ) {
        throw new RefundRegistrationError(
          "paymentNotOfJob",
          "refund is not on the job's initial payment",
        );
      }

      // 金额大于分录一律拒：会把已退算到别的 Job。小于分录时剩余部分
      // 会被派发规则永久跳过，所以要 Operator 明确确认差额（人已拍板，
      // #2096 Q2：只对首次付款开放）；确认后同一事务写差额记录，差额是
      // 终止状态，不自动补退。
      // 网关给的退款金额必须是正的整数分（#2313 代理验收）：下面拆成
      // 「大于 / 小于」两次比较后，NaN 两边都不成立、会落到相等分支照常
      // 写库（原来的 !== 会拒），这里先挡掉；口径同 refund-backfill。
      if (!Number.isSafeInteger(refund.amount) || refund.amount <= 0) {
        throw new RefundRegistrationError(
          "amountMismatch",
          "refund amount is not a positive integer",
        );
      }
      if (refund.amount > entry.amount) {
        throw new RefundRegistrationError(
          "amountMismatch",
          "refund amount exceeds ledger entry amount",
          { refundAmount: refund.amount },
        );
      }
      let shortfall:
        | { entryAmount: number; refundedAmount: number; shortfall: number }
        | undefined;
      if (refund.amount < entry.amount) {
        if (input.acceptShortfall !== true) {
          throw new RefundRegistrationError(
            "amountMismatch",
            "refund amount is less than ledger entry amount",
            { refundAmount: refund.amount, shortfallConfirmable: true },
          );
        }
        shortfall = {
          entryAmount: entry.amount,
          refundedAmount: refund.amount,
          shortfall: entry.amount - refund.amount,
        };
      }

      const amount = refund.amount;
      // 只有写库进 advance 锁（与退款派发规则同一把锁）：派发已调网关、
      // 还没落记录时并发登记，登记先写、派发的 recordGatewayRefund 会被
      // ON CONFLICT 静默吞掉——网关侧退了两次钱，记录只剩手工那次。锁
      // 内不再调网关。
      const result = await repo.exclusive("advance", () =>
        repo.registerExternalRefund({
          ledgerEntryId,
          jobId,
          paymentIntentId,
          amount,
          refundId,
          reason,
          operatorId,
          at: clock.now(),
          ...(shortfall === undefined ? {} : { shortfall }),
        }),
      );
      if (!result.ok) {
        throw new RefundRegistrationError(
          result.reason,
          "registration conflicts with an existing record",
        );
      }
    },

    async listRegistrableRefundEntries(jobId) {
      if (typeof jobId !== "string") {
        return [];
      }
      return repo.listRegistrableRefundEntries(jobId);
    },
  };
}
