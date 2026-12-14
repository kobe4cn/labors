// 按查看者裁剪 Assignment 隐私数据（#167、#236；#40 决定 2-A、#49 决定
// B1）：纯函数表驱动，覆盖五种查看者。被裁剪 = 剔除 beforePhotoRef、
// beforePhotoRefs、checkInLocation、evidence 四个键（不是赋 undefined），
// rejections 置空，其余字段不变；可见时原样返回同一个对象。
import { describe, expect, it } from "vitest";

import type { Assignment, User, UserRole } from "./ports";
import {
  assignmentViewFor,
  canViewAssignment,
  canViewAssignmentNow,
} from "./assignment-view";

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

/** 带一条 pending Variation 的单（#18）：说明是当事人之间的用户
 *  内容，非当事人视角整体不可见（置空，同 rejections）。 */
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
    beforePhotoRefs: ["before-photo-2"],
    beforePhotoCapturedAt: [NOW],
    checkInLocation: CHECK_IN_FIX,
    evidence: {
      photoRefs: ["after-photo-ref"],
      note: { text: "Fridge moved.", lang: "en" },
      submittedAt: NOW,
      location: EVIDENCE_FIX,
    },
    variations: [
      {
        amount: 2_500,
        status: "pending",
        note: { text: "Stairs involved, needs a second mover", lang: "en" },
        proposedAt: new Date(NOW.getTime() + 60_000),
      },
    ],
    rejections: [],
  };
}

/** 打回过一次、Worker 已重新交证的单：rejections 非空（含打回时快照的
 *  完工照片 ref，#321），验证置空。 */
function assignmentWithRejection(): Assignment {
  return {
    ...assignmentWithLocations(),
    rejections: [
      {
        reason: { text: "Photo is blurry.", lang: "en" },
        photoRefs: ["rejection-photo-ref"],
        rejectedAt: new Date(NOW.getTime() + 120_000),
        evidencePhotoRefs: ["historical-evidence-photo-ref"],
      },
    ],
  };
}

/** viewer × 期望：true = 原样拿到隐私字段，false = 剔除照片、定位、备注。 */
const CASES: Array<{ viewerLabel: string; viewer: User; visible: boolean }> = [
  { viewerLabel: "Operator", viewer: OPERATOR, visible: true },
  { viewerLabel: "本单 Requester", viewer: REQUESTER, visible: true },
  { viewerLabel: "本单 Worker", viewer: WORKER, visible: true },
  { viewerLabel: "别的 Worker", viewer: OTHER_WORKER, visible: false },
  { viewerLabel: "别的 Requester", viewer: OTHER_REQUESTER, visible: false },
];

describe("canViewAssignment", () => {
  // 「谁能看」只有这一份判断（#236）：assignmentViewFor 与 chat 都用它。
  it.each(CASES)("$viewerLabel：$visible", ({ viewer, viewerLabel, visible }) => {
    expect(
      canViewAssignment(viewer, {
        requesterId: "requester-1",
        workerId: "worker-1",
      }),
      viewerLabel,
    ).toBe(visible);
  });
});

describe("canViewAssignmentNow（组织工单对 Member 放行，#1135）", () => {
  // 内联的 isMember 桩：记下调用参数，用例断言「谁被查、查了没有」。
  function memberStub(members: string[]) {
    const calls: Array<{ orgId: string; userId: string }> = [];
    return {
      calls,
      isMember: async (orgId: string, userId: string): Promise<boolean> => {
        calls.push({ orgId, userId });
        return members.includes(userId);
      },
    };
  }

  const ORG_ID = "0b5b7f2e-8c1a-4c3d-9e2f-000000000001";

  it("组织单：Member 放行，成员关系实时查（orgId、viewer.id 原样传给 isMember）", async () => {
    const { isMember, calls } = memberStub(["requester-2"]);
    await expect(
      canViewAssignmentNow(OTHER_REQUESTER, { requesterId: ORG_ID, workerId: "worker-1" }, isMember),
    ).resolves.toBe(true);
    expect(calls).toEqual([{ orgId: ORG_ID, userId: "requester-2" }]);
  });

  it("组织单：非成员拒绝（isMember 返回 false）", async () => {
    const { isMember, calls } = memberStub([]);
    await expect(
      canViewAssignmentNow(OTHER_REQUESTER, { requesterId: ORG_ID, workerId: "worker-1" }, isMember),
    ).resolves.toBe(false);
    expect(calls).toEqual([{ orgId: ORG_ID, userId: "requester-2" }]);
  });

  it.each([
    { viewerLabel: "Operator", viewer: OPERATOR, requesterId: ORG_ID },
    { viewerLabel: "本单 Worker", viewer: WORKER, requesterId: ORG_ID },
    // 本单 Requester 是当事人：组织单的 requesterId 是 orgId（不是任何
    // 用户 id），当事人身份只在个人单上成立。
    { viewerLabel: "本单 Requester", viewer: REQUESTER, requesterId: "requester-1" },
  ])("同步规则放行就不查成员关系：$viewerLabel 不调 isMember", async ({ viewer, requesterId }) => {
    const { isMember, calls } = memberStub([]);
    await expect(
      canViewAssignmentNow(viewer, { requesterId, workerId: "worker-1" }, isMember),
    ).resolves.toBe(true);
    expect(calls).toEqual([]);
  });

  it("个人单（requesterId 是用户 id）：过不了 isValidOrgId，不查成员关系、不放行", async () => {
    const { isMember, calls } = memberStub(["requester-2"]);
    await expect(
      canViewAssignmentNow(
        OTHER_REQUESTER,
        { requesterId: "requester-1", workerId: "worker-1" },
        isMember,
      ),
    ).resolves.toBe(false);
    expect(calls).toEqual([]);
  });

  it.each([{ label: "不是 UUID 的串", requesterId: "acme-ltd" }, { label: "带控制字符的串", requesterId: `${ORG_ID}\u0000` }])(
    "requesterId 形状非法（$label）：不拿去查成员关系",
    async ({ requesterId }) => {
      const { isMember, calls } = memberStub(["requester-2"]);
      await expect(
        canViewAssignmentNow(OTHER_REQUESTER, { requesterId, workerId: "worker-1" }, isMember),
      ).resolves.toBe(false);
      expect(calls).toEqual([]);
    },
  );
});

describe("assignmentViewFor", () => {
  it.each(CASES)(
    "$viewerLabel：$visible ? 原样返回 : 剔除照片、定位、备注",
    ({ viewer, viewerLabel, visible }) => {
      const assignment = assignmentWithLocations();
      const view = assignmentViewFor(viewer, assignment);

      if (visible) {
        // 可见时原样返回同一个对象。
        expect(view, viewerLabel).toBe(assignment);
        expect(view.beforePhotoRef, viewerLabel).toBe("before-photo-ref");
        expect(view.beforePhotoRefs, viewerLabel).toEqual(["before-photo-2"]);
        // 拍摄时间是照片元数据（#412），按照片同等对待：当事人拿到完整值
        expect(view.beforePhotoCapturedAt, viewerLabel).toEqual([NOW]);
        expect(view.checkInLocation, viewerLabel).toEqual(CHECK_IN_FIX);
        expect(view.evidence?.location, viewerLabel).toEqual(EVIDENCE_FIX);
      } else {
        // 安全检查：拿掉裁剪这几条就红（删键，不是赋 undefined）。
        expect(view, viewerLabel).not.toHaveProperty("beforePhotoRef");
        expect(view, viewerLabel).not.toHaveProperty("beforePhotoRefs");
        expect(view, viewerLabel).not.toHaveProperty("beforePhotoCapturedAt");
        expect(view, viewerLabel).not.toHaveProperty("checkInLocation");
        expect(view, viewerLabel).not.toHaveProperty("evidence");
        // 其余字段不变；打回记录对非当事人置空。
        expect(view, viewerLabel).toEqual({
          id: "assignment-1",
          jobId: "job-1",
          requesterId: "requester-1",
          workerId: "worker-1",
          status: "evidenceSubmitted",
          grabbedAt: NOW,
          checkedInAt: NOW,
          variations: [],
          rejections: [],
        });
      }
    },
  );

  it("不改入参：裁剪后原 Assignment 的隐私字段都还在", () => {
    const assignment = assignmentWithRejection();
    assignmentViewFor(OTHER_WORKER, assignment);

    expect(assignment.beforePhotoRef).toBe("before-photo-ref");
    expect(assignment.beforePhotoCapturedAt).toEqual([NOW]);
    expect(assignment.checkInLocation).toEqual(CHECK_IN_FIX);
    expect(assignment.evidence?.location).toEqual(EVIDENCE_FIX);
    expect(assignment.rejections).toHaveLength(1);
  });

  it("打过回的单：非当事人拿到空 rejections，evidence 与照片也一并裁掉", () => {
    const view = assignmentViewFor(OTHER_WORKER, assignmentWithRejection());

    // 安全检查：拿掉「rejections 置空 + evidence 删除」就红。
    expect(view.rejections).toEqual([]);
    expect(view).not.toHaveProperty("evidence");
    expect(view).not.toHaveProperty("beforePhotoRef");
    expect(view.status).toBe("evidenceSubmitted");
  });

  it("只 Check-in 还没交证（无 evidence）也能裁剪：没有 checkInLocation，也不多出 evidence 键", () => {
    const { evidence: _evidence, ...checkedInOnly } = assignmentWithLocations();
    const assignment: Assignment = { ...checkedInOnly, status: "checkedIn" };

    const view = assignmentViewFor(OTHER_WORKER, assignment);

    expect(view).not.toHaveProperty("checkInLocation");
    expect(view).not.toHaveProperty("evidence");
    expect(view.status).toBe("checkedIn");
  });

  // 守卫（#241 评审追加）：不逐字段枚举，对无权查看者拿到的裁剪结果做
  // 深度扫描——以后 Assignment 新增定位类字段（或嵌进别的字段）忘了裁剪，
  // 这条会红，不用记得回来改这里的字段清单。
  it.each(CASES.filter((c) => !c.visible))(
    "$viewerLabel：裁剪结果深度扫描不出 GeoFix 形状的对象",
    ({ viewer, viewerLabel }) => {
      const view = assignmentViewFor(viewer, assignmentWithLocations());
      expect(findGeoFixLike(view), viewerLabel).toBeUndefined();
    },
  );

  it("深度扫描本身认得定位：未裁剪的 Assignment 里扫得出 GeoFix（守卫不空转）", () => {
    // findGeoFixLike 若坏了（什么都扫不出），上面的守卫会空转成恒绿，
    // 这里先证明它在未裁剪的对象上确实能找到定位。
    expect(findGeoFixLike(assignmentWithLocations())).toEqual(CHECK_IN_FIX);
    const { checkInLocation: _checkInLocation, ...onlyEvidence } =
      assignmentWithLocations();
    expect(findGeoFixLike(onlyEvidence)).toEqual(EVIDENCE_FIX);
  });
});

describe("assignmentViewFor × viewerIsOrgMember（#1135）", () => {
  it("为 true 时返回完整数据：定位、照片、evidence、Variation 与打回记录都在", () => {
    const assignment = assignmentWithRejection();
    const view = assignmentViewFor(OTHER_REQUESTER, assignment, true);
    expect(view).toBe(assignment);
    expect(view).toHaveProperty("beforePhotoRef", "before-photo-ref");
    expect(view).toHaveProperty("beforePhotoRefs", ["before-photo-2"]);
    expect(view).toHaveProperty("beforePhotoCapturedAt", [NOW]);
    expect(view).toHaveProperty("checkInLocation", CHECK_IN_FIX);
    expect(view.evidence).toBeDefined();
    expect(view.variations).toHaveLength(1);
    expect(view.rejections).toHaveLength(1);
  });

  it("缺省（false）与显式 false 都沿用同步规则：非当事人照旧裁剪", () => {
    const assignment = assignmentWithLocations();
    for (const view of [
      assignmentViewFor(OTHER_REQUESTER, assignment),
      assignmentViewFor(OTHER_REQUESTER, assignment, false),
    ]) {
      expect(view).not.toHaveProperty("checkInLocation");
      expect(view).not.toHaveProperty("beforePhotoRef");
      expect(view).not.toHaveProperty("beforePhotoCapturedAt");
      expect(view).not.toHaveProperty("evidence");
      expect(view.variations).toEqual([]);
    }
  });
});

/**
 * 深度扫描值里的所有对象（含数组元素与嵌套对象），返回第一个
 * 「GeoFix 形状」的对象——同时有 lat 和 lng 键；没有则 undefined。
 * Date 跳过（它没有定位键，也不该遍历其内部属性）。
 */
function findGeoFixLike(value: unknown): unknown {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findGeoFixLike(item);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  if (value instanceof Date) {
    return undefined;
  }
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if ("lat" in record && "lng" in record) {
    return value;
  }
  for (const key of Object.keys(record)) {
    const found = findGeoFixLike(record[key]);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}
