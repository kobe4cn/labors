// postGrabCancelSplit（#2810）：Grab 后 Requester 取消的金额拆分，
// cancelJob 记账与取消确认框显示共用的同一个函数。三种确认框情形
// （付 / 不付 Call-out Fee / 未签到）与两处封顶都在这里锁住。

import { describe, expect, it } from "vitest";

import { postGrabCancelSplit } from "./call-out-settlement";
import type { Cents } from "./money";
import type { Assignment, Job } from "./ports";

const WINDOW_START = new Date("2026-12-09T08:00:00.000Z");
const WINDOW_END = new Date("2026-12-09T12:00:00.000Z");

/** 只带 callOutFeeFor 与 postGrabCancelSplit 会读到的字段。 */
function jobWith({
  price = 10_000,
  callOutFee = 4_000,
}: { price?: number; callOutFee?: number } = {}): Job {
  return {
    price,
    timeWindow: { start: WINDOW_START, end: WINDOW_END },
    category: { callOutFee, serviceFeeRate: { bps: 0, fixed: 0 } },
  } as Job;
}

function assignmentWith(
  status: Assignment["status"],
  checkIn?: Pick<Assignment, "checkedInAt" | "checkInLocation">,
): Assignment {
  return { status, ...checkIn } as Assignment;
}

/** 在给定时刻签到、带定位的 Assignment（其余字段不读）。 */
function checkedInAt(checkedIn: Date): Assignment {
  return assignmentWith("checkedIn", {
    checkedInAt: checkedIn,
    checkInLocation: {
      lat: -36.8485,
      lng: 174.7633,
      accuracyM: 13,
      capturedAt: checkedIn,
    },
  });
}

describe("postGrabCancelSplit（#2810）", () => {
  it("未签到（grabbed）：Call-out Fee 0，托管净额全额退", () => {
    const split = postGrabCancelSplit(
      jobWith(),
      assignmentWith("grabbed"),
      12_000 as Cents,
    );
    expect(split.callOutFee).toBe(0);
    expect(split.refund).toBe(12_000);
  });

  it("Assignment 已走过 checkedIn（evidenceSubmitted，签到字段还在）：不再付 Call-out Fee", () => {
    // 锁住 status 门禁：callOutFeeFor 只看签到字段，付不付由
    // postGrabCancelSplit 按 Assignment 还是不是 checkedIn 决定；
    // 去掉这道门这条会变红。
    const split = postGrabCancelSplit(
      jobWith(),
      assignmentWith("evidenceSubmitted", {
        checkedInAt: WINDOW_START,
        checkInLocation: {
          lat: -36.8485,
          lng: 174.7633,
          accuracyM: 13,
          capturedAt: WINDOW_START,
        },
      }),
      12_000 as Cents,
    );
    expect(split.callOutFee).toBe(0);
    expect(split.refund).toBe(12_000);
  });

  it("Time Window 内带定位签到：Call-out Fee 按 Category，余额退", () => {
    const split = postGrabCancelSplit(
      jobWith({ callOutFee: 4_000 }),
      checkedInAt(WINDOW_START),
      12_000 as Cents,
    );
    expect(split.callOutFee).toBe(4_000);
    expect(split.refund).toBe(8_000);
  });

  it("签到没带定位：Call-out Fee 0，托管净额全额退（确认框要写原因）", () => {
    const { checkInLocation, ...withoutLocation } = checkedInAt(WINDOW_START);
    expect(checkInLocation).toBeDefined();
    const split = postGrabCancelSplit(
      jobWith(),
      withoutLocation as Assignment,
      12_000 as Cents,
    );
    expect(split.callOutFee).toBe(0);
    expect(split.refund).toBe(12_000);
  });

  it.each([
    { label: "早于 start（差 1ms）", at: new Date(WINDOW_START.getTime() - 1) },
    { label: "晚于 end（多 1ms）", at: new Date(WINDOW_END.getTime() + 1) },
  ])("签到在 Time Window 外（$label）：Call-out Fee 0，全额退", ({ at }) => {
    const split = postGrabCancelSplit(jobWith(), checkedInAt(at), 12_000 as Cents);
    expect(split.callOutFee).toBe(0);
    expect(split.refund).toBe(12_000);
  });

  it("托管净额小于 Call-out Fee：封顶到净额，没有退款行", () => {
    const split = postGrabCancelSplit(
      jobWith({ callOutFee: 4_000 }),
      checkedInAt(WINDOW_START),
      2_000 as Cents,
    );
    expect(split.callOutFee).toBe(2_000);
    expect(split.refund).toBe(0);
  });

  it("批准过 Variation 净额大于 Job 价格：Call-out Fee 仍按价格封顶，不按净额放大", () => {
    // price 10_000，净额 20_000（批准过追加的 Variation）：callOutFeeFor
    // 内部封顶到 Job 价格 10_000，再取 Category 4_000，不涨到净额。
    const split = postGrabCancelSplit(
      jobWith({ price: 10_000, callOutFee: 4_000 }),
      checkedInAt(WINDOW_START),
      20_000 as Cents,
    );
    expect(split.callOutFee).toBe(4_000);
    expect(split.refund).toBe(16_000);
  });
});
