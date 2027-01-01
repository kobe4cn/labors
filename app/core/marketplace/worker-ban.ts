// Worker Ban 的命令层（#1938，GLOSSARY「Ban」）：下 Ban / 解除 / 列出
// Worker 及 Ban 状态 / 某个 Worker 的 Ban 历史。理由与到期时间在这里
// 校验，Repository（#1937）只负责写与查——它不查角色、不做业务校验，
// 目标必须是 Worker 账号的检查也在这层（否则能 Ban 掉 Operator /
// Requester）。权限门禁在其上的命令门面（ADR 0006：普通运营与财务
// 都能调）；#1504 的站内通知挂在下 Ban / 解除命令上，写入结果里带上
// workerId。#747 的「是否能 Grab」读的是同一个 Repository 判定。

import { MAX_REJECTION_REASON_LENGTH } from "../acceptance";
import { isPlausibleUserId } from "../ids";
import type { Repository } from "../ports";
import type { ActiveBan, WorkerBanAction, WorkerBanEvent } from "../worker-ban-state";
import type { MarketplaceContext } from "./context";

/** Ban 命令被拒的原因码：路由层按它映射可区分的 4xx，不落成未知 500。 */
export type WorkerBanErrorCode =
  | "invalid_reason"
  | "invalid_expires_at"
  | "invalid_worker"
  | "already_banned"
  | "not_banned";

export class WorkerBanError extends Error {
  readonly code: WorkerBanErrorCode;

  constructor(code: WorkerBanErrorCode, message: string) {
    super(`worker ban rejected (${code}): ${message}`);
    this.name = "WorkerBanError";
    this.code = code;
  }
}

/**
 * instanceof 之外再认 name：路由层与 core 在测试里可能落在两个模块
 * 实例上（vi.resetModules），跨实例 instanceof 会失败（isRecoveryActionError
 * 同款写法）。
 */
export function isWorkerBanError(
  error: unknown,
): error is WorkerBanError {
  if (error instanceof WorkerBanError) {
    return true;
  }
  return error instanceof Error && error.name === "WorkerBanError";
}

/** C0 控制字符（含 TAB、LF、CR、NUL）与 DEL。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * 校验 Ban 理由（外部输入）：非空、只有空白、超过
 * MAX_REJECTION_REASON_LENGTH（与验收打回理由共用同一常量）、含控制
 * 字符都拒绝。其余（斜杠、@、非 ASCII 近形字符等）是普通文本，原样
 * 保存——理由会展示给 Worker（#1504），不 trim、不改写。写法对齐
 * parseRecoveryReason（recovery-actions.ts）。
 */
export function parseBanReason(input: unknown): string {
  if (typeof input !== "string") {
    throw new WorkerBanError("invalid_reason", "reason must be a string");
  }
  // 非空白与控制字符两条检查都要有：emptyAndLong 的「只有空白」用例
  // 带 TAB，两条都会拦，但纯空格只有这条检查拦得住。
  if (input.length === 0 || input.trim().length === 0) {
    throw new WorkerBanError(
      "invalid_reason",
      "reason must not be empty or blank",
    );
  }
  if (input.length > MAX_REJECTION_REASON_LENGTH) {
    throw new WorkerBanError(
      "invalid_reason",
      `reason must not exceed ${MAX_REJECTION_REASON_LENGTH} characters`,
    );
  }
  if (CONTROL_CHARS.test(input)) {
    throw new WorkerBanError(
      "invalid_reason",
      "reason must not contain control characters",
    );
  }
  return input;
}

/**
 * 校验到期时间（外部输入）：null 放行（不设到期，持续到解除）；其余
 * 必须是 getTime() 不为 NaN 且晚于 now 的 Date（到期那一刻起不再拦，
 * 所以 ≤ now 的到期等于没下成 Ban，直接拒绝）。NaN 判断写法对齐
 * reviewWorkerCredential（credential.ts）。
 */
export function parseBanExpiresAt(input: unknown, now: Date): Date | null {
  if (input === null) {
    return null;
  }
  if (
    !(input instanceof Date) ||
    Number.isNaN(input.getTime())
  ) {
    throw new WorkerBanError(
      "invalid_expires_at",
      "expiresAt must be null or a valid Date after now",
    );
  }
  if (input.getTime() <= now.getTime()) {
    throw new WorkerBanError(
      "invalid_expires_at",
      "expiresAt must be after now",
    );
  }
  return input;
}

/**
 * Ban 命令的目标必须是 Worker 账号：形状先挡（isPlausibleUserId，含
 * NUL / 斜杠 / 非 ASCII 近形 / 超长的串绝不能进仓库），再查库核对
 * 角色（requireWorkerAccount 同款，错误换成 WorkerBanError 交给页面
 * 按 code 区分）。用户不存在与角色不符都是 invalid_worker。
 * #2820 的 reliabilityDetailFor（Worker 详情页的 Reliability 明细）
 * 同款复用：非法目标也是 invalid_worker，路由统一转 404。
 */
export async function requireBanTarget(
  repo: Repository,
  workerId: unknown,
): Promise<string> {
  if (!isPlausibleUserId(workerId)) {
    throw new WorkerBanError(
      "invalid_worker",
      "worker id is not a plausible user id",
    );
  }
  const target = await repo.getUser(workerId);
  if (target === undefined) {
    throw new WorkerBanError("invalid_worker", `worker ${workerId} not found`);
  }
  if (target.role !== "worker") {
    throw new WorkerBanError(
      "invalid_worker",
      `worker ${workerId} has role ${target.role}`,
    );
  }
  return workerId;
}

/** 下 Ban / 解除成功后的写入结果：给 #1504 的站内通知留 workerId。 */
export interface WorkerBanWriteResult {
  workerId: string;
  action: WorkerBanAction;
  /** 操作的 Operator（命令门面从会话用户取，不从输入读）。 */
  operatorId: string;
  reason: string;
  /** 到期时刻；不设到期为 null。只有 ban 有非 null 值。 */
  expiresAt: Date | null;
  /** 命令层的当前时刻（clock.now()，与到期校验同一值）。 */
  at: Date;
}

/** Worker Ban 相关命令（#1938 挂到 createMarketplace）。 */
export interface WorkerBanCommands {
  /**
   * 下 Ban：理由与到期时间校验通过、目标是 Worker 账号才写事件。
   * 已被 Ban（未到期）抛 already_banned；到期按命令层的当前时刻
   * （clock.now()）判断，与写入的 at 同一值。
   */
  banWorker(input: {
    workerId: unknown;
    /** 调用方已确认的操作人（requireUser 得到，非用户输入）。 */
    operatorId: string;
    reason: unknown;
    expiresAt: unknown;
  }): Promise<WorkerBanWriteResult>;
  /**
   * 解除 Ban：理由校验通过、目标是 Worker 账号且当前生效中的 Ban
   * 才写事件；没有 Ban（从未 Ban、已解除或已到期）抛 not_banned。
   */
  unbanWorker(input: {
    workerId: unknown;
    operatorId: string;
    reason: unknown;
  }): Promise<WorkerBanWriteResult>;
  /** 全部 Worker 及当前 Ban 状态（#1939 运营列表），按读取时刻判定。 */
  listWorkersWithBan(): Promise<
    Array<{ id: string; name: string | null; ban: ActiveBan | null }>
  >;
  /**
   * 运营列表里按搜索词筛出的 Worker 及当前 Ban 状态（#3805，#3736
   * 拆 2/3），按读取时刻判定。query 必须已经过路由侧的规范化
   * （app/operator/worker-search.ts 的 parseWorkerSearch）：这里不再
   * trim、不回落，不合法的搜索词由仓库抛 RangeError。要「不筛选」的
   * 调用方改用 listWorkersWithBan。
   */
  searchWorkersWithBan(query: string): Promise<
    Array<{ id: string; name: string | null; ban: ActiveBan | null }>
  >;
  /** 某 Worker 的 Ban 历史审计，按发生顺序（seq）升序。 */
  workerBanHistory(workerId: unknown): Promise<WorkerBanEvent[]>;
  /**
   * 某 Worker 当前生效的 Ban（#1504 Worker 侧提示），按读取时刻判定；
   * 没 Ban / 已解除 / 已到期返回 null。workerId 由门面取会话用户，
   * 不是用户输入，所以不走 requireBanTarget（省一次查用户）。
   */
  activeBanOf(workerId: string): Promise<ActiveBan | null>;
}

export function createWorkerBanCommands(ctx: MarketplaceContext): WorkerBanCommands {
  const { clock, repo, notifier } = ctx;

  return {
    async banWorker(input) {
      // 进仓库前把所有外部输入校验完：失败路径不查用户之外的数据、
      // 不写库。now 只取一次，既做到期校验，也作为 at 写入。
      const reason = parseBanReason(input.reason);
      const now = clock.now();
      const expiresAt = parseBanExpiresAt(input.expiresAt, now);
      const workerId = await requireBanTarget(repo, input.workerId);
      if (input.operatorId === "") {
        throw new Error("operator id must not be empty");
      }
      const written = await repo.banWorker({
        workerId,
        operatorId: input.operatorId,
        reason,
        expiresAt,
        at: now,
      });
      // 重复下 Ban：Repository 不写事件直接返回 false，转成可区分的
      // 错误交给页面显示。
      if (!written) {
        throw new WorkerBanError(
          "already_banned",
          `worker ${workerId} is already banned`,
        );
      }
      // 通知写入失败不影响 Ban 结果（#2012，与 #468 / #536 一致）：只记
      // 一条日志，不打理由、不打错误文本。事件不带业务数据（#27）。
      try {
        await notifier.publish(workerId, { kind: "workerBanned" });
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`notification workerBanned ${workerId}: ${errorName}`);
      }
      return { workerId, action: "ban", operatorId: input.operatorId, reason, expiresAt, at: now };
    },

    async unbanWorker(input) {
      const reason = parseBanReason(input.reason);
      const now = clock.now();
      const workerId = await requireBanTarget(repo, input.workerId);
      if (input.operatorId === "") {
        throw new Error("operator id must not be empty");
      }
      const written = await repo.unbanWorker({
        workerId,
        operatorId: input.operatorId,
        reason,
        at: now,
      });
      if (!written) {
        throw new WorkerBanError(
          "not_banned",
          `worker ${workerId} is not banned`,
        );
      }
      try {
        await notifier.publish(workerId, { kind: "workerUnbanned" });
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`notification workerUnbanned ${workerId}: ${errorName}`);
      }
      return { workerId, action: "unban", operatorId: input.operatorId, reason, expiresAt: null, at: now };
    },

    listWorkersWithBan() {
      // 读取时刻决定「生效中」：到期时间 ≤ 现在算未 Ban，不需要定时
      // 任务（worker-ban-state.ts 的判定口径）。
      return repo.listWorkersWithBan(clock.now());
    },

    searchWorkersWithBan(query) {
      // 同 listWorkersWithBan：读取时刻决定「生效中」；筛选规则在仓库
      // （显示名子串 / 手机号后缀），命令层只转交。
      return repo.searchWorkersWithBan(clock.now(), query);
    },

    activeBanOf(workerId) {
      return repo.activeBanFor(workerId, clock.now());
    },

    async workerBanHistory(workerId) {
      const id = await requireBanTarget(repo, workerId);
      return repo.listWorkerBanEvents(id);
    },
  };
}
