// Reliability 的核心计算（#630，GLOSSARY「Reliability」）：Worker 的履约
// 可靠度由 Abandonment、No-show（到点未 Check-in，#2548）、Dispute 败诉
// 和 Recovery（拒绝返修 / 返修超时，#1047）记录决定，过低时限制 Grab，
// 与 Tier 相互独立。本模块只做默认配置（#19 决定评论第 2 条）与纯计算：
// 不读存储、不存状态、不起定时器（多实例约束），恢复（扣分过 90 天
// 窗口、暂停到期）都在读取时按传入的 now 重算。扣分是固定权重，不从
// Job 价格或任何金额推导（ADR 0004 的边界：Recovery 扣分只按事件计数，
// 欠款金额不影响分数）。调用方用 dispute.ts 的 lossEventsForWorker（单人）
// 或 lossEventsForWorkers（批量，#3861）读出 Dispute 败诉事件、
// warranty-claim 的 recoveryEventsForWorker（单人）或
// recoveryEventsForWorkers（批量，#3862）读出 Recovery 事件后喂给
// reliabilityFor。

/** Abandonment 按发生时间分三档：开工前 ≥24 小时、开工前 <24 小时、Time Window 开始后。 */
export type AbandonmentSeverity = "light" | "heavy" | "afterStart";

/** Reliability 计算的配置：默认值见 RELIABILITY_CONFIG，调用方可整体覆盖。 */
export interface ReliabilityConfig {
  readonly initialScore: number;
  readonly deductions: {
    readonly light: number;
    readonly heavy: number;
    readonly afterStart: number;
    /** No-show（到点未 Check-in，#2548）：重于开始后 Abandonment。 */
    readonly noShow: number;
    readonly disputeLoss: number;
    /** 拒绝返修（Recovery）：重于返修超时（#1047）。 */
    readonly recoveryRefused: number;
    readonly recoveryTimedOut: number;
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
  deductions: {
    light: 5,
    heavy: 15,
    afterStart: 30,
    noShow: 40,
    disputeLoss: 20,
    recoveryRefused: 20,
    recoveryTimedOut: 10,
  },
  lookbackDays: 90,
  minScoreToGrab: 60,
  suspension: { count: 3, withinDays: 7, durationDays: 7 },
};

/** 计入 Reliability 的事件：Abandonment（带档位）、No-show（#2548）、Dispute 败诉或 Recovery（拒绝返修 / 返修超时，#1047）。 */
export type ReliabilityEvent =
  | {
      kind: "abandonment";
      severity: AbandonmentSeverity;
      at: Date;
      assignmentId: string;
    }
  | { kind: "noShow"; at: Date; assignmentId: string }
  | { kind: "disputeLoss"; at: Date; assignmentId: string }
  | {
      kind: "recovery";
      cause: "refused" | "timedOut";
      at: Date;
      claimId: string;
    };

/** 一条扣分记录：哪个 Assignment / Warranty Claim 的什么事件、什么时候、扣了多少分。 */
export type ReliabilityFactor =
  | {
      kind: "abandonment";
      severity: AbandonmentSeverity;
      at: Date;
      deduction: number;
      assignmentId: string;
    }
  | { kind: "noShow"; at: Date; deduction: number; assignmentId: string }
  | { kind: "disputeLoss"; at: Date; deduction: number; assignmentId: string }
  | {
      kind: "recovery";
      cause: "refused" | "timedOut";
      at: Date;
      deduction: number;
      claimId: string;
    };

/** reliabilityFor 的结果：分数、逐条扣分记录、暂停到何时、暂停原因、
 *  Grab 受限原因。 */
export interface ReliabilityAssessment {
  readonly score: number;
  readonly factors: readonly ReliabilityFactor[];
  readonly suspendedUntil?: Date;
  /** 暂停原因（#2815 X9）：窗口内计入的事件全是 Abandonment 是
   *  abandonment、全是 No-show 是 noShow、两种都有是 mixed；只在
   *  suspendedUntil 有值时返回。页面按它选拦截文案，调用方不要把
   *  分数、事件明细一起透出去。 */
  readonly suspensionCause?: "abandonment" | "noShow" | "mixed";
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

/** 按事件种类取扣分值：Recovery 拒绝返修重于返修超时（#1047）。 */
function deductionFor(
  event: ReliabilityEvent,
  config: ReliabilityConfig,
): number {
  switch (event.kind) {
    case "abandonment":
      return config.deductions[event.severity];
    case "noShow":
      return config.deductions.noShow;
    case "disputeLoss":
      return config.deductions.disputeLoss;
    case "recovery":
      return event.cause === "refused"
        ? config.deductions.recoveryRefused
        : config.deductions.recoveryTimedOut;
  }
}

/**
 * at 是否落在 Reliability 统计窗口内（now 往前 lookbackDays 天，不含
 * 边界那一刻）。reliabilityFor 筛事件与运营页筛已撤销 No-show（#2820）
 * 共用这一处，窗口口径只有一份。
 */
export function withinReliabilityLookback(
  at: Date,
  now: Date,
  config: ReliabilityConfig = RELIABILITY_CONFIG,
): boolean {
  const cutoff = now.getTime() - config.lookbackDays * DAY_MS;
  return at.getTime() > cutoff;
}

/**
 * 按事件列表算 Worker 截止 now 的 Reliability：只统计 now 前
 * lookbackDays 天之内的事件（过期的扣分自动恢复），分数最低到 0；最近
 * suspension.withinDays 天内 Abandonment 与 No-show 合计达到
 * suspension.count 次就暂停到最近一次后满 suspension.durationDays 天
 * （到期自动恢复，Dispute 败诉与 Recovery 都不计入暂停）；暂停期内的
 * grabBlock 是 "suspended"，优先于低分的 "reliabilityLow"（分数低于
 * minScoreToGrab）。
 */
export function reliabilityFor(
  events: readonly ReliabilityEvent[],
  now: Date,
  config: ReliabilityConfig = RELIABILITY_CONFIG,
): ReliabilityAssessment {
  const nowMs = now.getTime();
  const recent = events.filter((event) =>
    withinReliabilityLookback(event.at, now, config),
  );

  let score = config.initialScore;
  const factors: ReliabilityFactor[] = [];
  for (const event of recent) {
    // 按 kind 分派，不用「不是 X 就是 Y」的三元链：分支超过两类时三元
    // 链会把新 kind 悄悄落进错误的分支（且不报类型错误）。
    const deduction = deductionFor(event, config);
    score -= deduction;
    switch (event.kind) {
      case "abandonment":
        factors.push({
          kind: "abandonment",
          severity: event.severity,
          at: event.at,
          deduction,
          assignmentId: event.assignmentId,
        });
        break;
      case "noShow":
        factors.push({
          kind: "noShow",
          at: event.at,
          deduction,
          assignmentId: event.assignmentId,
        });
        break;
      case "disputeLoss":
        factors.push({
          kind: "disputeLoss",
          at: event.at,
          deduction,
          assignmentId: event.assignmentId,
        });
        break;
      case "recovery":
        factors.push({
          kind: "recovery",
          cause: event.cause,
          at: event.at,
          deduction,
          claimId: event.claimId,
        });
        break;
      default: {
        // 穷举检查：ReliabilityEvent 加了新 kind 而 switch 没跟上时，
        // 这里编译报错（写法同 worker.me.tsx 下发 factors 的 map）。
        const exhaustive: never = event;
        throw new Error(`unknown reliability event kind`);
      }
    }
  }
  score = Math.max(0, score);

  // 暂停只看 Abandonment 与 No-show 事件（#2548：No-show 同样计入；
  // Dispute 败诉、Recovery 都不触发）。达标时最近一次必然在窗口内，
  // 暂停到它之后满 durationDays 天。窗口内的事件连 kind 一起保留
  //（#2815 X9）：全是一种就按它当原因（abandonment / noShow），两种
  // 都有是 mixed。
  const suspensionCutoff = nowMs - config.suspension.withinDays * DAY_MS;
  const suspendable = recent
    .filter((event) => event.kind === "abandonment" || event.kind === "noShow")
    .filter((event) => event.at.getTime() >= suspensionCutoff);
  let suspendedUntil: Date | undefined;
  let suspensionCause: ReliabilityAssessment["suspensionCause"];
  if (suspendable.length >= config.suspension.count) {
    suspendedUntil = new Date(
      Math.max(...suspendable.map((event) => event.at.getTime())) +
        config.suspension.durationDays * DAY_MS,
    );
    const hasAbandonment = suspendable.some(
      (event) => event.kind === "abandonment",
    );
    const hasNoShow = suspendable.some((event) => event.kind === "noShow");
    if (hasAbandonment && hasNoShow) {
      suspensionCause = "mixed";
    } else if (hasNoShow) {
      suspensionCause = "noShow";
    } else {
      suspensionCause = "abandonment";
    }
  }

  let grabBlock: ReliabilityAssessment["grabBlock"];
  if (suspendedUntil !== undefined && suspendedUntil.getTime() > nowMs) {
    grabBlock = "suspended";
  } else if (score < config.minScoreToGrab) {
    grabBlock = "reliabilityLow";
  }

  return suspendedUntil === undefined
    ? { score, factors, grabBlock }
    : { score, factors, suspendedUntil, suspensionCause, grabBlock };
}
