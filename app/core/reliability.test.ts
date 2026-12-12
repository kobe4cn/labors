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

function disputeLoss(at: Date, assignmentId = "d1"): ReliabilityEvent {
  return { kind: "disputeLoss", at, assignmentId };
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

  it("Dispute 败诉每次扣 20 分", () => {
    expect(reliabilityFor([disputeLoss(ago(48))], NOW).score).toBe(80);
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
});

describe("影响因素逐条列出每个事件", () => {
  it("factors 按事件列出种类、档位、时间、扣分、assignmentId", () => {
    const lightAt = ago(24 * 30);
    const lossAt = ago(24 * 10);
    const events = [
      abandonment("light", lightAt, "a1"),
      disputeLoss(lossAt, "d1"),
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
    ]);
  });

  it("窗口外的事件不进 factors", () => {
    const result = reliabilityFor(
      [abandonment("heavy", ago(24 * 91), "a1"), abandonment("heavy", ago(24 * 5), "a2")],
      NOW,
    );
    expect(result.factors).toHaveLength(1);
    expect(result.factors[0]?.assignmentId).toBe("a2");
  });
});
