// 网关外退款登记的 core 命令（#2093 拆 1/2，#1995，ADR 0018）：财务
// Operator 给出 Job、退款分录、Stripe 退款号与原因，命令向网关
// （getRefund，#2091）核对这笔退款确实存在且已成功、属于该 Job 的首次
// 付款、金额与分录相等，通过后才在 exclusive("advance") 锁内调存储层
// registerExternalRefund（#2092）写 gateway_refunds 与审计表
// gateway_refund_registrations。网关调用与资金来源核对都在锁外（不在
// advance 锁里调 Stripe）；核对与写库之间被派发规则抢先时，存储层的
// alreadyRecorded / duplicateRefundId 兜住并发冲突。财务权限门禁在命令
// 层之上（ADR 0006 / 0012），由下一张子票接到 commandsFor；页面见
// #2094。本入口只登记首次付款上的全额退款（#1995 的 sandcastle:decided）：
// Top-up 付款上的退款（gateway_refund_parts）、部分退款 / 差额、
// refund.failed 去 #2096。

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
  /** 退款不在该 Job 的首次付款上（Top-up 的付款、别的 Job、或该 Job 还没有首次付款）。 */
  | "paymentNotOfJob"
  /** 网关退款金额与分录金额不相等。 */
  | "amountMismatch"
  /** 退款号已登记过（全平台只能登记一次）。 */
  | "duplicateRefundId"
  /** 分录已有网关退款、差额或拆分记录。 */
  | "alreadyRecorded"
  /** 向网关核对时网关故障（不回显网关原文）。 */
  | "gatewayUnavailable";

export class RefundRegistrationError extends Error {
  readonly code: RefundRegistrationErrorCode;

  constructor(code: RefundRegistrationErrorCode, message: string) {
    super(`refund registration rejected (${code}): ${message}`);
    this.name = "RefundRegistrationError";
    this.code = code;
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
}

/** 网关外退款登记命令（#2133 挂到 createMarketplace）。 */
export interface RefundRegistrationCommands {
  /**
   * 登记一笔网关外退款：先校验全部输入，再向网关核对（存在、已成功、
   * 属于该 Job 的首次付款、金额与分录相等），通过才在
   * exclusive("advance") 锁内写库。任一步不通过抛
   * RefundRegistrationError，不写库。
   */
  registerExternalRefund(input: RegisterExternalRefundInput): Promise<void>;
  /** 该 Job 还能登记的退款分录（给登记页选分录用）；jobId 不是字符串按查无处理。 */
  listRegistrableRefundEntries(
    jobId: unknown,
  ): Promise<RegistrableRefundEntry[]>;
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

      // 必须退在该 Job 的首次付款上：jobId 填错会把已退算到别的 Job。
      // Job 没有首次付款（付款记录还没拿到 PI）或只有 Top-up 匹配都拒；
      // Top-up 上的退款去 #2096 的拆分路径。
      const sources =
        (await repo.getJobFundingSources([jobId])).get(jobId) ?? [];
      const initialPayment = sources.find(
        (source) => source.kind === "initial_payment",
      );
      if (
        initialPayment === undefined ||
        initialPayment.paymentIntentId !== refund.paymentIntentId
      ) {
        throw new RefundRegistrationError(
          "paymentNotOfJob",
          "refund is not on the job's initial payment",
        );
      }

      // 金额必须与分录相等：填小了剩余部分会被派发规则永久跳过，填大
      // 了会把已退算到别的 Job。
      if (refund.amount !== entry.amount) {
        throw new RefundRegistrationError(
          "amountMismatch",
          "refund amount differs from ledger entry amount",
        );
      }

      const paymentIntentId = refund.paymentIntentId;
      const amount = entry.amount;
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
