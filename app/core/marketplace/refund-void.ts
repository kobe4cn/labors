// 网关退款作废的 core 命令（#2345，#2276 拆 4/5）：平台发出的退款在
// Stripe 上 failed / canceled 之后，财务 Operator 把这笔退款作废，分录
// 回到待派发，退款派发规则下一轮按原路径重新退款（新退款号落新行，
// #2342 的部分唯一索引放行）。三条同时满足才放行：退款号在
// listVoidableGatewayRefunds(jobId) 里属于这条分录、最新退款事件是
// failed 或 canceled、距 createdAt 满 24 小时（Stripe 幂等键 24 小时后
// 失效，提前作废会让重新派发拿回失败的旧退款号；人已拍板 #2276 Q2：
// gateway_refunds 用 created_at，parts 用自己的 createdAt）。校验与写库
// 都在 exclusive("advance") 锁内（与退款派发规则同一把锁），24 小时每次
// 按调用时的 clock 现算。财务权限门禁在命令层（commandsFor，ADR 0006）；
// 原因的格式校验在路由层（parseStrictText），这里只拒非字符串和空白。

import type { MarketplaceContext } from "./context";

export type GatewayRefundVoidErrorCode =
  /** jobId / ledgerEntryId / refundId 不是字符串。 */
  | "invalidInput"
  /** 原因不是字符串，或是空串 / 只有空白。 */
  | "invalidReason"
  /**
   * 退款号不在该 Job 该分录的未作废退款里：别的 Job、别的分录、不存在，
   * 或已经作废过（作废行不在 listVoidableGatewayRefunds 里）。
   */
  | "refundNotVoidable"
  /**
   * 这条分录有退款差额记录（gateway_refund_shortfalls，封顶后的部分
   * 退款）：差额是终止状态，派发规则把有差额记录的分录当已处理，作废
   * 之后也不会重新派发（#2368 代理验收补充），只能按 runbook 人工处理。
   */
  | "hasShortfall"
  /** 这个退款号还没有任何网关退款事件（不知道它是否失败）。 */
  | "noRefundEvent"
  /** 最新事件不是 failed / canceled（succeeded、pending 等）。 */
  | "refundNotFailed"
  /** 距退款发出还不到 24 小时。 */
  | "tooEarly"
  /** 校验通过后存储层没找到未作废行（已被作废），两张表都没写。 */
  | "alreadyVoided";

export class GatewayRefundVoidError extends Error {
  readonly code: GatewayRefundVoidErrorCode;

  constructor(code: GatewayRefundVoidErrorCode, message: string) {
    super(`gateway refund void rejected (${code}): ${message}`);
    this.name = "GatewayRefundVoidError";
    this.code = code;
  }
}

/** instanceof 之外再认 name：路由层与 core 在测试里可能落在两个模块实例上（vi.resetModules）。 */
export function isGatewayRefundVoidError(
  error: unknown,
): error is GatewayRefundVoidError {
  if (error instanceof GatewayRefundVoidError) {
    return true;
  }
  return error instanceof Error && error.name === "GatewayRefundVoidError";
}

const VOID_WAIT_MS = 24 * 60 * 60 * 1000;

/** 最早可以作废的时刻：退款发出（createdAt）满 24 小时。页面子票复用。 */
export function voidableAt(createdAt: Date): Date {
  return new Date(createdAt.getTime() + VOID_WAIT_MS);
}

/** 作废命令的输入：Operator 提交的字段一律按不可信输入先校验再用。 */
export interface VoidGatewayRefundInput {
  jobId: unknown;
  ledgerEntryId: unknown;
  /** 要作废的退款号（该分录未作废行的 reference）。 */
  refundId: unknown;
  /** Operator 写明的原因（自由文本，不进日志、不回显）。 */
  reason: unknown;
  /** 调用方已确认的操作人（会话用户，非用户输入）。 */
  operatorId: string;
}

export interface RefundVoidCommands {
  /**
   * 作废一笔 failed / canceled 且已满 24 小时的网关退款。在
   * exclusive("advance") 锁内读 listVoidableGatewayRefunds 校验，通过才
   * 写作废标记与作废记录；任一条不满足抛 GatewayRefundVoidError，不写库。
   */
  voidGatewayRefund(input: VoidGatewayRefundInput): Promise<void>;
}

export function createRefundVoidCommands(
  ctx: MarketplaceContext,
): RefundVoidCommands {
  const { clock, repo } = ctx;

  return {
    async voidGatewayRefund(input) {
      if (input.operatorId === "") {
        throw new Error("operator id must not be empty");
      }
      const operatorId = input.operatorId;
      if (
        typeof input.jobId !== "string" ||
        typeof input.ledgerEntryId !== "string" ||
        typeof input.refundId !== "string"
      ) {
        throw new GatewayRefundVoidError(
          "invalidInput",
          "job id, ledger entry id and refund id must be strings",
        );
      }
      const jobId = input.jobId;
      const ledgerEntryId = input.ledgerEntryId;
      const refundId = input.refundId;
      if (typeof input.reason !== "string" || input.reason.trim() === "") {
        throw new GatewayRefundVoidError(
          "invalidReason",
          "reason must be a non-blank string",
        );
      }
      const reason = input.reason;

      // 校验与写库在同一把锁里：派发规则不会在校验之后、作废之前给这条
      // 分录写新行或改状态。
      await repo.exclusive("advance", async () => {
        // 退款号白名单：只认该 Job 该分录的未作废行，退款号本身不做格式
        // 校验（平台发出的退款号形状由网关决定）。
        const refund = (await repo.listVoidableGatewayRefunds(jobId)).find(
          (candidate) =>
            candidate.ledgerEntryId === ledgerEntryId &&
            candidate.refundId === refundId,
        );
        if (refund === undefined) {
          throw new GatewayRefundVoidError(
            "refundNotVoidable",
            "refund is not an active refund of this ledger entry",
          );
        }
        // 有差额记录的分录作废后不会重新派发（listPendingRefundEntries 排除
        // gateway_refund_shortfalls 里的分录），放行会让财务以为已经重新
        // 退款，实际钱一直没退回去：直接拒绝（#2368 代理验收补充）。
        const { shortfalls } = await repo.listGatewayRefundOutcomes([jobId]);
        if (
          shortfalls.some(
            (shortfall) => shortfall.ledgerEntryId === ledgerEntryId,
          )
        ) {
          throw new GatewayRefundVoidError(
            "hasShortfall",
            "ledger entry has a refund shortfall and will not be re-dispatched",
          );
        }
        if (refund.status === null) {
          throw new GatewayRefundVoidError(
            "noRefundEvent",
            "refund has no gateway event yet",
          );
        }
        if (refund.status !== "failed" && refund.status !== "canceled") {
          throw new GatewayRefundVoidError(
            "refundNotFailed",
            "refund is not failed or canceled",
          );
        }
        const now = clock.now();
        if (now.getTime() < voidableAt(refund.createdAt).getTime()) {
          throw new GatewayRefundVoidError(
            "tooEarly",
            "refund was issued less than 24 hours ago",
          );
        }
        const voided = await repo.voidGatewayRefund({
          ledgerEntryId,
          refundId,
          operatorId,
          reason,
          at: now,
        });
        if (!voided) {
          throw new GatewayRefundVoidError(
            "alreadyVoided",
            "refund has already been voided",
          );
        }
      });
    },
  };
}
