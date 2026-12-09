import { describe, expect, it } from "vitest";

import { ACCEPTANCE_WINDOW_MS, isAcceptanceDue } from "./acceptance";
import type { Assignment } from "./ports";

const SUBMITTED_AT = new Date("2026-12-08T08:00:00.000Z");
const DUE_AT = new Date(SUBMITTED_AT.getTime() + ACCEPTANCE_WINDOW_MS);

/** status = evidenceSubmitted、提交时刻可指定的 Assignment。 */
function evidenceSubmittedAt(submittedAt: Date): Assignment {
  return {
    id: "a1",
    jobId: "j1",
    workerId: "w1",
    requesterId: "r1",
    status: "evidenceSubmitted",
    grabbedAt: new Date("2026-12-08T00:00:00.000Z"),
    evidence: {
      photoRefs: ["photo-1"],
      note: { text: "Fridge moved.", lang: "en" },
      submittedAt,
    },
    variations: [],
    rejections: [],
  };
}

describe("isAcceptanceDue", () => {
  it("时限常量是 72 小时", () => {
    expect(ACCEPTANCE_WINDOW_MS).toBe(72 * 3600_000);
  });

  it("距提交差 1ms 不到 72 小时：未到期", () => {
    const now = new Date(DUE_AT.getTime() - 1);
    expect(isAcceptanceDue(evidenceSubmittedAt(SUBMITTED_AT), now)).toBe(
      false,
    );
  });

  it("距提交正好 72 小时：到期", () => {
    expect(isAcceptanceDue(evidenceSubmittedAt(SUBMITTED_AT), DUE_AT)).toBe(
      true,
    );
  });

  it("距提交超过 72 小时：到期", () => {
    const now = new Date(DUE_AT.getTime() + 24 * 3600_000);
    expect(isAcceptanceDue(evidenceSubmittedAt(SUBMITTED_AT), now)).toBe(true);
  });

  it("不是 evidenceSubmitted（如 checkedIn）时：无论过多久都不到期", () => {
    const assignment: Assignment = {
      ...evidenceSubmittedAt(SUBMITTED_AT),
      status: "checkedIn",
      evidence: undefined,
    };
    expect(isAcceptanceDue(assignment, DUE_AT)).toBe(false);
  });

  it("evidenceSubmitted 但缺少 evidence（防御非法状态）：不到期", () => {
    const assignment: Assignment = {
      ...evidenceSubmittedAt(SUBMITTED_AT),
      evidence: undefined,
    };
    expect(isAcceptanceDue(assignment, DUE_AT)).toBe(false);
  });
});
