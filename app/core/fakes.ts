import type { Lang } from "../i18n";
import { PRESET_CATEGORIES } from "./category";
import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";
import { hasPendingVariation } from "./variation";
import {
  assertOperatorPermissionAllowed,
  CategoryNotFoundError,
  OrganizationMemberExistsError,
  PhoneAlreadyRegisteredError,
} from "./ports";
import type {
  Assignment,
  AssignmentPrecondition,
  Category,
  CategorySnapshot,
  Clock,
  CreateCategoryResult,
  GeoFix,
  Job,
  NewJob,
  Notifier,
  OtpChallenge,
  Organization,
  OrganizationMember,
  OrganizationMemberRemoval,
  PaymentGateway,
  Payout,
  PhotoStore,
  Repository,
  SmsSender,
  SystemState,
  Translator,
  User,
  Variation,
  WorkerProfile,
} from "./ports";

/**
 * 外部接口的内存 fake，只给测试用。id 由 Repository 类 fake 分配
 * （与 #6 的 PostgreSQL 适配器一致：id 是持久层的职责）。
 */

/**
 * 存储里的 Assignment 是否仍满足条件更新的前置条件（见 ports.ts）。
 * Variation 两个条件（#18）：条数挡住同一快照上的两次提出互相覆盖，
 * 最后一条是否 pending 挡住「读快照后别人才提出」的并发窗口。
 */
function matchesPrecondition(
  stored: Assignment,
  expected: AssignmentPrecondition,
): boolean {
  return (
    stored.status === expected.status &&
    stored.rejections.length === expected.rejections &&
    stored.variations.length === expected.variations &&
    hasPendingVariation(stored) === expected.variationPending
  );
}

/** 可设定、可拨动的假时钟。 */
export class FakeClock implements Clock {
  private current: Date;

  constructor(initial: Date) {
    this.current = initial;
  }

  now(): Date {
    // 返回副本，避免调用方改到时钟内部状态
    return new Date(this.current);
  }

  set(d: Date): void {
    this.current = new Date(d);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** Category 的嵌套结构（费率、Price Guide、names）也要复制，防止外部改到存储。 */
function copyCategory(category: Category): Category {
  return {
    ...category,
    serviceFeeRate: { ...category.serviceFeeRate },
    ...(category.priceGuide === undefined
      ? {}
      : { priceGuide: { ...category.priceGuide } }),
    // names 浅拷贝成新对象：调用方改副本不动存储（ADR 0008）。
    ...(category.names === undefined ? {} : { names: { ...category.names } }),
  };
}

/** 存取都复制，避免调用方拿到 Map 里的原对象后改到内部状态。 */
function copyJob(job: Job): Job {
  return {
    ...job,
    description: { ...job.description },
    timeWindow: {
      start: new Date(job.timeWindow.start),
      end: new Date(job.timeWindow.end),
    },
    publishedAt: new Date(job.publishedAt),
    ...(job.category === undefined
      ? {}
      : { category: copyCategorySnapshot(job.category) }),
    // requiredEquipment 数组复制成新数组：调用方改副本不动存储（#380）。
    ...(job.requiredEquipment === undefined
      ? {}
      : { requiredEquipment: [...job.requiredEquipment] }),
  };
}

/** 同上：Job 里的 Category 参数快照深拷贝。 */
function copyCategorySnapshot(snapshot: CategorySnapshot): CategorySnapshot {
  const copy: CategorySnapshot = {
    categoryId: snapshot.categoryId,
    callOutFee: snapshot.callOutFee,
    minPhotos: snapshot.minPhotos,
    warrantyDays: snapshot.warrantyDays,
    serviceFeeRate: { ...snapshot.serviceFeeRate },
    evidenceType: snapshot.evidenceType,
  };
  if (snapshot.priceGuide !== undefined) {
    copy.priceGuide = { ...snapshot.priceGuide };
  }
  return copy;
}

/** 定位深拷贝：capturedAt 要新的 Date，其余是原始值（#165）。 */
function copyGeoFix(location: GeoFix): GeoFix {
  return { ...location, capturedAt: new Date(location.capturedAt) };
}

/** Variation 深拷贝（#18）：note 复制成新对象，三个时刻都要新的 Date。 */
function copyVariation(variation: Variation): Variation {
  return {
    ...variation,
    note: { ...variation.note },
    proposedAt: new Date(variation.proposedAt),
    // 已响应 / 已退出时才拷贝，pending 时不多出这两个键
    ...(variation.respondedAt === undefined
      ? {}
      : { respondedAt: new Date(variation.respondedAt) }),
    ...(variation.withdrawnAt === undefined
      ? {}
      : { withdrawnAt: new Date(variation.withdrawnAt) }),
  };
}

function copyAssignment(assignment: Assignment): Assignment {
  return {
    ...assignment,
    grabbedAt: new Date(assignment.grabbedAt),
    checkedInAt:
      assignment.checkedInAt === undefined
        ? undefined
        : new Date(assignment.checkedInAt),
    // 未提供定位时不放键（#165「字段不存在」），下同
    ...(assignment.checkInLocation === undefined
      ? {}
      : { checkInLocation: copyGeoFix(assignment.checkInLocation) }),
    // #20：多张 Check-in 照片，数组深拷贝，没有时不放键
    ...(assignment.beforePhotoRefs === undefined
      ? {}
      : { beforePhotoRefs: [...assignment.beforePhotoRefs] }),
    evidence:
      assignment.evidence === undefined
        ? undefined
        : {
            photoRefs: [...assignment.evidence.photoRefs],
            note: { ...assignment.evidence.note },
            submittedAt: new Date(assignment.evidence.submittedAt),
            ...(assignment.evidence.location === undefined
              ? {}
              : { location: copyGeoFix(assignment.evidence.location) }),
          },
    variations: assignment.variations.map(copyVariation),
    rejections: assignment.rejections.map((r) => ({
      reason: { ...r.reason },
      photoRefs: [...r.photoRefs],
      rejectedAt: new Date(r.rejectedAt),
      // 旧数据没有 evidencePhotoRefs 时也不多出这个键（#321）
      ...(r.evidencePhotoRefs === undefined
        ? {}
        : { evidencePhotoRefs: [...r.evidencePhotoRefs] }),
    })),
    disputedAt:
      assignment.disputedAt === undefined
        ? undefined
        : new Date(assignment.disputedAt),
    reminderSentAt:
      assignment.reminderSentAt === undefined
        ? undefined
        : new Date(assignment.reminderSentAt),
    acceptedAt:
      assignment.acceptedAt === undefined
        ? undefined
        : new Date(assignment.acceptedAt),
  };
}

function copyPayout(payout: Payout): Payout {
  return {
    ...payout,
    at: new Date(payout.at),
    lines: payout.lines.map((line) => ({ ...line })),
  };
}

function copyUser(user: User): User {
  return {
    ...user,
    ...(user.lang === undefined ? {} : { lang: user.lang }),
    createdAt: new Date(user.createdAt),
  };
}

function copyOtpChallenge(challenge: OtpChallenge): OtpChallenge {
  return {
    ...challenge,
    expiresAt: new Date(challenge.expiresAt),
    lastSentAt: new Date(challenge.lastSentAt),
  };
}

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

/** Worker 资料的两个数组存取都复制（#378），调用方改副本不动存储。 */
function copyWorkerProfile(profile: WorkerProfile): WorkerProfile {
  return {
    ...profile,
    categoryIds: [...profile.categoryIds],
    equipment: [...profile.equipment],
  };
}

/** organizationMembers 的复合键（JSON 无分隔符歧义）。 */
function memberKey(orgId: string, userId: string): string {
  return JSON.stringify([orgId, userId]);
}

/** 全内存 Repository：保存顺序即列表顺序。 */
export class InMemoryRepository implements Repository {
  private readonly jobs = new Map<string, Job>();
  /**
   * 构造时装入预置 Category 的副本：与迁移后的 PostgreSQL 状态一致，
   * 业务测试不用先 seed 就能读预置（reset 也不清，预置是长期数据）。
   */
  private readonly categories = new Map<string, Category>(
    PRESET_CATEGORIES.map((category) => [category.id, copyCategory(category)]),
  );
  private readonly assignments: Assignment[] = [];
  private readonly ledger: LedgerEntry[] = [];
  private readonly payouts: Payout[] = [];
  private readonly users = new Map<string, User>();
  /** Worker 资料（#378）：键是 userId，每个 Worker 至多一条。 */
  private readonly workerProfiles = new Map<string, WorkerProfile>();
  private readonly organizations = new Map<string, Organization>();
  /** 键是 memberKey(orgId, userId)；Map 按插入序遍历（对齐 PG 的 ORDER BY seq）。 */
  private readonly organizationMembers = new Map<string, OrganizationMember>();
  private readonly otpChallenges = new Map<string, OtpChallenge>();
  private systemState: SystemState | undefined;
  /** 每个 key 一条 promise 链：同一 key 串行，不同 key 互不影响。 */
  private readonly exclusiveTurns = new Map<
    "payout" | "advance",
    Promise<unknown>
  >();

  async saveJob(job: NewJob): Promise<Job> {
    // 与 PG 的外键 jobs_category_id_categories_id_fk 对齐：categoryId
    // 不存在时抛领域错误，检查在写入前（抛错时不留半条 Job）。
    if (job.category !== undefined && !this.categories.has(job.category.categoryId)) {
      throw new CategoryNotFoundError(job.category.categoryId);
    }
    const saved: Job = { ...job, id: crypto.randomUUID() };
    this.jobs.set(saved.id, copyJob(saved));
    return copyJob(saved);
  }

  async getJob(id: string): Promise<Job | undefined> {
    const job = this.jobs.get(id);
    return job === undefined ? undefined : copyJob(job);
  }

  async listJobs(): Promise<Job[]> {
    return [...this.jobs.values()].map(copyJob);
  }

  async listCategories(): Promise<Category[]> {
    // 按 sortOrder 升序、同序按 id 升序（码点比较，对齐 PG 的
    // ORDER BY sort_order, id）；并发 / 乱序写入也不影响列表顺序。
    return [...this.categories.values()]
      .sort((a, b) => {
        if (a.sortOrder !== b.sortOrder) {
          return a.sortOrder - b.sortOrder;
        }
        if (a.id < b.id) return -1;
        if (a.id > b.id) return 1;
        return 0;
      })
      .map(copyCategory);
  }

  async getCategory(id: string): Promise<Category | undefined> {
    const category = this.categories.get(id);
    return category === undefined ? undefined : copyCategory(category);
  }

  async saveCategory(category: Category): Promise<Category> {
    const stored = copyCategory(category);
    this.categories.set(category.id, stored);
    return copyCategory(stored);
  }

  async createCategory(category: Category): Promise<CreateCategoryResult> {
    // 只插入（#363）：id 已存在时不动已有行。
    if (this.categories.has(category.id)) {
      return { ok: false, reason: "duplicate-id" };
    }
    const stored = copyCategory(category);
    this.categories.set(category.id, stored);
    return { ok: true, category: copyCategory(stored) };
  }

  async updateJob(job: Job): Promise<Job> {
    if (!this.jobs.has(job.id)) {
      throw new Error(`job ${job.id} not found`);
    }
    const stored = copyJob(job);
    this.jobs.set(job.id, stored);
    return copyJob(stored);
  }

  async claimJob(
    jobId: string,
    workerId: string,
    at: Date,
  ): Promise<Assignment | undefined> {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.status !== "open") {
      return undefined;
    }
    // 检查与置位之间不能 await（Grab 必须原子，ADR 0005）：
    // 同步段内完成，并发的第二次 claim 会看到 grabbed 而失败。
    this.jobs.set(jobId, { ...copyJob(job), status: "grabbed" });
    const assignment: Assignment = {
      id: crypto.randomUUID(),
      jobId,
      workerId,
      requesterId: job.requesterId,
      status: "grabbed",
      grabbedAt: new Date(at),
      variations: [],
      rejections: [],
    };
    this.assignments.push(assignment);
    return copyAssignment(assignment);
  }

  async getAssignment(id: string): Promise<Assignment | undefined> {
    const assignment = this.assignments.find((a) => a.id === id);
    return assignment === undefined ? undefined : copyAssignment(assignment);
  }

  async transitionAssignment(
    next: Assignment,
    expected: AssignmentPrecondition,
  ): Promise<Assignment | undefined> {
    const index = this.assignments.findIndex((a) => a.id === next.id);
    // 检查与替换之间不能 await（同 claimJob）：并发的第二次
    // transition 会看到已推进的状态而失败，不会重复记账。
    if (index === -1 || !matchesPrecondition(this.assignments[index], expected)) {
      return undefined;
    }
    const stored = copyAssignment(next);
    this.assignments[index] = stored;
    return copyAssignment(stored);
  }

  async transitionAssignmentWithEntries(
    next: Assignment,
    expected: AssignmentPrecondition,
    entries: NewLedgerEntry[],
  ): Promise<Assignment | undefined> {
    const index = this.assignments.findIndex((a) => a.id === next.id);
    if (index === -1 || !matchesPrecondition(this.assignments[index], expected)) {
      return undefined;
    }
    // 同 PostgreSQL 一个事务的语义：状态先改、账本随后写，账本写入
    // 抛错（测试用 failNextLedgerAppend 注入）时状态与已落的账目一起
    // 回滚，两步要么都落、要么都不落。全程同步，没有 await。
    const previous = this.assignments[index];
    const stored = copyAssignment(next);
    this.assignments[index] = stored;
    const appended: LedgerEntry[] = [];
    try {
      for (const entry of entries) {
        const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
        this.appendLedger(saved);
        appended.push(saved);
      }
    } catch (error) {
      this.assignments[index] = previous;
      // 撤回本次已落的账目：方法全程同步，尾部这些就是本次写的
      this.ledger.splice(this.ledger.length - appended.length, appended.length);
      throw error;
    }
    return copyAssignment(stored);
  }

  async transitionOpenJobWithEntries(
    next: Job,
    expected: { status: "open"; price: Cents },
    entries: NewLedgerEntry[],
  ): Promise<Job | undefined> {
    const previous = this.jobs.get(next.id);
    // 检查与替换之间不能 await（同 claimJob）：并发的 Grab、第二次取消
    // 或改价会看到已推进的状态 / 不同的 price 而失败，不会重复记账。
    if (
      previous === undefined ||
      previous.status !== expected.status ||
      previous.price !== expected.price
    ) {
      return undefined;
    }
    // 同 PostgreSQL 一个事务的语义：状态先改、账本随后写，账本写入
    // 抛错（测试用 failNextLedgerAppend 注入）时状态与已落的账目一起
    // 回滚，两步要么都落、要么都不落。全程同步，没有 await。
    this.jobs.set(next.id, copyJob(next));
    const appended: LedgerEntry[] = [];
    try {
      for (const entry of entries) {
        const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
        this.appendLedger(saved);
        appended.push(saved);
      }
    } catch (error) {
      this.jobs.set(next.id, previous);
      // 撤回本次已落的账目：方法全程同步，尾部这些就是本次写的
      this.ledger.splice(this.ledger.length - appended.length, appended.length);
      throw error;
    }
    return copyJob(next);
  }

  async listAssignments(): Promise<Assignment[]> {
    return this.assignments.map(copyAssignment);
  }

  async appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry> {
    const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
    this.appendLedger(saved);
    return saved;
  }

  /**
   * 一次追加多条账（#421）：逐条过失败钩子放进暂存数组，全部成功后一次
   * 提交——中途抛错时账本里不会留下部分写入，对齐 PG 侧同一个事务的
   * 语义。只在 fake 上提供，不进 Repository port（PG 用事务，不需要
   * 逐条接口）。方法体同步。
   */
  async appendLedgerEntries(
    entries: readonly NewLedgerEntry[],
  ): Promise<LedgerEntry[]> {
    const staged: LedgerEntry[] = [];
    for (const entry of entries) {
      const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
      this.maybeFailLedgerAppend();
      staged.push(saved);
    }
    this.ledger.push(...staged);
    return staged;
  }

  /** 置为 true 后，下一次真正要写账本时抛错（见 appendLedger）。 */
  private shouldFailNextLedgerAppend = false;

  /** failNextLedgerAppend 的 skip：先放行这么多次写入再抛错。 */
  private skipLedgerAppends = 0;

  /**
   * 测试钩子：让下一次真正要写账本时抛错（模拟存储故障），用于失败路径
   * 测试（写法同 FakePaymentGateway.failNextCharge）。可选 skip 先放行
   * 那么多次写入——失败落在第 skip+1 条上（#421：验证多条追加不留部分
   * 写入）。触发一次后自动复位；不传参时行为不变。
   */
  failNextLedgerAppend(skip = 0): void {
    this.skipLedgerAppends = skip;
    this.shouldFailNextLedgerAppend = true;
  }

  /** 真正落一条账（appendLedgerEntry 与原子版共用），被钩住时抛错。 */
  private appendLedger(saved: LedgerEntry): void {
    this.maybeFailLedgerAppend();
    this.ledger.push(saved);
  }

  /** 每次账本写入前过一遍失败钩子（appendLedger / appendLedgerEntries 共用）。 */
  private maybeFailLedgerAppend(): void {
    if (this.skipLedgerAppends > 0) {
      this.skipLedgerAppends -= 1;
      return;
    }
    if (this.shouldFailNextLedgerAppend) {
      this.shouldFailNextLedgerAppend = false;
      throw new Error("ledger append failed");
    }
  }

  async listLedgerEntries(): Promise<LedgerEntry[]> {
    return [...this.ledger];
  }

  async savePayout(payout: Omit<Payout, "id">): Promise<Payout> {
    const saved = copyPayout({ ...payout, id: crypto.randomUUID() });
    this.payouts.push(saved);
    return copyPayout(saved);
  }

  async listPayouts(): Promise<Payout[]> {
    return this.payouts.map(copyPayout);
  }

  async getSystemState(): Promise<SystemState | undefined> {
    return this.systemState === undefined
      ? undefined
      : { lastAdvancedAt: new Date(this.systemState.lastAdvancedAt) };
  }

  async saveSystemState(state: SystemState): Promise<void> {
    this.systemState = { lastAdvancedAt: new Date(state.lastAdvancedAt) };
  }

  async createUser(input: {
    id?: string;
    phone: string;
    role: User["role"];
    lang?: Lang;
    operatorPermission?: User["operatorPermission"];
  }): Promise<User> {
    // 与 PostgreSQL 适配器同一份校验（ports.ts）：非 operator 带权限
    // 直接抛业务错误，不写入任何行（ADR 0006）。
    assertOperatorPermissionAllowed(input.role, input.operatorPermission);
    // 错误信息里不带手机号（日志只露后 3 位的约定）。
    for (const existing of this.users.values()) {
      if (existing.phone === input.phone) {
        throw new PhoneAlreadyRegisteredError();
      }
    }
    const id = input.id ?? crypto.randomUUID();
    if (this.users.has(id)) {
      throw new Error(`createUser: user ${id} already exists`);
    }
    const saved: User = {
      id,
      phone: input.phone,
      role: input.role,
      ...(input.lang === undefined ? {} : { lang: input.lang }),
      ...(input.operatorPermission === undefined
        ? {}
        : { operatorPermission: input.operatorPermission }),
      sessionVersion: 0,
      createdAt: new Date(),
    };
    this.users.set(id, copyUser(saved));
    return copyUser(saved);
  }

  async getUser(id: string): Promise<User | undefined> {
    const user = this.users.get(id);
    return user === undefined ? undefined : copyUser(user);
  }

  async getUserByPhone(phone: string): Promise<User | undefined> {
    const user = [...this.users.values()].find((u) => u.phone === phone);
    return user === undefined ? undefined : copyUser(user);
  }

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

  async updateUserLang(id: string, lang: Lang): Promise<void> {
    const user = this.users.get(id);
    if (user === undefined) {
      throw new Error(`updateUserLang: user ${id} not found`);
    }
    this.users.set(id, copyUser({ ...user, lang }));
  }

  async bumpSessionVersion(id: string, expectedVersion: number): Promise<void> {
    // 与 PG 的单条条件 UPDATE 同语义：版本不匹配时不动，全程同步。
    const user = this.users.get(id);
    if (user === undefined || user.sessionVersion !== expectedVersion) return;
    this.users.set(id, copyUser({ ...user, sessionVersion: user.sessionVersion + 1 }));
  }

  async getWorkerProfile(userId: string): Promise<WorkerProfile | undefined> {
    const stored = this.workerProfiles.get(userId);
    return stored === undefined ? undefined : copyWorkerProfile(stored);
  }

  async saveWorkerProfile(profile: WorkerProfile): Promise<WorkerProfile> {
    // 按 userId 覆盖（与 PG 的 upsert 同语义）。
    this.workerProfiles.set(profile.userId, copyWorkerProfile(profile));
    return copyWorkerProfile(profile);
  }

  async saveOtpChallenge(
    challenge: OtpChallenge,
    minResendIntervalMs?: number,
  ): Promise<boolean> {
    // 判断与写入之间没有 await：单线程下就是原子的。
    const existing = this.otpChallenges.get(challenge.phone);
    if (
      minResendIntervalMs !== undefined &&
      existing !== undefined &&
      existing.lastSentAt.getTime() >
        challenge.lastSentAt.getTime() - minResendIntervalMs
    ) {
      return false;
    }
    this.otpChallenges.set(challenge.phone, copyOtpChallenge(challenge));
    return true;
  }

  async getOtpChallenge(phone: string): Promise<OtpChallenge | undefined> {
    const challenge = this.otpChallenges.get(phone);
    return challenge === undefined ? undefined : copyOtpChallenge(challenge);
  }

  async deleteOtpChallenge(phone: string, codeHash?: string): Promise<void> {
    const challenge = this.otpChallenges.get(phone);
    if (
      challenge !== undefined &&
      (codeHash === undefined || challenge.codeHash === codeHash)
    ) {
      this.otpChallenges.delete(phone);
    }
  }

  async consumeOtpChallenge(
    phone: string,
    codeHash: string,
  ): Promise<boolean> {
    // 判断与删除之间没有 await：单线程下就是原子的。
    const challenge = this.otpChallenges.get(phone);
    if (challenge === undefined || challenge.codeHash !== codeHash) {
      return false;
    }
    this.otpChallenges.delete(phone);
    return true;
  }

  async recordOtpAttempt(
    phone: string,
    codeHash: string,
    maxAttempts: number,
  ): Promise<number | undefined> {
    // 读与改之间没有 await：单线程下就是原子的。
    const challenge = this.otpChallenges.get(phone);
    if (
      challenge === undefined ||
      challenge.codeHash !== codeHash ||
      challenge.attempts >= maxAttempts
    ) {
      return undefined;
    }
    challenge.attempts += 1;
    return challenge.attempts;
  }

  exclusive<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
  ): Promise<T> {
    const run = (this.exclusiveTurns.get(key) ?? Promise.resolve()).then(fn);
    // 无论成败都放行下一次排队；调用方拿到的是原始结果 / 原始异常
    this.exclusiveTurns.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }
}

export interface ChargeCall {
  requesterId: string;
  amount: Cents;
}

export interface PayoutCall {
  workerId: string;
  amount: Cents;
}

/** 记录调用、可配置让下一次 charge 失败的假支付网关。 */
export class FakePaymentGateway implements PaymentGateway {
  readonly charges: ChargeCall[] = [];
  readonly payouts: PayoutCall[] = [];
  private shouldFailNextCharge = false;
  private nextReference = 1;

  /** 让下一次 charge 抛错，用于测失败路径。 */
  failNextCharge(): void {
    this.shouldFailNextCharge = true;
  }

  async charge(
    requesterId: string,
    amount: Cents,
  ): Promise<{ reference: string }> {
    if (this.shouldFailNextCharge) {
      this.shouldFailNextCharge = false;
      throw new Error("payment gateway charge failed");
    }
    this.charges.push({ requesterId, amount });
    return { reference: `charge-${this.nextReference++}` };
  }

  async payout(
    workerId: string,
    amount: Cents,
  ): Promise<{ reference: string }> {
    this.payouts.push({ workerId, amount });
    return { reference: `payout-${this.nextReference++}` };
  }
}

export interface SentNotification {
  userId: string;
  message: string;
}

/** 记录消息的假通知渠道。 */
export class FakeNotifier implements Notifier {
  readonly notifications: SentNotification[] = [];

  notify(userId: string, message: string): void {
    this.notifications.push({ userId, message });
  }
}

export interface SentSms {
  phone: string;
  message: string;
}

/** 记录发出的短信的假短信渠道；测试从这里取验证码明文。 */
export class FakeSmsSender implements SmsSender {
  readonly sent: SentSms[] = [];

  async sendSms(phone: string, message: string): Promise<void> {
    this.sent.push({ phone, message });
  }
}

/** 原样返回原文的假翻译。 */
export class FakeTranslator implements Translator {
  async translate(text: string, _toLang: string): Promise<string> {
    return text;
  }
}

/**
 * 内存照片存储，记录上传、返回递增 ref（`photo-${n}`，业务测试断言这个格式）。
 * 字符串按 UTF-8 编码成 Uint8Array 保存，读出一律是 Uint8Array，
 * 与磁盘 / S3 适配器行为一致（app/core/photo-store-contract.ts）。
 */
export class InMemoryPhotoStore implements PhotoStore {
  readonly puts: { ref: string; contentType?: string }[] = [];
  private nextRef = 1;
  private entries = new Map<
    string,
    { data: Uint8Array; contentType?: string }
  >();

  async put(
    data: Uint8Array | string,
    contentType?: string,
  ): Promise<string> {
    const ref = `photo-${this.nextRef++}`;
    this.puts.push({ ref, contentType });
    this.entries.set(ref, {
      data: typeof data === "string" ? new TextEncoder().encode(data) : data,
      contentType,
    });
    return ref;
  }

  async get(
    ref: string,
  ): Promise<{ data: Uint8Array; contentType?: string } | undefined> {
    return this.entries.get(ref);
  }
}
