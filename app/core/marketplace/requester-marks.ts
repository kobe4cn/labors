// 个人 Requester 对 Worker 的 Favorite / Block 标记（#874，GLOSSARY
// 「Favorite」「Block」）。存储与端口在 #735（requester_worker_marks），
// 本模块是命令层：目标是 Worker 账号才写库，不满足不写（fake 的
// setRequesterMark 不查外键，PG 会报 23503，所以必须先 getUser）。

import { isPlausibleUserId } from "../ids";
import type { Repository } from "../ports";
import type { RequesterMark, RequesterMarkKind } from "../ports/open-phase";
import type { MarketplaceContext } from "./context";

/**
 * 标记的目标不是 Worker 账号（#874）：账号不存在（含形状不对的 id）或
 * 角色 Requester / Operator。三种情况同一个错误（写法同
 * WarrantyRepairWorkerError），命令层映射成 404，不写库。
 */
export class RequesterMarkWorkerNotFoundError extends Error {
  constructor(workerId: unknown, reason: string) {
    super(`cannot mark worker ${String(workerId)}: ${reason}`);
    this.name = "RequesterMarkWorkerNotFoundError";
  }
}

/**
 * 目标必须是 Worker 账号：形状先挡（isPlausibleUserId，含 NUL / 斜杠 /
 * 非 ASCII 近形 / 超长的串绝不能进仓库），再查库核对角色。查用户再核对
 * role 的先例见 warranty-claim 的返修被指派者（#458）。
 */
async function requireWorkerAccount(
  repo: Repository,
  workerId: string,
): Promise<void> {
  if (!isPlausibleUserId(workerId)) {
    throw new RequesterMarkWorkerNotFoundError(workerId, "invalid id shape");
  }
  const target = await repo.getUser(workerId);
  if (target === undefined) {
    throw new RequesterMarkWorkerNotFoundError(workerId, "not found");
  }
  if (target.role !== "worker") {
    throw new RequesterMarkWorkerNotFoundError(
      workerId,
      `has role ${target.role}`,
    );
  }
}

/** Requester 对 Worker 的标记命令（#874）。 */
export interface RequesterMarkCommands {
  /**
   * 把 Worker 标为 Favorite 或 Block：同一 (ownerId, workerId) 后写覆盖
   * （含 kind 改变）。目标不是 Worker 账号抛
   * RequesterMarkWorkerNotFoundError，不写库。ownerId 与 jobs.requesterId
   * 同口径（ADR 0007：userId 或 orgId，Organization 的标记谁能管理见
   * #740）。
   */
  markWorker(
    ownerId: string,
    workerId: string,
    kind: RequesterMarkKind,
  ): Promise<void>;
  /**
   * 取消标记（没有标记时是 no-op）。目标校验同 markWorker：不是
   * Worker 账号一样抛 RequesterMarkWorkerNotFoundError、不写库。
   */
  unmarkWorker(ownerId: string, workerId: string): Promise<void>;
  /** ownerId 名下的全部标记，按 workerId 升序（端口契约，#873），不再排序。 */
  listWorkerMarks(ownerId: string): Promise<RequesterMark[]>;
  /**
   * worker 是否被 ownerId 标了 Block（#874 的可见性过滤用）：
   * (ownerId, workerId) 精确匹配，favorite 与无标记都算未挡。
   */
  isBlockedBy(ownerId: string, workerId: string): Promise<boolean>;
}

export function createRequesterMarkCommands(
  ctx: MarketplaceContext,
): RequesterMarkCommands {
  const { repo } = ctx;

  return {
    async markWorker(ownerId, workerId, kind) {
      await requireWorkerAccount(repo, workerId);
      await repo.setRequesterMark(ownerId, workerId, kind);
    },
    async unmarkWorker(ownerId, workerId) {
      await requireWorkerAccount(repo, workerId);
      await repo.removeRequesterMark(ownerId, workerId);
    },
    listWorkerMarks(ownerId) {
      return repo.listRequesterMarks(ownerId);
    },
    async isBlockedBy(ownerId, workerId) {
      return (await repo.getRequesterMark(ownerId, workerId)) === "block";
    },
  };
}
