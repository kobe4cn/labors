import type { NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";
import { workerPayableOnAcceptance } from "./payable";
import type { Assignment, Job } from "./ports";

/**
 * Dispute 裁决（#22，GLOSSARY「Dispute」）对账本影响的纯函数：
 * 只算要写的账本分录，不落库、不接命令；落库的票另开。
 *
 * 拆分基数 = workerPayableOnAcceptance(Job 价格 + 已批准 Variation)，
 * 不含 Service Fee。注意：已批准 Variation 目前还没有记入 SECURED 的
 * 路径（#18，见 payable.ts），有 Variation 时从这里转出的金额会超过
 * SECURED:<jobId> 的实际余额（透支），该缺口由 #18 补路径后消除。
 */

/** 四种裁决：全付 Worker / 全退 Requester / 按比例拆分 / 要求 Rework。 */
export type DisputeVerdictKind =
  | "payWorker"
  | "refundRequester"
  | "split"
  | "rework";

/** 会产生账本分录的前三种裁决（Rework 不动钱）。 */
export type MoneyVerdictKind =
  | "payWorker"
  | "refundRequester"
  | "split";

/** 裁决输入不合法：workerBps 缺失、非整数或不在 1–9999。 */
export class DisputeVerdictError extends Error {
  constructor(reason: string) {
    super(`invalid dispute verdict: ${reason}`);
    this.name = "DisputeVerdictError";
  }
}

/** workerBps 的合法区间（基点）：1–9999 的整数，含两端。 */
const MIN_WORKER_BPS = 1;
const MAX_WORKER_BPS = 9_999;

/**
 * 解析并校验拆分裁决的 Worker 份额（外部输入）：必须是 1–9999 的整数
 * （基点）。0 与 10000 不是拆分，要求改用全退 / 全付；小数、负数、
 * NaN、Infinity、超大数、字符串等其他类型一律抛 DisputeVerdictError。
 */
export function parseWorkerBps(input: unknown): number {
  if (typeof input !== "number" || !Number.isInteger(input)) {
    throw new DisputeVerdictError(
      "workerBps must be an integer between 1 and 9999",
    );
  }
  if (input < MIN_WORKER_BPS || input > MAX_WORKER_BPS) {
    throw new DisputeVerdictError(
      "workerBps must be an integer between 1 and 9999; use refundRequester for 0 or payWorker for 10000",
    );
  }
  return input;
}

/** disputeSettlementEntries 的输入。`at` 为分录时刻，由调用方（落库的命令）传入。 */
export interface DisputeSettlementInput {
  kind: DisputeVerdictKind;
  /** 拆分比例（基点）；只有 kind === "split" 时必需，其余裁决忽略。 */
  workerBps?: unknown;
  job: Job;
  assignment: Assignment;
  at: Date;
}

/**
 * 把四种裁决翻译成待写的账本分录（纯函数，不落库）：
 * - 全付 Worker：SECURED:<jobId> → PAYABLE:<workerId>，金额 = 基数；
 * - 全退 Requester：SECURED:<jobId> → REQUESTER:<requesterId>，金额 =
 *   基数。Service Fee 留在 FEE 不退、也不产生任何 FEE 分录（#22 人的
 *   决定 1A；ADR 0004 边界 1：Grab 之后 Service Fee 一律不退）；
 * - 拆分：Worker 份额 = floor(基数 × workerBps / 10000)，向下取整到分，
 *   余数归 Requester，两条合计等于基数；
 * - Rework：不动钱，返回空数组。
 *
 * 金额为 0 的分录不输出：基数很小、向下取整让 Worker 份额为 0 时，
 * 只输出给 Requester 的那一条。每条分录都带 jobId，memo 标明裁决类型。
 */
export function disputeSettlementEntries(
  input: DisputeSettlementInput,
): NewLedgerEntry[] {
  const { kind, job, assignment, at } = input;
  const base = workerPayableOnAcceptance(job.price, assignment.variations);
  const entries: NewLedgerEntry[] = [];
  const push = (to: string, amount: Cents, memo: string): void => {
    if (amount === 0) {
      return;
    }
    entries.push({ at, from: `SECURED:${job.id}`, to, amount, jobId: job.id, memo });
  };
  switch (kind) {
    case "payWorker":
      push(`PAYABLE:${assignment.workerId}`, base, "Dispute: Pay Worker");
      break;
    case "refundRequester":
      push(
        `REQUESTER:${assignment.requesterId}`,
        base,
        "Dispute: Refund Requester",
      );
      break;
    case "split": {
      const workerBps = parseWorkerBps(input.workerBps);
      const scaled = base * workerBps;
      if (!Number.isSafeInteger(scaled)) {
        throw new DisputeVerdictError(
          `base ${base} × workerBps ${workerBps} is not a safe integer; refusing to round an inexact split`,
        );
      }
      const workerShare = Math.floor(scaled / 10_000);
      push(
        `PAYABLE:${assignment.workerId}`,
        workerShare,
        "Dispute: Split Worker Share",
      );
      push(
        `REQUESTER:${assignment.requesterId}`,
        base - workerShare,
        "Dispute: Split Requester Share",
      );
      break;
    }
    case "rework":
      return [];
    default:
      throw new DisputeVerdictError(`unknown verdict kind: ${String(kind)}`);
  }
  return entries;
}
