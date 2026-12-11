// 内存 Repository 的 Organization 部分（#466 从 fakes.ts 拆出）。

import { OrganizationMemberExistsError } from "../../ports";
import type {
  Organization,
  OrganizationMember,
  OrganizationMemberRemoval,
  OrganizationRepository,
} from "../../ports";
import { InMemoryUserStore } from "./user";

function copyOrganization(organization: Organization): Organization {
  return {
    ...organization,
    ...(organization.gstNumber === undefined
      ? {}
      : { gstNumber: organization.gstNumber }),
    createdAt: new Date(organization.createdAt),
  };
}

function copyOrganizationMember(member: OrganizationMember): OrganizationMember {
  return { ...member };
}

/** organizationMembers 的复合键（JSON 无分隔符歧义）。 */
function memberKey(orgId: string, userId: string): string {
  return JSON.stringify([orgId, userId]);
}

/** Organization 层（#466）。 */
export class InMemoryOrganizationStore extends InMemoryUserStore implements OrganizationRepository {
  private readonly organizations = new Map<string, Organization>();
  /** 键是 memberKey(orgId, userId)；Map 按插入序遍历（对齐 PG 的 ORDER BY seq）。 */
  private readonly organizationMembers = new Map<string, OrganizationMember>();

  async createOrganization(
    org: Omit<Organization, "id">,
  ): Promise<Organization> {
    const saved: Organization = { ...org, id: crypto.randomUUID() };
    this.organizations.set(saved.id, copyOrganization(saved));
    return copyOrganization(saved);
  }

  async createOrganizationWithAdmin(
    org: Omit<Organization, "id">,
    adminUserId: string,
  ): Promise<Organization> {
    // 单事务语义（#247）：组织和成员都准备好、检查通过后一起写，
    // 不能先写组织再在写成员时失败、留下孤儿组织。
    const saved: Organization = { ...org, id: crypto.randomUUID() };
    const member: OrganizationMember = {
      orgId: saved.id,
      userId: adminUserId,
      role: "admin",
    };
    if (this.organizationMembers.has(memberKey(member.orgId, member.userId))) {
      throw new OrganizationMemberExistsError();
    }
    this.organizations.set(saved.id, copyOrganization(saved));
    this.organizationMembers.set(
      memberKey(member.orgId, member.userId),
      copyOrganizationMember(member),
    );
    return copyOrganization(saved);
  }

  async getOrganization(id: string): Promise<Organization | undefined> {
    const organization = this.organizations.get(id);
    return organization === undefined
      ? undefined
      : copyOrganization(organization);
  }

  async addOrganizationMember(
    member: OrganizationMember,
  ): Promise<OrganizationMember> {
    const key = memberKey(member.orgId, member.userId);
    if (this.organizationMembers.has(key)) {
      throw new OrganizationMemberExistsError();
    }
    this.organizationMembers.set(key, copyOrganizationMember(member));
    return copyOrganizationMember(member);
  }

  async removeOrganizationMember(
    orgId: string,
    userId: string,
  ): Promise<OrganizationMemberRemoval> {
    // 判断与删除之间没有 await：单线程下就是原子的——并发移除两个
    // 管理员时，第二次判断看到的是第一次删完后的状态（至少留一个）。
    const target = this.organizationMembers.get(memberKey(orgId, userId));
    if (target === undefined) {
      return "notMember";
    }
    if (
      target.role === "admin" &&
      [...this.organizationMembers.values()].filter(
        (m) => m.orgId === orgId && m.role === "admin",
      ).length <= 1
    ) {
      return "lastAdmin";
    }
    this.organizationMembers.delete(memberKey(orgId, userId));
    return "removed";
  }

  async getOrganizationMember(
    orgId: string,
    userId: string,
  ): Promise<OrganizationMember | undefined> {
    const member = this.organizationMembers.get(memberKey(orgId, userId));
    return member === undefined ? undefined : copyOrganizationMember(member);
  }

  async listOrganizationMembers(
    orgId: string,
  ): Promise<OrganizationMember[]> {
    return [...this.organizationMembers.values()]
      .filter((m) => m.orgId === orgId)
      .map(copyOrganizationMember);
  }
}
