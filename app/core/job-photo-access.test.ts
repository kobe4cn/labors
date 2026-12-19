// Job 发布照片的可见范围（#2266，#1492 拆 3/6）：每条规则一个用例。
// 去掉任一条判断（Operator 放行、Worker 拒绝、本人放行、Org 成员放行、
// 非 orgId 不查成员关系）都会让对应用例变红。
import { describe, expect, it } from "vitest";

import type { User, UserRole } from "./ports";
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

describe("canViewJobPhoto", () => {
  it.each([
    ["general", "general" as const],
    ["finance", "finance" as const],
  ])("Operator（%s）放行，不查成员关系", async (_label, permission) => {
    const m = memberCheck([]);
    await expect(
      canViewJobPhoto(
        viewer("operator-1", "operator", permission),
        { requesterId: "requester-1" },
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
        { requesterId: "requester-1" },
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
        { requesterId: "requester-1" },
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
        { requesterId: ORG_ID },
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
        { requesterId: ORG_ID },
        m.isMember,
      ),
    ).resolves.toBe(false);
    expect(m.calls).toEqual([{ orgId: ORG_ID, userId: "requester-3" }]);
  });

  it("Worker 一律拒绝：即使 id 等于 requesterId、即使是该 Organization 的 Member", async () => {
    const m = memberCheck([{ orgId: ORG_ID, userId: "worker-1" }]);
    await expect(
      canViewJobPhoto(viewer("worker-1", "worker"), { requesterId: ORG_ID }, m.isMember),
    ).resolves.toBe(false);
    await expect(
      canViewJobPhoto(
        viewer("worker-1", "worker"),
        { requesterId: "worker-1" },
        m.isMember,
      ),
    ).resolves.toBe(false);
    expect(m.calls).toEqual([]);
  });
});
