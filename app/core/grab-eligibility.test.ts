// primaryGrabBlocker 的优先级表（#746）：多个不能 Grab 的原因同时成立
// 时只返回优先级最高的一个。两两组合全覆盖（含两种顺序），另锁空数组
// 与 priceChanged 的行为——priceChanged 是 Grab 时的比价结果（#961），
// 不在事先评估范围，表里没有它。
import { describe, expect, it } from "vitest";

import {
  GRAB_BLOCKER_PRIORITY,
  primaryGrabBlocker,
} from "./grab-eligibility";
import type { GrabRejectedCode } from "./marketplace/assignments";

// 票面优先级（#746，Ban 的顺位由 #1971 补上，身份核验由 #2519 补上，
// 签证到期由 #2757 补上，工作权利过期由 #3029 补上，本 Job 已判
// No-show 由 #3062 补上，工作权利待审由 #3073 补上）：
// Ban > 本 Job 已判 No-show > 身份核验 > 工作权利过期 > 工作权利待审 >
// 签证到期 > Credential > Reliability > 并发上限 > 开放阶段。suspended
// 与 reliabilityLow 同属 Reliability 档、suspended 在前（同 grab 的
// 口径）。workRightsPendingReview 紧挨 workRightsExpired（同一档）。
const EXPECTED_ORDER: readonly GrabRejectedCode[] = [
  "banned",
  "noShowOnThisJob",
  "identityUnverified",
  "workRightsExpired",
  "workRightsPendingReview",
  "visaExpiresBeforeJob",
  "credentialMissing",
  "suspended",
  "reliabilityLow",
  "concurrencyLimit",
  "timeWindowOverlap",
  "openPhase",
];

describe("primaryGrabBlocker（#746）", () => {
  it("GRAB_BLOCKER_PRIORITY 就是票面优先级表（priceChanged 不在内）", () => {
    expect(GRAB_BLOCKER_PRIORITY).toEqual(EXPECTED_ORDER);
  });

  const pairs = EXPECTED_ORDER.flatMap((a, i) =>
    EXPECTED_ORDER.flatMap((b, j) =>
      i === j ? [] : [{ a, b, expected: i < j ? a : b }],
    ),
  );

  it.each(pairs)(
    "$a 与 $b 同时成立：返回优先级高的 $expected（两种入参顺序同值）",
    ({ a, b, expected }) => {
      expect(primaryGrabBlocker([a, b])).toBe(expected);
      expect(primaryGrabBlocker([b, a])).toBe(expected);
    },
  );

  it("空数组：没有不能 Grab 的原因，返回 undefined", () => {
    expect(primaryGrabBlocker([])).toBeUndefined();
  });

  it("只有 priceChanged：返回 undefined（不事先评估比价）", () => {
    expect(primaryGrabBlocker(["priceChanged"])).toBeUndefined();
  });

  it("priceChanged 混在别的原因里：不影响取舍，仍按表取最高的", () => {
    expect(primaryGrabBlocker(["priceChanged", "openPhase"])).toBe("openPhase");
    expect(
      primaryGrabBlocker(["priceChanged", "credentialMissing"]),
    ).toBe("credentialMissing");
  });

  it("十二个原因同时成立（逆序入参）：返回最前面的 banned", () => {
    expect(primaryGrabBlocker([...EXPECTED_ORDER].reverse())).toBe("banned");
  });

  // #3073：新码不在表里时选不出来（详情页没有原因、看起来能抢）——
  // 单独锁它与其他原因同现时的取舍。
  it("工作权利待审与其他原因同时成立：按优先级选得出来（#3073）", () => {
    expect(primaryGrabBlocker(["workRightsPendingReview", "openPhase"])).toBe(
      "workRightsPendingReview",
    );
    // 同一档：过期仍在待审前面（两个码不会同时成立——workRightsForGrab
    // 二选一——这里锁的是表形状）。
    expect(
      primaryGrabBlocker(["workRightsPendingReview", "workRightsExpired"]),
    ).toBe("workRightsExpired");
    expect(
      primaryGrabBlocker(["identityUnverified", "workRightsPendingReview"]),
    ).toBe("identityUnverified");
    expect(
      primaryGrabBlocker(["workRightsPendingReview", "credentialMissing"]),
    ).toBe("workRightsPendingReview");
  });
});
