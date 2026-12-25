// Reliability 计算的单元测试（#630，#19 决定评论第 2 条）：只测纯函数，
// 时间全部用固定的 Date；扣减分档、90 天窗口、暂停与恢复、低分限制、
// 配置覆盖逐条对应验收标准。

import { describe, expect, it } from "vitest";

import {
  RELIABILITY_CONFIG,
  abandonmentSeverity,
  reliabilityFor,
  type ReliabilityConfig,
  type ReliabilityEvent,
} from "./reliability";

const NOW = new Date("2026-12-12T12:00:00.000Z");
const HOUR = 3_600_000;

function ago(hours: number): Date {
  return new Date(NOW.getTime() - hours * HOUR);
}

function abandonment(
  severity: "light" | "heavy" | "afterStart",
  at: Date,
  assignmentId = "a1",
): ReliabilityEvent {
  return { kind: "abandonment", severity, at, assignmentId };
}

function noShow(at: Date, assignmentId = "a1"): ReliabilityEvent {
  return { kind: "noShow", at, assignmentId };
}

function disputeLoss(at: Date, assignmentId = "d1"): ReliabilityEvent {
  return { kind: "disputeLoss", at, assignmentId };
}

function recovery(
  cause: "refused" | "timedOut",
  at: Date,
  claimId = "wc1",
): ReliabilityEvent {
  return { kind: "recovery", cause, at, claimId };
}

describe("abandonmentSeverity（按发生时间分档）", () => {
  const start = new Date("2026-12-15T08:00:00.000Z");

  it("开工前正好 24 小时是 light", () => {
    expect(
      abandonmentSeverity(new Date(start.getTime() - 24 * HOUR), start),
    ).toBe("light");
  });

  it("开工前超过 24 小时是 light", () => {
    expect(
      abandonmentSeverity(new Date(start.getTime() - 25 * HOUR), start),
    ).toBe("light");
  });

  it("开工前不足 24 小时（23 小时 59 分）是 heavy", () => {
    expect(
      abandonmentSeverity(new Date(start.getTime() - (24 * HOUR - 60_000)), start),
    ).toBe("heavy");
  });

  it("恰好 Time Window 开始时是 afterStart", () => {
    expect(abandonmentSeverity(start, start)).toBe("afterStart");
  });

  it("Time Window 开始后是 afterStart", () => {
    expect(
      abandonmentSeverity(new Date(start.getTime() + HOUR), start),
    ).toBe("afterStart");
  });
});

describe("扣减", () => {
  it("无事件时 100 分：没有影响因素、不暂停、不限制 Grab", () => {
    expect(reliabilityFor([], NOW)).toEqual({ score: 100, factors: [] });
  });

  it("开工前 ≥24 小时（light）扣 5 分", () => {
    expect(reliabilityFor([abandonment("light", ago(48))], NOW).score).toBe(95);
  });

  it("开工前 <24 小时（heavy）扣 15 分", () => {
    expect(reliabilityFor([abandonment("heavy", ago(10))], NOW).score).toBe(85);
  });

  it("Time Window 开始后（afterStart）扣 30 分，三档里最重", () => {
    const result = reliabilityFor([abandonment("afterStart", ago(10))], NOW);
    expect(result.score).toBe(70);
  });

  it("No-show 扣分取自 RELIABILITY_CONFIG.deductions.noShow，且重于开始后 Abandonment 的 30（#2548）", () => {
    const result = reliabilityFor([noShow(ago(10))], NOW);
    expect(result.score).toBe(100 - RELIABILITY_CONFIG.deductions.noShow);
    expect(RELIABILITY_CONFIG.deductions.noShow).toBeGreaterThan(
      RELIABILITY_CONFIG.deductions.afterStart,
    );
    // factors 同形：kind、时间、扣分与 assignmentId 逐项可查。
    expect(result.factors).toEqual([
      {
        kind: "noShow",
        at: ago(10),
        deduction: RELIABILITY_CONFIG.deductions.noShow,
        assignmentId: "a1",
      },
    ]);
  });

  it("Dispute 败诉每次扣 20 分", () => {
    expect(reliabilityFor([disputeLoss(ago(48))], NOW).score).toBe(80);
  });

  it("Recovery 拒绝返修（refused）每次扣 20 分", () => {
    expect(reliabilityFor([recovery("refused", ago(48))], NOW).score).toBe(80);
  });

  it("Recovery 返修超时（timedOut）每次扣 10 分", () => {
    expect(reliabilityFor([recovery("timedOut", ago(48))], NOW).score).toBe(90);
  });

  it("拒绝返修扣得比返修超时重：同为 2 次时 refused 比 timedOut 多扣 20", () => {
    const refused = reliabilityFor(
      [recovery("refused", ago(48)), recovery("refused", ago(24))],
      NOW,
    );
    const timedOut = reliabilityFor(
      [recovery("timedOut", ago(48)), recovery("timedOut", ago(24))],
      NOW,
    );
    expect(refused.score).toBe(60);
    expect(timedOut.score).toBe(80);
    expect(refused.score).toBeLessThan(timedOut.score);
  });

  it("多种事件累计扣分", () => {
    const events = [
      abandonment("light", ago(24 * 30)),
      abandonment("heavy", ago(10)),
      abandonment("afterStart", ago(5)),
      disputeLoss(ago(24 * 3)),
    ];
    expect(reliabilityFor(events, NOW).score).toBe(100 - 5 - 15 - 30 - 20);
  });

  it("扣完最低到 0 分，不出现负数", () => {
    const events = [
      abandonment("afterStart", ago(24 * 20)),
      abandonment("afterStart", ago(24 * 15)),
      abandonment("afterStart", ago(24 * 10)),
      abandonment("afterStart", ago(24 * 5)),
    ];
    expect(reliabilityFor(events, NOW).score).toBe(0);
  });
});

describe("90 天窗口", () => {
  it("89 天前的事件仍在窗口内、照常扣分", () => {
    const result = reliabilityFor([abandonment("light", ago(24 * 89))], NOW);
    expect(result.score).toBe(95);
    expect(result.factors).toHaveLength(1);
  });

  it("91 天前的事件不再扣分：回到 100 分、影响因素为空", () => {
    const result = reliabilityFor([abandonment("afterStart", ago(24 * 91))], NOW);
    expect(result).toEqual({ score: 100, factors: [] });
  });

  it("89 天前的 Recovery 事件仍在窗口内、照常扣分；91 天前的不扣", () => {
    expect(reliabilityFor([recovery("refused", ago(24 * 89))], NOW).score).toBe(80);
    const expired = reliabilityFor([recovery("refused", ago(24 * 91))], NOW);
    expect(expired).toEqual({ score: 100, factors: [] });
  });

  it("正好 90 天前的事件已出窗口（窗口不含左端点）：不扣分", () => {
    const result = reliabilityFor(
      [abandonment("light", ago(24 * 90)), recovery("refused", ago(24 * 90))],
      NOW,
    );
    expect(result).toEqual({ score: 100, factors: [] });
  });
});

describe("暂停与到期恢复", () => {
  it("7 天内 3 次 Abandonment 暂停 Grab：grabBlock 是 suspended，suspendedUntil 是最近一次后 7 天", () => {
    const events = [
      abandonment("light", ago(24 * 6), "a1"),
      abandonment("light", ago(24 * 5), "a2"),
      abandonment("light", ago(24 * 4), "a3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.grabBlock).toBe("suspended");
    expect(result.suspendedUntil).toEqual(new Date(ago(24 * 4).getTime() + 7 * 24 * HOUR));
  });

  it("正好 7 天前的那次仍算在暂停窗口内（含左端点）：3 次即暂停", () => {
    const events = [
      abandonment("light", ago(24 * 7), "a1"),
      abandonment("light", ago(24 * 5), "a2"),
      abandonment("light", ago(24 * 4), "a3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.grabBlock).toBe("suspended");
  });

  it("3 次里有一次在 7 天窗口外则不暂停", () => {
    const events = [
      abandonment("light", ago(24 * 8), "a1"),
      abandonment("light", ago(24 * 5), "a2"),
      abandonment("light", ago(24 * 4), "a3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.grabBlock).toBeUndefined();
    expect(result.suspendedUntil).toBeUndefined();
  });

  it("7 天内 No-show 与 Abandonment 混合 3 次同样触发暂停 7 天（#2548）", () => {
    const events = [
      noShow(ago(24 * 6), "a1"),
      abandonment("light", ago(24 * 5), "a2"),
      noShow(ago(24 * 4), "a3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.grabBlock).toBe("suspended");
    expect(result.suspendedUntil).toEqual(
      new Date(ago(24 * 4).getTime() + 7 * 24 * HOUR),
    );
  });

  it("No-show 3 次里有一次在 7 天窗口外则不暂停（第 3 次在窗口外不计数）：不触发暂停，只按低分拦（#2548）", () => {
    const events = [
      noShow(ago(24 * 8), "a1"),
      noShow(ago(24 * 5), "a2"),
      noShow(ago(24 * 4), "a3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.grabBlock).toBe("reliabilityLow");
    expect(result.suspendedUntil).toBeUndefined();
  });

  it("暂停到期后自动恢复：grabBlock 不再是 suspended", () => {
    // 三次 Abandonment 集中在 T0 前后一小时里；暂停到最近一次后满 7 天。
    const t0 = NOW.getTime() - 24 * 8 * HOUR;
    const events = [
      abandonment("light", new Date(t0 - 3 * HOUR), "a1"),
      abandonment("light", new Date(t0 - 2 * HOUR), "a2"),
      abandonment("light", new Date(t0 - 1 * HOUR), "a3"),
    ];
    const suspended = reliabilityFor(events, new Date(t0 + HOUR));
    expect(suspended.grabBlock).toBe("suspended");
    // 最近一次 Abandonment 后满 7 天（再过 1 小时），暂停解除、扣分仍在。
    const recovered = reliabilityFor(events, new Date(t0 + 7 * 24 * HOUR + HOUR));
    expect(recovered.grabBlock).toBeUndefined();
    expect(recovered.suspendedUntil).toBeUndefined();
    expect(recovered.score).toBe(100 - 3 * 5);
  });

  // #2815 X9：暂停原因按窗口内计入的事件推——全是 Abandonment 是
  // abandonment，全是 No-show 是 noShow，两种都有是 mixed；只在暂停时
  // 带这个字段（页面按它选拦截文案并写明恢复时刻）。
  it("3 次 Abandonment 暂停：suspensionCause 是 abandonment", () => {
    const events = [
      abandonment("light", ago(24 * 6), "a1"),
      abandonment("light", ago(24 * 5), "a2"),
      abandonment("light", ago(24 * 4), "a3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.grabBlock).toBe("suspended");
    expect(result.suspensionCause).toBe("abandonment");
  });

  it("3 次 No-show 暂停：suspensionCause 是 noShow", () => {
    const events = [
      noShow(ago(24 * 6), "a1"),
      noShow(ago(24 * 5), "a2"),
      noShow(ago(24 * 4), "a3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.grabBlock).toBe("suspended");
    expect(result.suspensionCause).toBe("noShow");
  });

  it("No-show 与 Abandonment 混合 3 次暂停：suspensionCause 是 mixed", () => {
    const events = [
      noShow(ago(24 * 6), "a1"),
      abandonment("light", ago(24 * 5), "a2"),
      noShow(ago(24 * 4), "a3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.grabBlock).toBe("suspended");
    expect(result.suspensionCause).toBe("mixed");
  });

  it("没有暂停时结果里没有 suspensionCause 字段（分数只扣 5 分也不拦）", () => {
    const result = reliabilityFor([abandonment("light", ago(24 * 4))], NOW);
    expect(result.grabBlock).toBeUndefined();
    expect(result.suspendedUntil).toBeUndefined();
    expect("suspensionCause" in result).toBe(false);
  });

  it("Dispute 败诉不计入暂停：3 次败诉不暂停", () => {
    const events = [
      disputeLoss(ago(24 * 2), "d1"),
      disputeLoss(ago(24 * 2), "d2"),
      disputeLoss(ago(24 * 2), "d3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.grabBlock).toBe("reliabilityLow");
    expect(result.suspendedUntil).toBeUndefined();
  });

  it("Recovery 不计入暂停：7 天内 3 次拒绝返修只按低分拦（reliabilityLow），不暂停", () => {
    const events = [
      recovery("refused", ago(24 * 2), "wc1"),
      recovery("refused", ago(24 * 2), "wc2"),
      recovery("refused", ago(24 * 2), "wc3"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.score).toBe(40);
    expect(result.grabBlock).toBe("reliabilityLow");
    expect(result.suspendedUntil).toBeUndefined();
  });

  it("暂停期内 suspended 优先于低分", () => {
    const events = [
      abandonment("afterStart", ago(24 * 6), "a1"),
      abandonment("afterStart", ago(24 * 5), "a2"),
      abandonment("afterStart", ago(24 * 4), "a3"),
    ];
    // 三次 afterStart 扣 90 分，只剩 10 分，同时在暂停期内。
    const result = reliabilityFor(events, NOW);
    expect(result.score).toBe(10);
    expect(result.grabBlock).toBe("suspended");
  });
});

describe("低分限制 Grab", () => {
  it("低于 60 分时 grabBlock 是 reliabilityLow", () => {
    const events = [
      abandonment("afterStart", ago(24 * 10), "a1"),
      abandonment("afterStart", ago(24 * 8), "a2"),
    ];
    const result = reliabilityFor(events, NOW);
    expect(result.score).toBe(40);
    expect(result.grabBlock).toBe("reliabilityLow");
  });

  it("正好 60 分不限制 Grab", () => {
    const events = [disputeLoss(ago(24 * 10), "d1"), disputeLoss(ago(24 * 8), "d2")];
    const result = reliabilityFor(events, NOW);
    expect(result.score).toBe(60);
    expect(result.grabBlock).toBeUndefined();
  });
});

describe("配置覆盖默认值", () => {
  const config: ReliabilityConfig = {
    initialScore: RELIABILITY_CONFIG.initialScore,
    deductions: { ...RELIABILITY_CONFIG.deductions, heavy: 50 },
    lookbackDays: RELIABILITY_CONFIG.lookbackDays,
    minScoreToGrab: RELIABILITY_CONFIG.minScoreToGrab,
    suspension: { count: 2, withinDays: 7, durationDays: 3 },
  };

  it("扣分按传入的 config 计算：heavy 扣 50 分并因此低于门槛", () => {
    const result = reliabilityFor([abandonment("heavy", ago(10))], NOW, config);
    expect(result.score).toBe(50);
    expect(result.grabBlock).toBe("reliabilityLow");
  });

  it("暂停阈值按传入的 config 计算：2 次就暂停、暂停 3 天", () => {
    const events = [abandonment("light", ago(24 * 3), "a1"), abandonment("light", ago(24 * 2), "a2")];
    const result = reliabilityFor(events, NOW, config);
    expect(result.grabBlock).toBe("suspended");
    expect(result.suspendedUntil).toEqual(new Date(ago(24 * 2).getTime() + 3 * 24 * HOUR));
  });

  it("Recovery 扣分按传入的 config 计算：refused 扣 30、timedOut 扣 5", () => {
    const recoveryConfig: ReliabilityConfig = {
      ...config,
      deductions: { ...RELIABILITY_CONFIG.deductions, recoveryRefused: 30, recoveryTimedOut: 5 },
    };
    expect(reliabilityFor([recovery("refused", ago(10))], NOW, recoveryConfig).score).toBe(70);
    expect(reliabilityFor([recovery("timedOut", ago(10))], NOW, recoveryConfig).score).toBe(95);
  });
});

describe("影响因素逐条列出每个事件", () => {
  it("factors 按事件列出种类、档位、时间、扣分、assignmentId / claimId", () => {
    const lightAt = ago(24 * 30);
    const lossAt = ago(24 * 10);
    const refusedAt = ago(24 * 8);
    const timedOutAt = ago(24 * 6);
    const events = [
      abandonment("light", lightAt, "a1"),
      disputeLoss(lossAt, "d1"),
      recovery("refused", refusedAt, "wc1"),
      recovery("timedOut", timedOutAt, "wc2"),
    ];
    expect(reliabilityFor(events, NOW).factors).toEqual([
      {
        kind: "abandonment",
        severity: "light",
        at: lightAt,
        deduction: 5,
        assignmentId: "a1",
      },
      { kind: "disputeLoss", at: lossAt, deduction: 20, assignmentId: "d1" },
      {
        kind: "recovery",
        cause: "refused",
        at: refusedAt,
        deduction: 20,
        claimId: "wc1",
      },
      {
        kind: "recovery",
        cause: "timedOut",
        at: timedOutAt,
        deduction: 10,
        claimId: "wc2",
      },
    ]);
  });

  it("窗口外的事件不进 factors", () => {
    const result = reliabilityFor(
      [abandonment("heavy", ago(24 * 91), "a1"), abandonment("heavy", ago(24 * 5), "a2")],
      NOW,
    );
    expect(result.factors).toHaveLength(1);
    expect(result.factors[0]).toMatchObject({
      kind: "abandonment",
      assignmentId: "a2",
    });
  });
});
