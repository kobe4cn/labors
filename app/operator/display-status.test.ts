// disputeAwareStatus 的口径（#3654，#3641 拆 4）：当前 Assignment 处于
// disputed 时，运营 Jobs 列表与详情的 Status 不再显示 Grabbed，改按
// dispute-badge.ts 同一口径显示 In dispute / Resolved；其余状态原样返回
// base——accepted 维持详情页现有的 accepted 显示，列表维持 job.status
//（#3654 的 sandcastle:decided 评论选了 A）。
import { describe, expect, it } from "vitest";

import { disputeAwareStatus } from "./display-status";

describe("disputeAwareStatus", () => {
  it("Assignment disputed 未结案：返回 disputed，不再显示 Job 的 grabbed", () => {
    expect(disputeAwareStatus("grabbed", "disputed", false)).toBe("disputed");
  });

  it("Assignment disputed 已结案：返回 disputeResolved", () => {
    expect(disputeAwareStatus("grabbed", "disputed", true)).toBe(
      "disputeResolved",
    );
  });

  it("Assignment accepted：原样返回 base（详情页 accepted、列表 grabbed 都维持现状）", () => {
    expect(disputeAwareStatus("accepted", "accepted", true)).toBe("accepted");
    expect(disputeAwareStatus("grabbed", "accepted", true)).toBe("grabbed");
  });

  it("没有当前 Assignment（undefined）：原样返回 base", () => {
    expect(disputeAwareStatus("grabbed", undefined, false)).toBe("grabbed");
  });

  it("其他 Assignment 状态：原样返回 base", () => {
    expect(disputeAwareStatus("open", "grabbed", false)).toBe("open");
    expect(disputeAwareStatus("grabbed", "checkedIn", false)).toBe("grabbed");
    expect(disputeAwareStatus("grabbed", "evidenceSubmitted", true)).toBe(
      "grabbed",
    );
    expect(disputeAwareStatus("grabbed", "withdrawn", true)).toBe("grabbed");
  });
});
