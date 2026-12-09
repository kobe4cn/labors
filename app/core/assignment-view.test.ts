// 按查看者裁剪 Assignment 定位（#167，#40 决定 2-A）：纯函数表驱动，
// 覆盖五种查看者。被裁剪 = 剔除 checkInLocation 与 evidence.location
// 两个键（不是赋 undefined），其余字段不变；可见时原样返回同一个对象。
import { describe, expect, it } from "vitest";

import type { Assignment, User, UserRole } from "./ports";
import { assignmentViewFor } from "./assignment-view";

const NOW = new Date("2026-12-08T08:00:00.000Z");

function viewer(id: string, role: UserRole): User {
  return {
    id,
    phone: `+6421000${id.length}${id}`,
    role,
    sessionVersion: 0,
    createdAt: NOW,
  };
}

const OPERATOR = viewer("operator-1", "operator");
/** 本单 Requester（assignment.requesterId）。 */
const REQUESTER = viewer("requester-1", "requester");
const OTHER_REQUESTER = viewer("requester-2", "requester");
/** 本单 Worker（assignment.workerId）。 */
const WORKER = viewer("worker-1", "worker");
const OTHER_WORKER = viewer("worker-2", "worker");

// 定位样例：取值照 app/core/marketplace.test.ts 规范化后的期望。
const CHECK_IN_FIX = {
  lat: -36.8485,
  lng: 174.7633,
  accuracyM: 13,
  capturedAt: new Date(NOW.getTime() + 30_000),
};
const EVIDENCE_FIX = {
  lat: -41.2865,
  lng: 174.7762,
  accuracyM: 0,
  capturedAt: new Date(NOW.getTime() + 90_000),
};

function assignmentWithLocations(): Assignment {
  return {
    id: "assignment-1",
    jobId: "job-1",
    requesterId: "requester-1",
    workerId: "worker-1",
    status: "evidenceSubmitted",
    grabbedAt: NOW,
    checkedInAt: NOW,
    beforePhotoRef: "before-photo-ref",
    checkInLocation: CHECK_IN_FIX,
    evidence: {
      photoRefs: ["after-photo-ref"],
      note: { text: "Fridge moved.", lang: "en" },
      submittedAt: NOW,
      location: EVIDENCE_FIX,
    },
    variations: [],
    rejections: [],
  };
}

/** viewer × 期望：true = 原样拿到定位，false = 剔除两个定位键。 */
const CASES: Array<{ viewerLabel: string; viewer: User; visible: boolean }> = [
  { viewerLabel: "Operator", viewer: OPERATOR, visible: true },
  { viewerLabel: "本单 Requester", viewer: REQUESTER, visible: true },
  { viewerLabel: "本单 Worker", viewer: WORKER, visible: true },
  { viewerLabel: "别的 Worker", viewer: OTHER_WORKER, visible: false },
  { viewerLabel: "别的 Requester", viewer: OTHER_REQUESTER, visible: false },
];

describe("assignmentViewFor", () => {
  it.each(CASES)(
    "$viewerLabel：$visible ? 原样返回 : 剔除定位键",
    ({ viewer, viewerLabel, visible }) => {
      const assignment = assignmentWithLocations();
      const view = assignmentViewFor(viewer, assignment);

      if (visible) {
        // 可见时原样返回同一个对象。
        expect(view, viewerLabel).toBe(assignment);
        expect(view.checkInLocation, viewerLabel).toEqual(CHECK_IN_FIX);
        expect(view.evidence?.location, viewerLabel).toEqual(EVIDENCE_FIX);
      } else {
        // 安全检查：拿掉裁剪这两条就红（删键，不是赋 undefined）。
        expect(view, viewerLabel).not.toHaveProperty("checkInLocation");
        expect(view.evidence, viewerLabel).not.toHaveProperty("location");
        // 其余字段不变。
        expect(view, viewerLabel).toEqual({
          id: "assignment-1",
          jobId: "job-1",
          requesterId: "requester-1",
          workerId: "worker-1",
          status: "evidenceSubmitted",
          grabbedAt: NOW,
          checkedInAt: NOW,
          beforePhotoRef: "before-photo-ref",
          evidence: {
            photoRefs: ["after-photo-ref"],
            note: { text: "Fridge moved.", lang: "en" },
            submittedAt: NOW,
          },
          variations: [],
          rejections: [],
        });
      }
    },
  );

  it("不改入参：裁剪后原 Assignment 的定位字段都还在", () => {
    const assignment = assignmentWithLocations();
    assignmentViewFor(OTHER_WORKER, assignment);

    expect(assignment.checkInLocation).toEqual(CHECK_IN_FIX);
    expect(assignment.evidence?.location).toEqual(EVIDENCE_FIX);
  });

  it("只 Check-in 还没交证（无 evidence）也能裁剪：没有 checkInLocation，也不多出 evidence 键", () => {
    const { evidence: _evidence, ...checkedInOnly } = assignmentWithLocations();
    const assignment: Assignment = { ...checkedInOnly, status: "checkedIn" };

    const view = assignmentViewFor(OTHER_WORKER, assignment);

    expect(view).not.toHaveProperty("checkInLocation");
    expect(view).not.toHaveProperty("evidence");
    expect(view.status).toBe("checkedIn");
  });
});
