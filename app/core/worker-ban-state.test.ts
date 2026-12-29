import { describe, expect, it } from "vitest";

import {
  activeBanFromEvents,
  banForNotification,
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

describe("banForNotification", () => {
  // 该 Worker 的两次 Ban（理由与到期日各不相同），#3396：每条历史
  // Ban 通知要按通知的 createdAt 对回当次 Ban，不按当前生效的那次。
  const BAN_1_AT = new Date("2026-12-01T08:00:00.000Z");
  const BAN_1_EXPIRES_AT = new Date("2026-12-20T00:00:00.000Z");
  const BAN_2_AT = new Date("2026-12-05T08:00:00.000Z");

  it("两次 Ban：createdAt 落在哪一次之后，就取那一次的理由与到期日", () => {
    const events: WorkerBanEvent[] = [
      event(1, { at: BAN_1_AT, expiresAt: BAN_1_EXPIRES_AT }),
      event(2, {
        at: BAN_2_AT,
        operatorId: "operator-2",
        reason: "Third strike",
        expiresAt: null,
      }),
    ];
    // 第一次 Ban 之后、第二次之前发的通知：取第一次。
    expect(
      banForNotification(events, new Date("2026-12-02T08:00:00.000Z")),
    ).toEqual({ reason: "Repeated no-shows", expiresAt: BAN_1_EXPIRES_AT });
    // 第二次 Ban 之后发的通知：取第二次（不设到期）。
    expect(
      banForNotification(events, new Date("2026-12-06T08:00:00.000Z")),
    ).toEqual({ reason: "Third strike", expiresAt: null });
  });

  it("ban 后解除前的通知仍取那次 Ban；解除（unban）之后的通知取 null", () => {
    const unbanAt = new Date("2026-12-03T08:00:00.000Z");
    const events: WorkerBanEvent[] = [
      event(1, { at: BAN_1_AT, expiresAt: BAN_1_EXPIRES_AT }),
      event(2, { action: "unban" as const, at: unbanAt }),
    ];
    expect(
      banForNotification(events, new Date("2026-12-02T08:00:00.000Z")),
    ).toEqual({ reason: "Repeated no-shows", expiresAt: BAN_1_EXPIRES_AT });
    expect(banForNotification(events, new Date("2026-12-04T08:00:00.000Z")))
      .toBeNull();
    // 恰好等于解除时刻也算之后：只取 at <= createdAt 的最后一条。
    expect(banForNotification(events, unbanAt)).toBeNull();
  });

  it("已到期的 Ban 仍返回原 expiresAt（不做生效中判断，#3396）", () => {
    const events: WorkerBanEvent[] = [
      event(1, { at: BAN_1_AT, expiresAt: BAN_1_EXPIRES_AT }),
    ];
    expect(banForNotification(events, new Date("2027-06-01T00:00:00.000Z")))
      .toEqual({ reason: "Repeated no-shows", expiresAt: BAN_1_EXPIRES_AT });
  });

  it("createdAt 早于所有事件：null（对不上任何一次 Ban）", () => {
    const events: WorkerBanEvent[] = [
      event(1, { at: BAN_1_AT, expiresAt: BAN_1_EXPIRES_AT }),
    ];
    expect(banForNotification(events, new Date("2026-11-01T00:00:00.000Z")))
      .toBeNull();
    expect(banForNotification([], new Date("2027-06-01T00:00:00.000Z")))
      .toBeNull();
  });

  it("at === createdAt 算命中（Ban 先写事件再发通知，同一毫秒也取到）", () => {
    const events: WorkerBanEvent[] = [
      event(1, { at: BAN_1_AT, expiresAt: BAN_1_EXPIRES_AT }),
    ];
    expect(banForNotification(events, BAN_1_AT)).toEqual({
      reason: "Repeated no-shows",
      expiresAt: BAN_1_EXPIRES_AT,
    });
  });

  it("乱序输入按 seq 排后再对时间（不按数组顺序取错一次）", () => {
    const events: WorkerBanEvent[] = [
      event(2, { at: BAN_2_AT, reason: "Third strike", expiresAt: null }),
      event(1, { at: BAN_1_AT, expiresAt: BAN_1_EXPIRES_AT }),
    ];
    // createdAt 落在两次 Ban 之间：命中 seq 1 的那一次，不是数组末尾。
    expect(
      banForNotification(events, new Date("2026-12-02T08:00:00.000Z")),
    ).toEqual({ reason: "Repeated no-shows", expiresAt: BAN_1_EXPIRES_AT });
  });

  it("返回的 Date 是副本：改动结果不影响传入事件", () => {
    const events = [event(1, { at: BAN_1_AT, expiresAt: BAN_1_EXPIRES_AT })];
    const ban = banForNotification(events, new Date("2027-06-01T00:00:00.000Z"))!;
    ban.expiresAt!.setFullYear(1999);
    expect(events[0]!.expiresAt).toEqual(BAN_1_EXPIRES_AT);
  });
});
