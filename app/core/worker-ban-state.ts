// Worker Ban 的事件与「生效中」判定（#1937，GLOSSARY「Ban」）：每次下
// Ban / 解除各追加一条事件，不另存状态列；当前状态由最后一条事件推出，
// 到期按读取时传入的当前时间判断（不需要定时任务）。#747 的「是否能
// Grab」、#1938 的命令层和 #1939 的页面都用这里的判定。

/** Ban 事件的动作：下 Ban / 解除（撤不靠删或改旧事件，只追加）。 */
export type WorkerBanAction = "ban" | "unban";

/** 一次下 Ban / 解除的审计记录（只追加，不回改）。 */
export interface WorkerBanEvent {
  /** 全平台共用的单调序列（PG 是 bigserial，内存版对齐同一形状）。 */
  seq: number;
  workerId: string;
  action: WorkerBanAction;
  /** 操作的 Operator。 */
  operatorId: string;
  /** Operator 写明的理由（自由文本，Worker 可见，不进日志）。 */
  reason: string;
  /** 到期时刻；不设到期（持续到解除）为 null。只有 ban 有值。 */
  expiresAt: Date | null;
  /** 事件发生时刻。 */
  at: Date;
}

/** 当前生效中的 Ban：由最后一条 ban 事件推出。 */
export interface ActiveBan {
  reason: string;
  /** 到期时刻；不设到期（持续到解除）为 null。 */
  expiresAt: Date | null;
  /** 下 Ban 的时刻（事件发生时刻，不是读取时刻）。 */
  bannedAt: Date;
  operatorId: string;
}

/**
 * 从该 Worker 的 Ban 事件推出当前是否生效中的 Ban（#1937）：状态由
 * 最后一条事件决定——unban 或没有事件为未 Ban；ban 未到期（expiresAt
 * 为 null 或晚于 now）为生效中，到期时间 ≤ now 算已到期（边界按
 * 「到期那一刻起不再拦」）。events 必须按 seq 升序传入（读路径都按
 * seq 排序返回）；函数内再排一次，调用方传乱序也不会算错状态。
 * 返回新对象，不外借传入的 Date。
 */
export function activeBanFromEvents(
  events: readonly WorkerBanEvent[],
  now: Date,
): ActiveBan | null {
  if (events.length === 0) return null;
  const last = [...events].sort((a, b) => a.seq - b.seq).at(-1)!;
  if (last.action !== "ban") return null;
  if (last.expiresAt !== null && last.expiresAt.getTime() <= now.getTime()) {
    return null;
  }
  return {
    reason: last.reason,
    expiresAt: last.expiresAt === null ? null : new Date(last.expiresAt),
    bannedAt: new Date(last.at),
    operatorId: last.operatorId,
  };
}

/** 一条 Ban 通知对应的那次 Ban（#3396）：只带文案要用的两个字段。 */
export interface NotificationBan {
  /** Operator 写明的理由（自由文本，Worker 可见，不进日志）。 */
  reason: string;
  /** 到期时刻；不设到期（持续到解除）为 null。 */
  expiresAt: Date | null;
}

/**
 * 一条 Ban 通知对应的那次 Ban（#3396）：按 seq 排序后取 at <= createdAt
 * 的最后一条事件——banWorker 先写事件（at 取当时墙钟）再发通知，通知
 * 的 createdAt 总不早于触发它的那次 Ban 的 at，所以这条规则对出来的就
 * 是当次 Ban。是 ban 就返回它的 reason 与 expiresAt；是 unban 或一条
 * 都没命中（createdAt 早于所有事件）返回 null，调用方回落原文案。
 * 不做「是否生效中」判断（与 activeBanFromEvents 的差别）：已解除、
 * 已到期那一次的通知也要照样显示当时的到期日，不回落。
 * 返回新对象，不外借传入的 Date。
 */
export function banForNotification(
  events: readonly WorkerBanEvent[],
  createdAt: Date,
): NotificationBan | null {
  const last = [...events]
    .sort((a, b) => a.seq - b.seq)
    .filter((e) => e.at.getTime() <= createdAt.getTime())
    .at(-1);
  if (last === undefined || last.action !== "ban") return null;
  return {
    reason: last.reason,
    expiresAt: last.expiresAt === null ? null : new Date(last.expiresAt),
  };
}
