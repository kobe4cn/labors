// Job 发布照片的可见范围（#2266 / #2267，#1492 拆）：每条规则一个用例。
// 去掉任一条判断（Operator 放行、Worker 的终局状态拒绝、Assignment
// 放行 / 拒绝、抢单口径懒调用、本人放行、Org 成员放行、非 orgId 不查
// 成员关系）都会让对应用例变红。
import { describe, expect, it } from "vitest";

import type { JobStatus, User, UserRole } from "./ports";
import { canViewJobPhoto } from "./job-photo-access";

const NOW = new Date("2026-12-19T08:00:00.000Z");
const ORG_ID = "0b5b7f2e-8c1a-4c3d-9e2f-000000000001";

function viewer(
  id: string,
  role: UserRole,
  operatorPermission?: User["operatorPermission"],
): User {
  return {
    id,
    phone: `+6421000${id.length}${id}`,
    role,
    sessionVersion: 0,
    createdAt: NOW,
    ...(operatorPermission === undefined ? {} : { operatorPermission }),
  };
}

function memberCheck(members: ReadonlyArray<{ orgId: string; userId: string }>) {
  const calls: Array<{ orgId: string; userId: string }> = [];
  return {
    calls,
    isMember: async (orgId: string, userId: string): Promise<boolean> => {
      calls.push({ orgId, userId });
      return members.some((m) => m.orgId === orgId && m.userId === userId);
    },
  };
}

/** Worker 逐格用例的形状（it.each 的类型标注）。 */
interface WorkerPhotoCell {
  label: string;
  status: JobStatus;
  assignment?: { requesterId: string; workerId: string };
  canSee: boolean;
  viewerId?: string;
  jobRequesterId?: string;
  members?: ReadonlyArray<{ orgId: string; userId: string }>;
  isMemberCalls?: number;
  expected: boolean;
  canSeeCalls: number;
}

describe("canViewJobPhoto", () => {
  it.each([
    ["general", "general" as const],
    ["finance", "finance" as const],
  ])("Operator（%s）放行，不查成员关系", async (_label, permission) => {
    const m = memberCheck([]);
    await expect(
      canViewJobPhoto(
        viewer("operator-1", "operator", permission),
        { requesterId: "requester-1", status: "open" },
        m.isMember,
      ),
    ).resolves.toBe(true);
    expect(m.calls).toEqual([]);
  });

  it("本单 Requester 放行，不查成员关系", async () => {
    const m = memberCheck([]);
    await expect(
      canViewJobPhoto(
        viewer("requester-1", "requester"),
        { requesterId: "requester-1", status: "open" },
        m.isMember,
      ),
    ).resolves.toBe(true);
    expect(m.calls).toEqual([]);
  });

  it("别人的个人单：拒绝，非 orgId 的 requesterId 不调 isOrgMember", async () => {
    const m = memberCheck([{ orgId: "requester-1", userId: "requester-2" }]);
    await expect(
      canViewJobPhoto(
        viewer("requester-2", "requester"),
        { requesterId: "requester-1", status: "open" },
        m.isMember,
      ),
    ).resolves.toBe(false);
    expect(m.calls).toEqual([]);
  });

  it("组织单：当前 Member 放行（orgId、viewer.id 原样传给 isOrgMember）", async () => {
    const m = memberCheck([{ orgId: ORG_ID, userId: "requester-2" }]);
    await expect(
      canViewJobPhoto(
        viewer("requester-2", "requester"),
        { requesterId: ORG_ID, status: "open" },
        m.isMember,
      ),
    ).resolves.toBe(true);
    expect(m.calls).toEqual([{ orgId: ORG_ID, userId: "requester-2" }]);
  });

  it("组织单：非 Member 拒绝", async () => {
    const m = memberCheck([]);
    await expect(
      canViewJobPhoto(
        viewer("requester-3", "requester"),
        { requesterId: ORG_ID, status: "open" },
        m.isMember,
      ),
    ).resolves.toBe(false);
    expect(m.calls).toEqual([{ orgId: ORG_ID, userId: "requester-3" }]);
  });

  it("Worker 对终局状态（cancelled）：即使 id 等于 requesterId、即使是该 Organization 的 Member 也拒绝，不落到 Requester 的本人放行", async () => {
    const m = memberCheck([{ orgId: ORG_ID, userId: "worker-1" }]);
    await expect(
      canViewJobPhoto(
        viewer("worker-1", "worker"),
        { requesterId: ORG_ID, status: "cancelled" },
        m.isMember,
      ),
    ).resolves.toBe(false);
    await expect(
      canViewJobPhoto(
        viewer("worker-1", "worker"),
        { requesterId: "worker-1", status: "cancelled" },
        m.isMember,
      ),
    ).resolves.toBe(false);
    expect(m.calls).toEqual([]);
  });

  // 逐格覆盖（#2267，#1492 评论 Q1–Q3）：Worker 的每个状态 × 当事人
  // 组合。终局状态的几格故意传「本单 Assignment」和返回 true 的
  // canSeeOpenJob，证明状态判断先于两者；open 的格子断言 canSeeOpenJob
  // 的调用次数，证明懒调用只在 open 且无 Assignment 时发生。
  it.each<WorkerPhotoCell>([
    {
      label: "open：抢单列表口径可见（canSeeOpenJob 放行）",
      status: "open",
      assignment: undefined,
      canSee: true,
      expected: true,
      canSeeCalls: 1,
    },
    {
      label: "open：抢单列表口径不可见（如不在 Service Area），id 等于 requesterId 也不放行",
      status: "open",
      assignment: undefined,
      canSee: false,
      viewerId: "worker-1",
      jobRequesterId: "worker-1",
      expected: false,
      canSeeCalls: 1,
    },
    {
      label: "Grab 后：本单 Worker 放行，canSeeOpenJob 不被调用",
      status: "grabbed",
      assignment: { requesterId: "requester-1", workerId: "worker-1" },
      canSee: false,
      expected: true,
      canSeeCalls: 0,
    },
    {
      label: "Grab 后：其他 Worker 拒绝，canSeeOpenJob 不被调用",
      status: "grabbed",
      assignment: { requesterId: "requester-1", workerId: "worker-1" },
      canSee: false,
      viewerId: "worker-2",
      expected: false,
      canSeeCalls: 0,
    },
    {
      label: "Grab 后：组织单 Assignment 的现任 Member（worker 角色）放行（复用 canViewAssignmentNow 的 Member 口径）",
      status: "grabbed",
      assignment: { requesterId: ORG_ID, workerId: "worker-2" },
      canSee: false,
      viewerId: "worker-1",
      jobRequesterId: ORG_ID,
      members: [{ orgId: ORG_ID, userId: "worker-1" }],
      isMemberCalls: 1,
      expected: true,
      canSeeCalls: 0,
    },
    {
      label: "cancelled：即使本单 Worker、canSeeOpenJob 会放行也拒绝",
      status: "cancelled",
      assignment: { requesterId: "requester-1", workerId: "worker-1" },
      canSee: true,
      expected: false,
      canSeeCalls: 0,
    },
    {
      label: "expired：即使本单 Worker、canSeeOpenJob 会放行也拒绝",
      status: "expired",
      assignment: { requesterId: "requester-1", workerId: "worker-1" },
      canSee: true,
      expected: false,
      canSeeCalls: 0,
    },
    {
      label: "pendingPayment：即使本单 Worker、canSeeOpenJob 会放行也拒绝",
      status: "pendingPayment",
      assignment: { requesterId: "requester-1", workerId: "worker-1" },
      canSee: true,
      expected: false,
      canSeeCalls: 0,
    },
    {
      label: "paymentFailed：即使本单 Worker、canSeeOpenJob 会放行也拒绝",
      status: "paymentFailed",
      assignment: { requesterId: "requester-1", workerId: "worker-1" },
      canSee: true,
      expected: false,
      canSeeCalls: 0,
    },
  ])("Worker：$label", async (cell) => {
    const m = memberCheck(cell.members ?? []);
    const canSeeCalls: number[] = [];
    const result = await canViewJobPhoto(
      viewer(cell.viewerId ?? "worker-1", "worker"),
      { requesterId: cell.jobRequesterId ?? "requester-1", status: cell.status },
      m.isMember,
      {
        assignment: cell.assignment,
        canSeeOpenJob: async () => {
          canSeeCalls.push(1);
          return cell.canSee;
        },
      },
    );
    expect(result).toBe(cell.expected);
    expect(canSeeCalls).toHaveLength(cell.canSeeCalls);
    expect(m.calls).toHaveLength(cell.isMemberCalls ?? 0);
  });
});
