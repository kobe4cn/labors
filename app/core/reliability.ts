// Reliability 的核心计算（#630，GLOSSARY「Reliability」）：Worker 的履约
// 可靠度由 Abandonment 和 Dispute 败诉记录决定，过低时限制 Grab，与 Tier
// 相互独立。本模块只做默认配置（#19 决定评论第 2 条）与纯计算：不读
// 存储、不存状态、不起定时器（多实例约束），恢复（扣分过 90 天窗口、
// 暂停到期）都在读取时按传入的 now 重算。扣分是固定权重，不从 Job 价格
// 或任何金额推导（ADR 0004 的边界）。后续子票用 dispute.ts 的
// lossEventsForWorker 读出 Dispute 败诉事件后喂给 reliabilityFor。

/** Abandonment 按发生时间分三档：开工前 ≥24 小时、开工前 <24 小时、Time Window 开始后。 */
export type AbandonmentSeverity = "light" | "heavy" | "afterStart";

/** Reliability 计算的配置：默认值见 RELIABILITY_CONFIG，调用方可整体覆盖。 */
export interface ReliabilityConfig {
  readonly initialScore: number;
  readonly deductions: {
    readonly light: number;
    readonly heavy: number;
    readonly afterStart: number;
    readonly disputeLoss: number;
  };
  readonly lookbackDays: number;
  readonly minScoreToGrab: number;
  readonly suspension: {
    readonly count: number;
    readonly withinDays: number;
    readonly durationDays: number;
  };
}

/** 默认配置（#19 决定评论第 2 条）：本票只做命令层常量，后台配置页不在范围内。 */
export const RELIABILITY_CONFIG: ReliabilityConfig = {
  initialScore: 100,
  deductions: { light: 5, heavy: 15, afterStart: 30, disputeLoss: 20 },
  lookbackDays: 90,
  minScoreToGrab: 60,
  suspension: { count: 3, withinDays: 7, durationDays: 7 },
};

/** 计入 Reliability 的事件：Abandonment（带档位）或 Dispute 败诉。 */
export type ReliabilityEvent =
  | {
      kind: "abandonment";
      severity: AbandonmentSeverity;
      at: Date;
      assignmentId: string;
    }
  | { kind: "disputeLoss"; at: Date; assignmentId: string };

/** 一条扣分记录：哪个 Assignment 的什么事件、什么时候、扣了多少分。 */
export type ReliabilityFactor =
  | {
      kind: "abandonment";
      severity: AbandonmentSeverity;
      at: Date;
      deduction: number;
      assignmentId: string;
    }
  | { kind: "disputeLoss"; at: Date; deduction: number; assignmentId: string };

/** reliabilityFor 的结果：分数、逐条扣分记录、暂停到何时、Grab 受限原因。 */
export interface ReliabilityAssessment {
  readonly score: number;
  readonly factors: readonly ReliabilityFactor[];
  readonly suspendedUntil?: Date;
  readonly grabBlock?: "suspended" | "reliabilityLow";
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 按 Abandonment 发生时间（相对 Time Window 开始）分档：发生在 Time
 * Window 开始后（含恰好开始）是 afterStart；开工前距开始不足 24 小时是
 * heavy；正好 24 小时及以上是 light。
 */
export function abandonmentSeverity(
  abandonedAt: Date,
  timeWindowStart: Date,
): AbandonmentSeverity {
  if (abandonedAt.getTime() >= timeWindowStart.getTime()) {
    return "afterStart";
  }
  return timeWindowStart.getTime() - abandonedAt.getTime() >= DAY_MS
    ? "light"
    : "heavy";
}

/**
 * 按事件列表算 Worker 截止 now 的 Reliability：只统计 now 前
 * lookbackDays 天之内的事件（过期的扣分自动恢复），分数最低到 0；最近
 * suspension.withinDays 天内 Abandonment 达到 suspension.count 次就暂停
 * 到最近一次后满 suspension.durationDays 天（到期自动恢复，Dispute 败诉
 * 不计入暂停）；暂停期内的 grabBlock 是 "suspended"，优先于低分的
 * "reliabilityLow"（分数低于 minScoreToGrab）。
 */
export function reliabilityFor(
  events: readonly ReliabilityEvent[],
  now: Date,
  config: ReliabilityConfig = RELIABILITY_CONFIG,
): ReliabilityAssessment {
  const nowMs = now.getTime();
  const cutoff = nowMs - config.lookbackDays * DAY_MS;
  const recent = events.filter((event) => event.at.getTime() > cutoff);

  let score = config.initialScore;
  const factors: ReliabilityFactor[] = [];
  for (const event of recent) {
    const deduction =
      event.kind === "disputeLoss"
        ? config.deductions.disputeLoss
        : config.deductions[event.severity];
    score -= deduction;
    factors.push(
      event.kind === "abandonment"
        ? {
            kind: "abandonment",
            severity: event.severity,
            at: event.at,
            deduction,
            assignmentId: event.assignmentId,
          }
        : {
            kind: "disputeLoss",
            at: event.at,
            deduction,
            assignmentId: event.assignmentId,
          },
    );
  }
  score = Math.max(0, score);

  // 暂停只看 Abandonment 事件（Dispute 败诉不触发）。达标时最近一次
  // Abandonment 必然在窗口内，暂停到它之后满 durationDays 天。
  const suspensionCutoff = nowMs - config.suspension.withinDays * DAY_MS;
  const suspendableAt = recent
    .filter((event) => event.kind === "abandonment")
    .map((event) => event.at.getTime())
    .filter((at) => at >= suspensionCutoff);
  let suspendedUntil: Date | undefined;
  if (suspendableAt.length >= config.suspension.count) {
    suspendedUntil = new Date(
      Math.max(...suspendableAt) + config.suspension.durationDays * DAY_MS,
    );
  }

  let grabBlock: ReliabilityAssessment["grabBlock"];
  if (suspendedUntil !== undefined && suspendedUntil.getTime() > nowMs) {
    grabBlock = "suspended";
  } else if (score < config.minScoreToGrab) {
    grabBlock = "reliabilityLow";
  }

  return suspendedUntil === undefined
    ? { score, factors, grabBlock }
    : { score, factors, suspendedUntil, grabBlock };
}
