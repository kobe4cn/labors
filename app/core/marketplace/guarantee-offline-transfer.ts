// Guarantee 线下转账登记的 core 命令（#3194，#3056 拆 2/6）：Guarantee
// 赔付分录（GUARANTEE → REQUESTER:%）的原路退款失败（failed / canceled）
// 之后，财务 Operator 登记「已线下转账」的兜底通道——登记后该笔视为
// 已退，失败的退款记录保留作凭据（ADR 0004 边界 3 的补充）。放行条件
// 是该分录未作废的网关退款记录（含拆退分段）里至少一条最新状态为
// failed / canceled、且没有一条还没出结果（pending / 没有事件 /
// requires_action，#3056 决定 1）；登记金额 = failed / canceled 记录
// 金额合计（succeeded 的部分已经退到账，不重复登记），不由财务填写。
// 退款差额（shortfall）不另外判断（#3056 决定 2）。输入格式校验在锁外
// （parseGuaranteeOfflineTransferInput），放行判定与写库都在
// exclusive("advance") 锁里——与退款派发、作废同一把锁，派发规则不会
// 在校验之后、登记之前改这条分录的退款状态；PG 适配器的事务没有行锁，
// 登记与作废的互斥也靠这把锁。财务权限门禁在命令层之上（ADR 0006 /
// 0012，#3057 加），这里不判权限。登记成功后出锁给发单方一侧发
// jobRefundedOffline（#3195 文案与跳转、#3196 接上），失败只记日志。
// bankReference 与 note 不进日志。

import { localDayKey } from "../../i18n/datetime";
import {
  PayoutResultInputError,
  isPayoutResultInputError,
  parseBankReference,
} from "../payout-result";
import { isValidDayKey } from "../ports/messaging";
import { CONTROL_CHARS, parseStrictText } from "../text-fields";
import type { MarketplaceContext } from "./context";
import { paymentRecipientsFor } from "./shared";

export type GuaranteeOfflineTransferErrorCode =
  /** 字段不是字符串、格式非法、超长或缺填：错误带 field（字段名）。 */
  | "invalidInput"
  /** 分录不存在、不属于该 Job，或不是 Guarantee 赔付分录。 */
  | "notGuarantee"
  /** 没有失败记录：全部 succeeded、没有网关记录、已作废待重派。 */
  | "notFailed"
  /** 有退款记录还没出结果（pending、还没有事件或 requires_action）。 */
  | "pending"
  /** 该分录已经登记过线下转账。 */
  | "alreadyRecorded";

export class GuaranteeOfflineTransferError extends Error {
  readonly code: GuaranteeOfflineTransferErrorCode;
  /** invalidInput 时是出错的字段名；其余错误没有。 */
  readonly field?: string;

  constructor(
    code: GuaranteeOfflineTransferErrorCode,
    message: string,
    field?: string,
  ) {
    super(`guarantee offline transfer rejected (${code}): ${message}`);
    this.name = "GuaranteeOfflineTransferError";
    this.code = code;
    this.field = field;
  }
}

/** instanceof 之外再认 name：路由层与 core 在测试里可能落在两个模块实例上（vi.resetModules）。 */
export function isGuaranteeOfflineTransferError(
  error: unknown,
): error is GuaranteeOfflineTransferError {
  if (error instanceof GuaranteeOfflineTransferError) {
    return true;
  }
  return (
    error instanceof Error && error.name === "GuaranteeOfflineTransferError"
  );
}

/** note 的长度上限（UTF-16 码元数，去掉首尾空白后算）。 */
export const MAX_NOTE_LENGTH = 500;

/** 登记命令的输入：Operator 提交的字段一律按不可信输入先校验再用。 */
export interface RecordGuaranteeOfflineTransferInput {
  jobId: unknown;
  ledgerEntryId: unknown;
  /** 线下转账的银行日，YYYY-MM-DD（新西兰当地日），不晚于今天。 */
  transferDate: unknown;
  /** 银行流水号 / 转账凭据（必填，自由文本，不进日志）。 */
  bankReference: unknown;
  /** Operator 的备注（可空，自由文本，不进日志）。 */
  note: unknown;
  /** 调用方已确认的操作人（会话用户，非用户输入）。 */
  operatorId: string;
}

export interface ParsedGuaranteeOfflineTransferInput {
  jobId: string;
  ledgerEntryId: string;
  transferDate: string;
  bankReference: string;
  note: string;
  operatorId: string;
}

/**
 * 登记输入的格式校验（纯函数，锁外跑）：today 是调用时的 Auckland
 * 当地日（YYYY-MM-DD），由命令层按 ctx.clock 现算。字段名进错误的
 * field；多个字段都错时按固定顺序只报最先的那个（jobId →
 * ledgerEntryId → transferDate → bankReference → note）。
 */
export function parseGuaranteeOfflineTransferInput(
  raw: RecordGuaranteeOfflineTransferInput,
  today: string,
): ParsedGuaranteeOfflineTransferInput {
  if (typeof raw.jobId !== "string") {
    throw new GuaranteeOfflineTransferError(
      "invalidInput",
      "job id must be a string",
      "jobId",
    );
  }
  const jobId = raw.jobId;
  if (typeof raw.ledgerEntryId !== "string") {
    throw new GuaranteeOfflineTransferError(
      "invalidInput",
      "ledger entry id must be a string",
      "ledgerEntryId",
    );
  }
  const ledgerEntryId = raw.ledgerEntryId;
  // 只认存在的 YYYY-MM-DD（isValidDayKey 连 02-30、全角数字这类近形
  // 一起拒掉），且不晚于今天的 Auckland 当地日：同格式的日期串按字典
  // 序比较即可。
  if (
    typeof raw.transferDate !== "string" ||
    !isValidDayKey(raw.transferDate) ||
    raw.transferDate > today
  ) {
    throw new GuaranteeOfflineTransferError(
      "invalidInput",
      "transfer date must be an existing YYYY-MM-DD date not after today (Pacific/Auckland)",
      "transferDate",
    );
  }
  const transferDate = raw.transferDate;
  // 银行流水号与打款结果登记同一份判定（parseBankReference）：它把
  // trim 后为空当成没填，这里必填，返回 undefined 按缺字段拒绝；它抛
  // 的 PayoutResultInputError 同样转成 invalidInput。
  let bankReference: string | undefined;
  try {
    bankReference = parseBankReference(raw.bankReference);
  } catch (error) {
    if (isPayoutResultInputError(error)) {
      throw new GuaranteeOfflineTransferError(
        "invalidInput",
        "bank reference must be a non-blank string without control characters",
        "bankReference",
      );
    }
    throw error;
  }
  if (bankReference === undefined) {
    throw new GuaranteeOfflineTransferError(
      "invalidInput",
      "bank reference is required",
      "bankReference",
    );
  }
  if (typeof raw.note !== "string") {
    throw new GuaranteeOfflineTransferError(
      "invalidInput",
      "note must be a string",
      "note",
    );
  }
  // 备注可以为空，但控制字符（C0、DEL）在 trim 之前的原串上拒：
  // " \t " 是脏输入，不当成空备注——parseStrictText 的判空先剥不可见
  // 再 trim，纯控制空白到不了它的控制字符检查，所以先查这一步（同一
  // 份正则，text-fields）。其余判定复用 parseStrictText：判 required
  //（空串 / 只剩不可见字符）时按空备注放行，超长拒绝。
  if (CONTROL_CHARS.test(raw.note)) {
    throw new GuaranteeOfflineTransferError(
      "invalidInput",
      "note must not contain control characters",
      "note",
    );
  }
  const noteResult = parseStrictText(raw.note, MAX_NOTE_LENGTH);
  let note: string;
  if ("error" in noteResult) {
    if (noteResult.error === "required") {
      // 空串 / 只剩不可见字符：按空备注放行。
      note = "";
    } else {
      throw new GuaranteeOfflineTransferError(
        "invalidInput",
        `note must not exceed ${MAX_NOTE_LENGTH} characters`,
        "note",
      );
    }
  } else {
    note = noteResult.text;
  }
  return {
    jobId,
    ledgerEntryId,
    transferDate,
    bankReference,
    note,
    operatorId: raw.operatorId,
  };
}

export interface GuaranteeOfflineTransferCommands {
  /**
   * 登记一笔 Guarantee 线下转账。输入格式校验在锁外；放行判定与写库
   * 在 exclusive("advance") 锁内，任一条不满足抛
   * GuaranteeOfflineTransferError，不写库。
   */
  recordGuaranteeOfflineTransfer(
    input: RecordGuaranteeOfflineTransferInput,
  ): Promise<void>;
}

/**
 * 登记成功（出 exclusive 锁、写库已提交）后给发单方一侧发
 * jobRefundedOffline（#3196；#3429 起收件人由 paymentRecipientsFor 现查，
 * 企业单的 Org Admin 也收，不再与 publishAutoAcceptedToRequester 同
 * 口径）；getJob / paymentRecipientsFor 抛错只记一条日志
 * 后返回——登记已经落库，通知失败不回滚登记也不往外抛。每个收件人
 * 单独 try/catch（#536），一个失败不挡后面的收件人。日志只带 jobId 与
 * 错误名：金额、银行流水号、备注、userId 不进日志（#3194 红线）。
 */
async function publishRefundedOfflineToRequester(
  ctx: MarketplaceContext,
  jobId: string,
): Promise<void> {
  let recipients: ReadonlyArray<string>;
  try {
    const job = await ctx.repo.getJob(jobId);
    if (job === undefined) {
      console.error(`notification jobRefundedOffline ${jobId}: JobNotFound`);
      return;
    }
    recipients = await paymentRecipientsFor(ctx, job.requesterId, jobId);
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    console.error(`notification jobRefundedOffline ${jobId}: ${errorName}`);
    return;
  }
  for (const userId of recipients) {
    try {
      await ctx.notifier.publish(userId, { kind: "jobRefundedOffline", jobId });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      console.error(`notification jobRefundedOffline ${jobId}: ${errorName}`);
    }
  }
}

export function createGuaranteeOfflineTransferCommands(
  ctx: MarketplaceContext,
): GuaranteeOfflineTransferCommands {
  const { clock, repo } = ctx;

  return {
    async recordGuaranteeOfflineTransfer(input) {
      if (input.operatorId === "") {
        throw new Error("operator id must not be empty");
      }
      const operatorId = input.operatorId;
      const parsed = parseGuaranteeOfflineTransferInput(
        input,
        localDayKey(clock.now()),
      );

      // 判定与写库在同一把锁里：派发规则不会在校验之后、登记之前给
      // 这条分录写新行或改状态（与退款派发、作废同一把锁）。
      await repo.exclusive("advance", async () => {
        // ① 先查已登记：登记之后该分录的退款已不在
        // listVoidableGatewayRefunds 里，晚查会把重复登记误判成
        // notFailed，所以这一步必须最先。
        const recorded = (
          await repo.listGuaranteeOfflineTransfers([parsed.jobId])
        ).some((transfer) => transfer.ledgerEntryId === parsed.ledgerEntryId);
        if (recorded) {
          throw new GuaranteeOfflineTransferError(
            "alreadyRecorded",
            "ledger entry already has an offline transfer record",
          );
        }
        // ② 只认 Guarantee 赔付分录：存在、属于该 Job、GUARANTEE 出账
        // 给 REQUESTER。SECURED 退款、PAYABLE 打款等别的形状一律拒绝。
        const entry = (
          await repo.listLedgerEntriesForJob(parsed.jobId)
        ).find((candidate) => candidate.id === parsed.ledgerEntryId);
        if (
          entry === undefined ||
          entry.jobId !== parsed.jobId ||
          entry.from !== "GUARANTEE" ||
          !entry.to.startsWith("REQUESTER:")
        ) {
          throw new GuaranteeOfflineTransferError(
            "notGuarantee",
            "ledger entry is not a guarantee payout of this job",
          );
        }
        // ③ 该分录未作废的网关退款（含拆退分段）：一条都没有说明没有
        // 失败记录可兜底（全部已退、没发过退款、已作废待重派）。
        const refunds = (
          await repo.listVoidableGatewayRefunds(parsed.jobId)
        ).filter((refund) => refund.ledgerEntryId === parsed.ledgerEntryId);
        if (refunds.length === 0) {
          throw new GuaranteeOfflineTransferError(
            "notFailed",
            "ledger entry has no active gateway refund",
          );
        }
        // ④ 有退款还没出结果（pending、还没有事件、requires_action）：
        // 结果未定时不登记，避免退款到账后又线下转账一次（#3056 决定 1）。
        if (
          refunds.some(
            (refund) =>
              refund.status === null ||
              refund.status === "pending" ||
              refund.status === "requires_action",
          )
        ) {
          throw new GuaranteeOfflineTransferError(
            "pending",
            "a gateway refund of this ledger entry has not settled",
          );
        }
        // ⑤ 至少一条失败才放行；登记金额 = 失败记录金额合计，succeeded
        // 的部分已经退到账、不重复登记。
        const failed = refunds.filter(
          (refund) =>
            refund.status === "failed" || refund.status === "canceled",
        );
        if (failed.length === 0) {
          throw new GuaranteeOfflineTransferError(
            "notFailed",
            "every gateway refund of this ledger entry has succeeded",
          );
        }
        const amount = failed.reduce((sum, refund) => sum + refund.amount, 0);
        // ⑥ 存储层同一分录只收一笔：预查（①）之后、写库之前的并发登记
        // 在 UNIQUE 冲突上映射成 alreadyRecorded、不写第二行。
        const result = await repo.recordGuaranteeOfflineTransfer({
          ledgerEntryId: parsed.ledgerEntryId,
          jobId: parsed.jobId,
          amount,
          transferDate: parsed.transferDate,
          bankReference: parsed.bankReference,
          note: parsed.note,
          operatorId,
          at: clock.now(),
        });
        if (result === "alreadyRecorded") {
          throw new GuaranteeOfflineTransferError(
            "alreadyRecorded",
            "ledger entry already has an offline transfer record",
          );
        }
      });
      // 通知在锁（写库）之后发：锁内发会在登记回滚时留下幽灵通知；
      // 拒绝路径在锁内抛错，走不到这里。失败只记日志，不影响登记结果。
      await publishRefundedOfflineToRequester(ctx, parsed.jobId);
    },
  };
}
