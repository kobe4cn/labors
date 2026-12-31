// Recovery 处理命令（#1024，ADR 0012）：财务 Operator 按 Worker 的
// `RECOVERY:<workerId>` 欠款余额做核销（Write-off）/ 收回（Collection）/
// 催收中（Collecting）标记。余额判断在 Payout 同一把 exclusive("payout")
// 锁内按账户重读（#3560 拆 4，只读 RECOVERY:<workerId>）后进行——
// runPayout 的扣回也拿这把锁，处理与扣回并发时
// 两者之和不会超过欠款。财务权限门禁在命令层之上（ADR 0006，#1025）。

import { isPlausibleUserId } from "../ids";
import type { Cents } from "../money";
import { balances } from "../ledger";
import { outstandingRecovery } from "../recovery";
import {
  RecoveryActionError,
  parseRecoveryReason,
  recoveryActionLedgerEntry,
  type RecoveryAction,
  type RecoveryActionKind,
} from "../recovery-actions";
import { GuaranteeAmountError, parseGuaranteeAmount } from "../warranty-claim";
import type { MarketplaceContext } from "./context";

/** 处理命令的输入：Operator 填写的字段一律按不可信输入先校验再用。 */
export interface ProcessRecoveryInput {
  workerId: unknown;
  kind: unknown;
  /** 「元」十进制字符串（如 "120.50"，与 Guarantee 退款表单一致）。 */
  amount: unknown;
  reason: unknown;
  /** 调用方已确认的操作人（requireUser 得到，非用户输入）。 */
  operatorId: string;
}

/** Recovery 处理相关命令（#1025 挂到 createMarketplace）。 */
export interface RecoveryCommands {
  /**
   * 处理某 Worker 的 Recovery 欠款：核销记 `WRITEOFF → RECOVERY:<w>`、
   * 收回记 `EXTERNAL_RECEIPT → RECOVERY:<w>`（金额 = 处理金额），并与
   * 处理记录同一事务落库；催收中只写处理记录。余额为 0（含 workerId
   * 不存在）或金额超过锁内重读的余额时拒绝，不会造出新的
   * `RECOVERY:<任意值>` 账户。
   */
  processRecovery(input: ProcessRecoveryInput): Promise<RecoveryAction>;
  /** 欠款余额 > 0 的 Worker，带各自最新一条处理记录（给处理页用）。 */
  listRecoveries(): Promise<RecoverySummary[]>;
}

/** listRecoveries 的一行：某 Worker 的当前欠款与最近一次处理。 */
export interface RecoverySummary {
  workerId: string;
  outstanding: Cents;
  /** 从未处理过时没有这个键。 */
  latest?: RecoveryAction;
}

const RECOVERY_KINDS: readonly RecoveryActionKind[] = [
  "write_off",
  "collection",
  "collecting",
];

/** 白名单判断（类型谓词收窄，写法同 isRatingSide）。 */
function isRecoveryActionKind(input: string): input is RecoveryActionKind {
  return RECOVERY_KINDS.includes(input as RecoveryActionKind);
}

/**
 * 处理类型（外部输入）：typeof 关卡在前——数组的 includes 会把输入
 * String() 强转比对，Symbol 会直接抛 TypeError。
 */
function parseRecoveryKind(input: unknown): RecoveryActionKind {
  if (typeof input !== "string" || !isRecoveryActionKind(input)) {
    throw new RecoveryActionError(
      "invalid_kind",
      "kind must be one of write_off, collection, collecting",
    );
  }
  return input;
}

/**
 * 处理金额（外部输入）：parseGuaranteeAmount 只有一种错误类型，先按
 * 最大上限验「元」十进制格式（格式问题 → invalid_amount），再单独和
 * 锁内重读的余额比（超余额 → exceeds_outstanding），两种错误可区分。
 * 上限取 Number.MAX_SAFE_INTEGER：合法格式但超出安全整数的串也归入
 * invalid_amount（不是「超过这笔欠款」）。
 */
function parseRecoveryAmount(input: unknown): Cents {
  try {
    return parseGuaranteeAmount(input, Number.MAX_SAFE_INTEGER);
  } catch (error) {
    if (error instanceof GuaranteeAmountError) {
      throw new RecoveryActionError(
        "invalid_amount",
        "amount must be a positive decimal string in NZD within the outstanding balance",
      );
    }
    throw error;
  }
}

export function createRecoveryActionCommands(
  ctx: MarketplaceContext,
): RecoveryCommands {
  const { clock, repo } = ctx;

  return {
    async processRecovery(input) {
      // 进锁前把所有外部输入校验完：失败路径不进锁、不读账、不写库。
      const kind = parseRecoveryKind(input.kind);
      if (!isPlausibleUserId(input.workerId)) {
        throw new RecoveryActionError(
          "invalid_worker",
          "worker id is not a plausible user id",
        );
      }
      const workerId = input.workerId;
      const reason = parseRecoveryReason(input.reason);
      if (input.operatorId === "") {
        throw new Error("operator id must not be empty");
      }
      const operatorId = input.operatorId;

      // 与 runPayout 同一把锁：锁内重读余额再判断，扣回与处理并发时
      // 两者之和不超过欠款（锁内不要再嵌套调 exclusive）。
      return repo.exclusive("payout", async () => {
        // 锁内按账户重读（#3560 拆 4）：这里只算本人 RECOVERY 的欠款，
        // 不整表读。listRecoveries 仍整表读（要全平台欠款），见其注释。
        const outstanding = outstandingRecovery(
          await repo.listLedgerEntriesForAccounts([`RECOVERY:${workerId}`]),
          workerId,
        );
        if (outstanding <= 0) {
          // 余额为 0 时一律拒绝（含 workerId 不存在、随便编的）：
          // 这是防止造出假 RECOVERY:<任意值> 账户的唯一一道关
          // （账本列没有账户名白名单）。
          throw new RecoveryActionError(
            "no_outstanding",
            "worker has no outstanding recovery balance",
          );
        }
        const at = clock.now();
        if (kind === "collecting") {
          // 催收中只是标记：不记账（ADR 0012），金额为空。
          return repo.recordRecoveryAction({
            workerId,
            kind,
            amount: null,
            reason,
            operatorId,
            at,
          });
        }
        const amount = parseRecoveryAmount(input.amount);
        if (amount > outstanding) {
          throw new RecoveryActionError(
            "exceeds_outstanding",
            "amount must not exceed the outstanding recovery balance",
          );
        }
        const action = {
          workerId,
          kind,
          amount,
          reason,
          operatorId,
          at,
        };
        return repo.recordRecoveryAction(
          action,
          recoveryActionLedgerEntry(action),
        );
      });
    },

    async listRecoveries() {
      // 整表读账本：统计全平台 Recovery 余额（ADR 0012），按单读要遍历全平台的单。
      const [entries, actions] = await Promise.all([
        repo.listLedgerEntries(),
        repo.listRecoveryActions(),
      ]);
      // actions 按写入顺序返回，后面的覆盖前面的 → 每个 Worker 最新一条。
      const latestByWorker = new Map<string, RecoveryAction>();
      for (const action of actions) {
        latestByWorker.set(action.workerId, action);
      }
      // 欠款 > 0 的 Worker：RECOVERY:<workerId> 科目负余额即未结
      // （outstandingRecovery 同一口径），正余额（理论上不该出现）不算。
      const summaries: RecoverySummary[] = [];
      for (const [account, balance] of balances(entries)) {
        if (!account.startsWith("RECOVERY:")) {
          continue;
        }
        const outstanding = Math.max(0, -balance);
        if (outstanding <= 0) {
          continue;
        }
        const workerId = account.slice("RECOVERY:".length);
        const latest = latestByWorker.get(workerId);
        summaries.push(
          latest === undefined
            ? { workerId, outstanding }
            : { workerId, outstanding, latest },
        );
      }
      // 输出顺序不依赖账本里科目的首次出现顺序：按 workerId 排，稳定。
      summaries.sort((a, b) => (a.workerId < b.workerId ? -1 : 1));
      return summaries;
    },
  };
}
