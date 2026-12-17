// autoGrabEligibility 的纯函数单测（#1895 验收标准）：资格条件是
// 「不是 newcomer，且 Reliability 不低于门槛」，两个条件都不满足时
// 返回 newcomer（先说档位不够）。边界：等于门槛放行、比门槛低 1 分
// 不行（与 reliability.ts 的 score < minScoreToGrab 同一套含端点口径）；
// 分数 0、门槛 0 也放行——0 不低于 0。
import { describe, expect, it } from "vitest";

import { autoGrabEligibility } from "./auto-grab-eligibility";
import { TIERS } from "./tier";

/** 非 newcomer 的三档，供 it.each 逐档测放行与拦下。 */
const ELIGIBLE_TIERS = TIERS.filter((tier) => tier !== "newcomer");

describe("autoGrabEligibility", () => {
  it("newcomer 即使满分 100 也不行", () => {
    expect(
      autoGrabEligibility({ tier: "newcomer", reliability: 100 }, 60),
    ).toEqual({ ok: false, reason: "newcomer" });
  });

  it("newcomer 且分数也低于门槛：两个条件都不满足，返回 newcomer", () => {
    expect(
      autoGrabEligibility({ tier: "newcomer", reliability: 10 }, 60),
    ).toEqual({ ok: false, reason: "newcomer" });
  });

  it.each(ELIGIBLE_TIERS)("%s 分数正好等于门槛：可以启用", (tier) => {
    expect(autoGrabEligibility({ tier, reliability: 60 }, 60)).toEqual({
      ok: true,
    });
  });

  it.each(ELIGIBLE_TIERS)("%s 分数比门槛低 1：reliabilityLow", (tier) => {
    expect(autoGrabEligibility({ tier, reliability: 59 }, 60)).toEqual({
      ok: false,
      reason: "reliabilityLow",
    });
  });

  it("分数 0、门槛 0：0 不低于门槛，可以启用", () => {
    expect(autoGrabEligibility({ tier: "senior", reliability: 0 }, 0)).toEqual(
      { ok: true },
    );
  });
});
