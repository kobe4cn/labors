// 内存 Repository 的 Organization 部分（#466 从 fakes.ts 拆出）。

import {
  OrganizationMemberExistsError,
  OrganizationNzbnTakenError,
} from "../../ports";
import type {
  Organization,
  OrganizationMember,
  OrganizationMemberRemoval,
  OrganizationRepository,
} from "../../ports";
import type { Cents } from "../../money";
import { isValidOrgId } from "../../ids";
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
  /**
   * Stripe Customer id / 付款方式 id（#1120，ADR 0010）：单独存（对齐
   * organizations 表的两列），不放进 organizations 的对象里——Organization
   * 类型没有这两个字段，读出时按「两列都有值才带 paymentMethod」的规则
   * 组装。
   */
  private readonly stripeCustomerIds = new Map<string, string>();
  private readonly stripePaymentMethodIds = new Map<string, string>();

  /** 读一个 Organization 并按 stripe 两格组装 paymentMethod（对齐 PG 的 organizationFromRow）。 */
  private readOrganization(organizationId: string): Organization | undefined {
    const organization = this.organizations.get(organizationId);
    if (organization === undefined) return undefined;
    const customerId = this.stripeCustomerIds.get(organizationId);
    const paymentMethodId = this.stripePaymentMethodIds.get(organizationId);
    const copy = copyOrganization(organization);
    if (customerId !== undefined && paymentMethodId !== undefined) {
      copy.paymentMethod = { customerId, paymentMethodId };
    }
    return copy;
  }

  /**
   * organizations_nzbn_unique 的内存模拟（#3300）：写入前遍历查同
   * nzbn，有就抛 OrganizationNzbnTakenError——对齐 PG 的「唯一约束
   * 是唯一判定点」：不先查再插，判定发生在任何 set 之前。
   */
  private assertNzbnFree(nzbn: string): void {
    for (const organization of this.organizations.values()) {
      if (organization.nzbn === nzbn) {
        throw new OrganizationNzbnTakenError();
      }
    }
  }

  async createOrganization(
    org: Omit<Organization, "id">,
  ): Promise<Organization> {
    this.assertNzbnFree(org.nzbn);
    // 新建的组织不可能有 stripe 两格（本方法只写 organizations 这一个
    // Map），直接拷贝返回，与 PG 的 createOrganization 返回形状一致。
    const saved: Organization = { ...org, id: crypto.randomUUID() };
    this.organizations.set(saved.id, copyOrganization(saved));
    return copyOrganization(saved);
  }

  async createOrganizationWithAdmin(
    org: Omit<Organization, "id">,
    adminUserId: string,
  ): Promise<Organization> {
    // 单事务语义（#247）：组织和成员都准备好、检查通过后一起写，
    // 不能先写组织再在写成员时失败、留下孤儿组织。NZBN 检查也在
    // 写入前（#3300），失败时组织与成员都不落。
    this.assertNzbnFree(org.nzbn);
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
    return this.readOrganization(id);
  }

  async getOrganizationNames(ids: readonly string[]): Promise<Map<string, string>> {
    // 批量取组织名（#3299）：与 PG 同语义——形状非法（isValidOrgId，
    // 同 getOrganization）与不存在的 id 不进 Map、不抛错，重复 id 合并。
    // 直接查 Map，不逐个走 this.getOrganization（路由测试按仓库方法计数）。
    const out = new Map<string, string>();
    for (const id of new Set(ids)) {
      if (!isValidOrgId(id)) continue;
      const organization = this.organizations.get(id);
      if (organization !== undefined) out.set(id, organization.name);
    }
    return out;
  }

  async addOrganizationMember(
    member: OrganizationMember,
  ): Promise<OrganizationMember> {
    const key = memberKey(member.orgId, member.userId);
    if (this.organizationMembers.has(key)) {
      throw new OrganizationMemberExistsError();
    }
    // 授权只有 setOrganizationMemberPaymentLimit 一个入口：即使调用方
    // 带了 paymentLimitCents 也不写入（新成员一律未授权，与 PG 一致）。
    const saved: OrganizationMember = {
      orgId: member.orgId,
      userId: member.userId,
      role: member.role,
    };
    this.organizationMembers.set(key, copyOrganizationMember(saved));
    return copyOrganizationMember(saved);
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

  async listOrganizationsForUser(userId: string): Promise<Organization[]> {
    // organizationMembers 的 Map 按插入序遍历，对齐 PG 的 ORDER BY seq。
    const orgIds = [...this.organizationMembers.values()]
      .filter((m) => m.userId === userId)
      .map((m) => m.orgId);
    return orgIds.flatMap((orgId) => {
      // 成员行外键指向 organizations（应用里没有删组织的路径），实际
      // 不会丢；get 不到时跳过而不是给 undefined 混进数组。
      const organization = this.readOrganization(orgId);
      return organization === undefined ? [] : [organization];
    });
  }

  async listOrganizationMembershipsForUser(
    userId: string,
  ): Promise<{ organization: Organization; member: OrganizationMember }[]> {
    // organizationMembers 的 Map 按插入序遍历，对齐 PG 的 ORDER BY seq。
    return [...this.organizationMembers.values()]
      .filter((m) => m.userId === userId)
      .flatMap((member) => {
        // 成员行外键指向 organizations（应用里没有删组织的路径），实际
        // 不会丢；get 不到时跳过而不是给 undefined 混进数组。
        const organization = this.readOrganization(member.orgId);
        return organization === undefined
          ? []
          : [{ organization, member: copyOrganizationMember(member) }];
      });
  }

  async setOrganizationMemberPaymentLimit(
    orgId: string,
    userId: string,
    limit: Cents | null,
  ): Promise<boolean> {
    const member = this.organizationMembers.get(memberKey(orgId, userId));
    if (member === undefined) {
      return false;
    }
    if (limit === null) {
      // 清空是删键（不是赋 undefined）：读回的对象里没有 paymentLimitCents。
      delete member.paymentLimitCents;
      return true;
    }
    // 模拟 PG 的 CHECK（organization_members_payment_limit_positive）：
    // 非正数拒绝且不落任何改动，与适配器行为一致。
    if (limit <= 0) {
      throw new Error(
        `setOrganizationMemberPaymentLimit: limit must be positive cents, got ${limit}`,
      );
    }
    member.paymentLimitCents = limit;
    return true;
  }

  async setOrganizationStripeCustomer(
    orgId: string,
    customerId: string,
  ): Promise<boolean> {
    // 与 PG 的条件 UPDATE 同语义：org 存在且当前为空或相同时才写；
    // 已有不同值时拒绝，Customer 一经绑定不换。
    const organization = this.organizations.get(orgId);
    if (organization === undefined) {
      return false;
    }
    const current = this.stripeCustomerIds.get(orgId);
    if (current !== undefined && current !== customerId) {
      return false;
    }
    this.stripeCustomerIds.set(orgId, customerId);
    return true;
  }

  async setOrganizationPaymentMethod(
    orgId: string,
    paymentMethodId: string | null,
    expectedPrevious: string | null,
  ): Promise<boolean> {
    // 与 PG 的条件 UPDATE 同语义：org 必须已有 Customer id（付款方式挂
    // 在 Customer 上）；null 是解绑（删键，不是赋 undefined），只清
    // 付款方式、不动 Customer。当前值必须等于调用方读到的旧值
    // （#1318）：没绑过时读出来是 undefined，按 null 比。
    const organization = this.organizations.get(orgId);
    if (organization === undefined) {
      return false;
    }
    if (!this.stripeCustomerIds.has(orgId)) {
      return false;
    }
    if ((this.stripePaymentMethodIds.get(orgId) ?? null) !== expectedPrevious) {
      return false;
    }
    if (paymentMethodId === null) {
      this.stripePaymentMethodIds.delete(orgId);
    } else {
      this.stripePaymentMethodIds.set(orgId, paymentMethodId);
    }
    return true;
  }

  async getOrganizationStripeCustomerId(
    orgId: string,
  ): Promise<string | undefined> {
    // 与 PG 的单列 select 同语义：键不在（org 不存在，或还没写过
    // Customer）时 Map.get 本来就是 undefined，不抛错。
    return this.stripeCustomerIds.get(orgId);
  }
}
