// autoGrabEligibility 的纯函数单测（#1895 验收标准）：资格条件是
// 「不是 newcomer，且 Reliability 不低于门槛」，两个条件都不满足时
// 返回 newcomer（先说档位不够）。边界：等于门槛放行、比门槛低 1 分
// 不行（与 reliability.ts 的 score < minScoreToGrab 同一套含端点口径）；
// 分数 0、门槛 0 也放行——0 不低于 0。被 Ban（#1963）排在最前：
// 优先于 newcomer 和 reliabilityLow，满足其他条件也不行。
import { describe, expect, it } from "vitest";

import { autoGrabEligibility } from "./auto-grab-eligibility";
import { TIERS } from "./tier";

/** 非 newcomer 的三档，供 it.each 逐档测放行与拦下。 */
const ELIGIBLE_TIERS = TIERS.filter((tier) => tier !== "newcomer");

describe("autoGrabEligibility", () => {
  it("newcomer 即使满分 100 也不行", () => {
    expect(
      autoGrabEligibility({ tier: "newcomer", reliability: 100, banned: false }, 60),
    ).toEqual({ ok: false, reason: "newcomer" });
  });

  it("newcomer 且分数也低于门槛：两个条件都不满足，返回 newcomer", () => {
    expect(
      autoGrabEligibility({ tier: "newcomer", reliability: 10, banned: false }, 60),
    ).toEqual({ ok: false, reason: "newcomer" });
  });

  it.each(ELIGIBLE_TIERS)("%s 分数正好等于门槛：可以启用", (tier) => {
    expect(autoGrabEligibility({ tier, reliability: 60, banned: false }, 60)).toEqual({
      ok: true,
    });
  });

  it.each(ELIGIBLE_TIERS)("%s 分数比门槛低 1：reliabilityLow", (tier) => {
    expect(autoGrabEligibility({ tier, reliability: 59, banned: false }, 60)).toEqual({
      ok: false,
      reason: "reliabilityLow",
    });
  });

  it("分数 0、门槛 0：0 不低于门槛，可以启用", () => {
    expect(autoGrabEligibility({ tier: "senior", reliability: 0, banned: false }, 0)).toEqual(
      { ok: true },
    );
  });

  it("被 Ban 优先于 newcomer：newcomer 且分数低也只报 banned", () => {
    expect(
      autoGrabEligibility(
        { tier: "newcomer", reliability: 10, banned: true },
        60,
      ),
    ).toEqual({ ok: false, reason: "banned" });
  });

  it.each(ELIGIBLE_TIERS)(
    "%s 被 Ban 优先于 reliabilityLow：分数低于门槛也只报 banned",
    (tier) => {
      expect(
        autoGrabEligibility({ tier, reliability: 59, banned: true }, 60),
      ).toEqual({ ok: false, reason: "banned" });
    },
  );

  it.each(ELIGIBLE_TIERS)("%s 满分但被 Ban：banned", (tier) => {
    expect(
      autoGrabEligibility({ tier, reliability: 100, banned: true }, 60),
    ).toEqual({ ok: false, reason: "banned" });
  });
});
