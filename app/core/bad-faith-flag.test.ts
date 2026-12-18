import { describe, expect, it } from "vitest";
import { isBadFaithFlagActive } from "./bad-faith-flag";
import type { BadFaithFlagAction, BadFaithFlagEvent } from "./dispute";

function event(seq: number, action: BadFaithFlagAction): BadFaithFlagEvent {
  return {
    seq,
    requesterId: "requester-1",
    action,
    assignmentId: action === "flag" ? "assignment-1" : null,
    operatorId: "operator-1",
    reason: "reason",
    at: new Date("2026-12-01T00:00:00Z"),
  };
}

describe("isBadFaithFlagActive", () => {
  it("没有事件时未标记", () => {
    expect(isBadFaithFlagActive([])).toBe(false);
  });

  it("只有一条 flag 时标记中", () => {
    expect(isBadFaithFlagActive([event(1, "flag")])).toBe(true);
  });

  it("flag 之后撤销时未标记", () => {
    expect(isBadFaithFlagActive([event(1, "flag"), event(2, "revoke")])).toBe(
      false,
    );
  });

  it("撤销后再次 flag 时标记中", () => {
    expect(
      isBadFaithFlagActive([
        event(1, "flag"),
        event(2, "revoke"),
        event(3, "flag"),
      ]),
    ).toBe(true);
  });

  it("两次 flag 后一次撤销时未标记（不按条数判断）", () => {
    expect(
      isBadFaithFlagActive([
        event(1, "flag"),
        event(2, "flag"),
        event(3, "revoke"),
      ]),
    ).toBe(false);
  });

  it("输入不按 seq 排序时仍取 seq 最大的那条", () => {
    expect(isBadFaithFlagActive([event(5, "revoke"), event(3, "flag")])).toBe(
      false,
    );
    expect(isBadFaithFlagActive([event(5, "flag"), event(3, "revoke")])).toBe(
      true,
    );
  });
});
