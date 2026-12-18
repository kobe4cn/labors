// disputeBadgeStatus 纯函数单测（#2163，#956 拆）：资金裁决经财务确认结案
// 后 Assignment 仍停在 disputed（#22 决定 2A），徽章口径只能看 Dispute 记
// 录是否已结案——只有 disputed + 已结案换成 disputeResolved，其余原样返回。
import { describe, expect, it } from "vitest";

import { disputeBadgeStatus } from "./dispute-badge";

describe("disputeBadgeStatus", () => {
  it("disputed 且已结案：换成 disputeResolved", () => {
    expect(disputeBadgeStatus("disputed", true)).toBe("disputeResolved");
  });

  it("disputed 但未结案（只提交裁决未经财务确认）：仍是 disputed", () => {
    expect(disputeBadgeStatus("disputed", false)).toBe("disputed");
  });

  it("非 disputed（即使 resolved=true）：原样返回", () => {
    expect(disputeBadgeStatus("open", true)).toBe("open");
    expect(disputeBadgeStatus("accepted", true)).toBe("accepted");
    expect(disputeBadgeStatus("evidenceSubmitted", true)).toBe(
      "evidenceSubmitted",
    );
    expect(disputeBadgeStatus("rejected", true)).toBe("rejected");
  });
});
