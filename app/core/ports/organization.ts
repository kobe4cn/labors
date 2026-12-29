// Organization 领域类型、错误与 OrganizationRepository（#466 从 ports.ts 拆出）。

import type { Cents } from "../money";
import type { SavedPaymentMethod } from "./payments";

/** Organization 成员的角色（#184，ADR 0007）：创建者是 admin，可以有多个。 */
export type OrganizationMemberRole = "admin" | "member";

/** 以企业身份使用平台的 Requester（GLOSSARY：Organization）。 */
export interface Organization {
  id: string;
  name: string;
  /** 新西兰企业编号：13 位数字，注册时只校验格式，不向外部核验。 */
  nzbn: string;
  /** GST 号：可空，8–9 位数字。 */
  gstNumber?: string;
  /**
   * 已绑定的付款方式（#1120，ADR 0010）：Organization 在网关侧的
   * Customer 与挂着的付款方式 id。键不存在表示没有 Customer 或还没绑定
   * 付款方式；两列都有值时才有这个键。只含 id，不含品牌、末 4 位等
   * 掩码信息——那些每次从网关取。
   */
  paymentMethod?: SavedPaymentMethod;
  createdAt: Date;
}

/** Organization 的成员（GLOSSARY：Member），只能是 requester。 */
export interface OrganizationMember {
  orgId: string;
  userId: string;
  role: OrganizationMemberRole;
  /**
   * 使用 Organization 付款方式的单张上限（#864，ADR 0010）：单位分。
   * 键不存在（而不是 undefined）表示未授权；授权与清空只走
   * setOrganizationMemberPaymentLimit 一个入口。
   */
  paymentLimitCents?: Cents;
}

/**
 * removeOrganizationMember 的结果：删到返回 "removed"；目标不是该
 * Organization 的 Member 返回 "notMember"；目标是该 org 唯一的
 * admin 时拒绝删除、返回 "lastAdmin"（至少留一个管理员，含并发）。
 */
export type OrganizationMemberRemoval = "removed" | "notMember" | "lastAdmin";

/**
 * addOrganizationMember 时该用户已是这个 Organization 的 Member
 * （含并发下撞 (org_id, user_id) 唯一约束，#184）。调用方用
 * instanceof 判断。信息里不带手机号（日志只露后 3 位的约定）。
 */
export class OrganizationMemberExistsError extends Error {
  constructor() {
    super("addOrganizationMember: user is already a member");
    this.name = "OrganizationMemberExistsError";
  }
}

/**
 * createOrganization / createOrganizationWithAdmin 时该 NZBN 已被另一个
 * Organization 注册（含并发下撞 organizations_nzbn_unique 唯一约束，
 * #3300——UAT 里并发提交同一 NZBN 建出了两个企业）。调用方用
 * instanceof 判断。错误信息里不带 NZBN 原值。
 */
export class OrganizationNzbnTakenError extends Error {
  constructor() {
    super("createOrganization: nzbn is already registered");
    this.name = "OrganizationNzbnTakenError";
  }
}

/** Organization 与 Member 的持久化（#466 从 Repository 拆出）。 */
export interface OrganizationRepository {
  /**
   * 注册 Organization（#184）：id 由仓库分配；name / nzbn / gstNumber
   * 已由 core 层校验（app/core/organization.ts），仓库不再校验。
   * createdAt 用调用方（经 Clock）给的值。NZBN 已被注册（含并发撞
   * organizations_nzbn_unique，#3300）时抛 OrganizationNzbnTakenError。
   */
  createOrganization(org: Omit<Organization, "id">): Promise<Organization>;
  getOrganization(id: string): Promise<Organization | undefined>;
  /** 批量取组织名（#3299）：id → name，一条查询；不存在 / 形状不合法的 id 不在 Map 里，空数组不查库。 */
  getOrganizationNames(ids: readonly string[]): Promise<Map<string, string>>;
  /**
   * 单事务建组织并把 adminUserId 加为 admin 成员（#247，ADR 0005）：
   * 组织和成员要么都写入、要么都不写，第二步失败不会留下没有管理员
   * 的孤儿组织。注册（register）只走这一条路。NZBN 已被注册（含并发撞
   * organizations_nzbn_unique，#3300）时抛 OrganizationNzbnTakenError，
   * 事务回滚后不留下成员行。
   */
  createOrganizationWithAdmin(
    org: Omit<Organization, "id">,
    adminUserId: string,
  ): Promise<Organization>;
  /**
   * 加入 Member：该用户已是成员（含并发撞 (org_id, user_id) 唯一
   * 约束）时抛 OrganizationMemberExistsError。
   */
  addOrganizationMember(member: OrganizationMember): Promise<OrganizationMember>;
  /**
   * 移除 Member（#184，ADR 0005）：目标是该 org 唯一的 admin 时拒绝
   * 删除、返回 "lastAdmin"（至少留一个管理员，含并发移除两个管理员，
   * 不能先读后写）；目标不是成员返回 "notMember"；删到返回 "removed"。
   */
  removeOrganizationMember(
    orgId: string,
    userId: string,
  ): Promise<OrganizationMemberRemoval>;
  /** 实时查成员关系（ADR 0007：每次以 Organization 名义操作都查库，不缓存）。 */
  getOrganizationMember(
    orgId: string,
    userId: string,
  ): Promise<OrganizationMember | undefined>;
  /** 该 org 的全部成员，按加入顺序。 */
  listOrganizationMembers(orgId: string): Promise<OrganizationMember[]>;
  /**
   * 该用户所属的全部 Organization，按加入顺序（#1162）：一条查询连
   * 名称一起带回，调用方不用再逐个 getOrganization。成员关系每次实时
   * 查（ADR 0007），调用方不得缓存结果。
   */
  listOrganizationsForUser(userId: string): Promise<Organization[]>;
  /**
   * 该用户所属的全部 Organization 及其成员行，按加入顺序（#1431）：一条
   * 查询同时带回组织与成员行，发布页选择器据此按命令层 paymentLimitFor
   * 的同一条规则（#1125）筛「可以以其名义发布的 Organization」。成员
   * 关系每次实时查（ADR 0007），调用方不得缓存结果。
   */
  listOrganizationMembershipsForUser(
    userId: string,
  ): Promise<{ organization: Organization; member: OrganizationMember }[]>;
  /**
   * 写入或清空 Member 使用 Organization 付款方式的单张上限（#864，
   * ADR 0010）：limit 为 null 清空（未授权）。返回 true=已写入或清空；
   * false=目标不是该 Organization 的成员，未写任何行。limit 为 0 或
   * 负数被拒（PG 由 CHECK 抛 23514，fake 抛错），原值不变——不悄悄
   * 改调用方的意图。
   */
  setOrganizationMemberPaymentLimit(
    orgId: string,
    userId: string,
    limit: Cents | null,
  ): Promise<boolean>;
  /**
   * 记录 Organization 的 Stripe Customer id（#1120，ADR 0010）：只在
   * 当前为空或相同时写入，返回是否写入——已有不同值时拒绝（false 且
   * 原值不变），Customer 一经绑定不换。Customer 是否已存在（网关侧）
   * 由调用方查，本方法只管落库。
   */
  setOrganizationStripeCustomer(
    orgId: string,
    customerId: string,
  ): Promise<boolean>;
  /**
   * 写入或解绑（null）已绑定的付款方式 id（#1120，ADR 0010）：单条
   * 条件 UPDATE。该 Organization 还没有 Customer id 时拒绝写（false，
   * 不落任何改动）——付款方式必须挂在 Customer 上。解绑 null 只清
   * payment_method，不动 Customer。
   *
   * expectedPrevious 是调用方读到的旧值（#1318，必填：null 表示读到
   * 「未绑定」）。库里当前值与它不同（并发方已经换过或解绑）时返回
   * false、不落任何改动——调用方据此收回自己这一侧已经做了的事，不会
   * 把并发方写入的值盖掉。新旧值相同时条件照常成立。
   */
  setOrganizationPaymentMethod(
    orgId: string,
    paymentMethodId: string | null,
    expectedPrevious: string | null,
  ): Promise<boolean>;
  /**
   * 只读 Organization 已存的 Stripe Customer id（#1241，ADR 0010）：
   * 有 Customer 就返回，不要求已绑付款方式——和 getOrganization 的
   * paymentMethod 不同（那个要两列都有值才带）。还没有 Customer 或
   * org 不存在时返回 undefined（不抛错）。「开始绑定」（不重复建
   * Customer）和「确认绑定」（核对 SetupIntent 的 customer 属于本
   * Organization）用它读。
   */
  getOrganizationStripeCustomerId(orgId: string): Promise<string | undefined>;
}
