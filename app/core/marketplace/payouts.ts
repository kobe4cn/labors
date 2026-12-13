// 账本查询与 Operator 触发的 Payout 命令（#466 从 marketplace.ts 拆出）。

import {
  AdditionalBonusWorkerNotFoundError,
  type AdditionalBonus,
  parseAdditionalBonusAmount,
  validateAdditionalBonusReason,
} from "../additional-bonus";
import { isPlausibleUserId } from "../ids";
import type { LedgerEntry } from "../ledger";
import { planPayout } from "../payout-summary";
import type { Payout, PayoutLine } from "../ports";
import type { MarketplaceContext } from "./context";

/**
 * runPayout 时没有任何应付（PAYABLE 正余额）：不写 Payout 批次、不记账、
 * 不调网关（#375）。判断在 exclusive("payout") 锁内，并发 / 重复提交的
 * 后到者拿到的就是它；调用方用 isNothingToPayError 判断（打款页映射成 409）。
 */
export class NothingToPayError extends Error {
  constructor() {
    super("nothing to pay out");
    this.name = "NothingToPayError";
  }
}

/**
 * 判断是否 NothingToPayError：优先 instanceof；路由测试的
 * vi.resetModules() 会让 mock 里的 marketplace 与路由模块各持一份
 * marketplace.ts 实例（class 不是同一个），instanceof 失效时按 name
 * 兜底（name 全仓唯一，写法同 isEvidenceRejectedError）。
 */
export function isNothingToPayError(
  error: unknown,
): error is NothingToPayError {
  if (error instanceof NothingToPayError) {
    return true;
  }
  return error instanceof Error && error.name === "NothingToPayError";
}

/** 账本与 Payout 相关命令（#466）。 */
export interface PayoutCommands {
  getLedger(): Promise<LedgerEntry[]>;
  /**
   * Operator 触发 Payout：触发时刻之前 Acceptance 的应付（PAYABLE 余额）
   * 按 Worker 汇总转出（扣除 Recovery），之后的计入下一次。没有应付时
   * 抛 NothingToPayError：不写批次、不记账、不调网关（#375）。
   */
  runPayout(operatorId: string): Promise<Payout>;
  /** 已发生的 Payout 记录（时间、Operator、每位 Worker 的金额）。 */
  listPayouts(): Promise<Payout[]>;
  /**
   * 发放 Additional Bonus（#161 / #1018）：平台自有资金（BONUS 账户）
   * 记一条 `BONUS → PAYABLE:<workerId>`（不带 jobId，ADR 0004 边界 2），
   * 现有 planPayout / executePayout 不改就会在下一次 Payout 一起打出，
   * 照现有规则被 Recovery 扣（#161 决定 3A）。目标必须是 Worker 账号
   *（否则 AdditionalBonusWorkerNotFoundError）；金额 0 < x ≤ 单笔上限、
   * 原因非空且不含控制字符（否则 AdditionalBonusInputError）；校验
   * 不过不写记录不记账。调用方是不是财务 Operator 由命令层把关
   *（ADR 0006），core 不重复判断角色。
   */
  grantAdditionalBonus(
    operatorId: string,
    workerId: unknown,
    amount: unknown,
    reason: unknown,
  ): Promise<AdditionalBonus>;
}

/**
 * 「之前 / 之后 Acceptance」以这次调用读到的余额快照为界，
 * 不比较账本条目的 at：时钟不动时 Acceptance 与 Payout 的时间戳相同。
 * 在 exclusive("payout") 锁里执行：读快照、判空、转账、记账、存批次
 * 是一整段，并发的下一次读到的已是这次记完账的余额。
 */
export async function executePayout(
  ctx: MarketplaceContext,
  operatorId: string,
): Promise<Payout> {
  const { clock, repo, payments } = ctx;
  const at = clock.now();
  // 每位 Worker 的应付、Recovery 扣回、实付都由 planPayout 算（与打款页
  // 确认弹窗同一个函数，#375）。Recovery 只在这里扣，不在 Guarantee /
  // Acceptance 时动 PAYABLE:（ADR 0004 边界 3），也不延后支付 Job 价格。
  const plan = planPayout(await repo.listLedgerEntries());
  if (plan.lines.length === 0) {
    // 没有应付不落批次、不记账、不调网关（#375）：判断在锁内，并发 /
    // 重复提交的后到者读到已清零的余额走这里。
    throw new NothingToPayError();
  }

  const lines: PayoutLine[] = [];
  for (const { workerId, recovered, amount } of plan.lines) {
    // 先转账后记账：网关中途失败时，已经付过的 Worker 必须已经记账
    const { reference } = await payments.payout(workerId, amount);
    if (recovered > 0) {
      await repo.appendLedgerEntry({
        at: clock.now(),
        from: `PAYABLE:${workerId}`,
        to: `RECOVERY:${workerId}`,
        amount: recovered,
        memo: "Recovery",
      });
    }
    await repo.appendLedgerEntry({
      at: clock.now(),
      from: `PAYABLE:${workerId}`,
      to: `PAIDOUT:${workerId}`,
      amount,
      memo: "Payout",
    });
    lines.push({ workerId, amount, reference, recovered });
  }
  return repo.savePayout({ at, operatorId, lines });
}

export function createPayoutCommands(ctx: MarketplaceContext): PayoutCommands {
  const { repo } = ctx;

  return {
    getLedger() {
      return repo.listLedgerEntries();
    },

    runPayout(operatorId) {
      if (operatorId === "") {
        return Promise.reject(new Error("operator id must not be empty"));
      }
      // 互斥由 Repository 的 exclusive 提供（fake 是进程内 promise 链，
      // PostgreSQL 是 advisory lock）：并发 / 跨进程的下一次等这一次
      // 记账完成后才读余额快照，读到 0 就抛 NothingToPayError、不落批次。
      return repo.exclusive("payout", () => executePayout(ctx, operatorId));
    },

    listPayouts() {
      return repo.listPayouts();
    },

    async grantAdditionalBonus(operatorId, workerId, amount, reason) {
      if (operatorId === "") {
        throw new Error("operator id must not be empty");
      }
      // 目标必须是 Worker 账号：形状先挡（isPlausibleUserId，含 NUL /
      // 斜杠 / 非 ASCII 近形 / 超长的串绝不能进仓库），再查库核对角色。
      // fake 的 recordAdditionalBonus 不查外键，PG 才会拒——core 先挡住，
      // 两个适配器只经这条校验过的路走，行为不再依赖各自的底层约束
      //（#1017 PR review 留下的事项）。先校验完全部输入再写库：任何
      // 一项不合格都不留部分副作用。
      if (!isPlausibleUserId(workerId)) {
        throw new AdditionalBonusWorkerNotFoundError(
          workerId,
          "invalid id shape",
        );
      }
      const target = await repo.getUser(workerId);
      if (target === undefined) {
        throw new AdditionalBonusWorkerNotFoundError(workerId, "not found");
      }
      if (target.role !== "worker") {
        throw new AdditionalBonusWorkerNotFoundError(
          workerId,
          `has role ${target.role}`,
        );
      }
      const cents = parseAdditionalBonusAmount(amount);
      const text = validateAdditionalBonusReason(reason);
      const { bonus } = await repo.recordAdditionalBonus({
        workerId,
        amount: cents,
        reason: text,
        operatorId,
        at: ctx.clock.now(),
      });
      return bonus;
    },
  };
}
