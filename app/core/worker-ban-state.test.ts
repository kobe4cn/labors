import { describe, expect, it } from "vitest";

import {
  activeBanFromEvents,
  type WorkerBanEvent,
} from "./worker-ban-state";

/** 按给定 seq 造一条事件（其余字段给示例值，用例里按需覆盖）。 */
function event(
  seq: number,
  overrides: Partial<WorkerBanEvent> = {},
): WorkerBanEvent {
  return {
    seq,
    workerId: "worker-1",
    action: "ban",
    operatorId: "operator-1",
    reason: "Repeated no-shows",
    expiresAt: null,
    at: new Date("2026-12-01T08:00:00.000Z"),
    ...overrides,
  };
}

const T0 = new Date("2026-12-10T00:00:00.000Z");

describe("activeBanFromEvents", () => {
  it("没有事件：未 Ban", () => {
    expect(activeBanFromEvents([], T0)).toBeNull();
  });

  it("最后一条是 ban 且无到期：生效中，带理由、操作人与下 Ban 时刻", () => {
    expect(
      activeBanFromEvents(
        [event(1, { reason: "Repeated no-shows", at: new Date("2026-12-01T08:00:00.000Z") })],
        T0,
      ),
    ).toEqual({
      reason: "Repeated no-shows",
      expiresAt: null,
      bannedAt: new Date("2026-12-01T08:00:00.000Z"),
      operatorId: "operator-1",
    });
  });

  it("最后一条是 ban 且到期时间晚于 now：生效中，到期日原样返回", () => {
    const expiresAt = new Date("2026-12-20T00:00:00.000Z");
    expect(
      activeBanFromEvents([event(1, { expiresAt })], T0)?.expiresAt,
    ).toEqual(expiresAt);
  });

  it("到期时间 ≤ now：已到期，未 Ban（边界取等号）", () => {
    const expiresAt = new Date("2026-12-10T00:00:00.000Z");
    expect(activeBanFromEvents([event(1, { expiresAt })], T0)).toBeNull();
    const justBefore = new Date("2026-12-09T23:59:59.999Z");
    expect(activeBanFromEvents([event(1, { expiresAt })], justBefore)).toEqual({
      reason: "Repeated no-shows",
      expiresAt,
      bannedAt: new Date("2026-12-01T08:00:00.000Z"),
      operatorId: "operator-1",
    });
  });

  it("最后一条是 unban：未 Ban，即便之前有未到期的 ban", () => {
    expect(
      activeBanFromEvents(
        [event(1, { expiresAt: null }), event(2, { action: "unban" as const })],
        T0,
      ),
    ).toBeNull();
  });

  it("解除后再次 ban：状态跟最后一条走", () => {
    const events: WorkerBanEvent[] = [
      event(1),
      event(2, { action: "unban" as const }),
      event(3, { operatorId: "operator-2", reason: "Third strike" }),
    ];
    expect(activeBanFromEvents(events, T0)).toEqual({
      reason: "Third strike",
      expiresAt: null,
      bannedAt: new Date("2026-12-01T08:00:00.000Z"),
      operatorId: "operator-2",
    });
  });

  it("只看最后一条事件：前一条已到期的 ban 不影响后面未到期的 ban", () => {
    const events: WorkerBanEvent[] = [
      event(1, { expiresAt: new Date("2026-12-05T00:00:00.000Z") }),
      event(2, { expiresAt: new Date("2026-12-31T00:00:00.000Z") }),
    ];
    expect(activeBanFromEvents(events, T0)?.expiresAt).toEqual(
      new Date("2026-12-31T00:00:00.000Z"),
    );
  });

  it("传入乱序事件也按 seq 取最后一条（不静默算错状态）", () => {
    const events: WorkerBanEvent[] = [
      event(2, { action: "unban" as const }),
      event(1),
    ];
    expect(activeBanFromEvents(events, T0)).toBeNull();
  });

  it("返回的 Date 是副本：改动结果不影响传入事件", () => {
    const at = new Date("2026-12-01T08:00:00.000Z");
    const events = [event(1, { at })];
    const ban = activeBanFromEvents(events, T0)!;
    ban.bannedAt.setFullYear(1999);
    expect(events[0]!.at).toEqual(at);
  });
});
