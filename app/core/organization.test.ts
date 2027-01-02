import { beforeEach, describe, expect, it, vi } from "vitest";

import { FakeClock, FakePaymentGateway, InMemoryRepository } from "./fakes";
import {
  canPublishOnBehalf,
  createOrganizations,
  isValidGstNumber,
  isValidNzbn,
  LastOrganizationAdminError,
  OrganizationAdminRequiredError,
  OrganizationMemberNotFoundError,
  OrganizationValidationError,
  PaymentMethodChangedError,
  PaymentMethodSetupRejectedError,
  PhoneNotRegisteredError,
  RequesterRoleRequiredError,
} from "./organization";
import { MAX_PAYMENT_LIMIT_CENTS } from "./payment-limit";
import { countingProxy } from "../test/counting-proxy";
import { OrganizationMemberExistsError } from "./ports";
import type { NewJob, OrganizationMember, Repository, User } from "./ports";

/**
 * Organization 领域服务（#184，ADR 0007）的规则测试：注册、加 / 移
 * Member 只用内存 fake，存储行为（含并发）由 repository-contract 与
 * PostgreSQL 适配器测试覆盖。
 */

const NOW = new Date("2026-12-01T09:00:00.000Z");
const NZBN = "1234567890123";

let repo: Repository;
let gateway: FakePaymentGateway;
let orgs: ReturnType<typeof createOrganizations>;

beforeEach(() => {
  repo = new InMemoryRepository();
  gateway = new FakePaymentGateway();
  orgs = createOrganizations({ repo, clock: new FakeClock(NOW), payments: gateway });
});

/** 建一个 requester（手机号每次唯一，fake 每条用例都是新仓库）。 */
function requester(n: number): Promise<User> {
  return repo.createUser({
    phone: `+6421${String(n).padStart(7, "0")}`,
    role: "requester",
  });
}

// NZBN 唯一约束（#3300）后同一用例建多家组织不能共用 NZBN：夹具每次
// 调用生成不同的 13 位 NZBN（计数器拼前缀）。常量 NZBN 只留给直接
// 断言格式与「已被注册」路径的用例。
let registerOrgNzbnCounter = 0;

/** 注册一个 Organization，返回 { 创建者, 组织 }。 */
async function registerOrg(owner: User, name = "Test Property Ltd") {
  const organization = await orgs.register(owner, {
    name,
    nzbn: `12345678${String(90001 + (registerOrgNzbnCounter++ % 9999)).slice(0, 5)}`,
  });
  return { owner, organization };
}

/** requester(1) 注册 Organization 的共用前置。 */
async function ownerWithOrg() {
  return registerOrg(await requester(1));
}

describe("isValidNzbn / isValidGstNumber（格式边界）", () => {
  it("NZBN：13 位数字合法；12 / 14 位、夹字母、前后空白都不合法", () => {
    expect(isValidNzbn("1234567890123")).toBe(true);
    expect(isValidNzbn("123456789012")).toBe(false);
    expect(isValidNzbn("12345678901234")).toBe(false);
    expect(isValidNzbn("123456789012a")).toBe(false);
    expect(isValidNzbn(" 1234567890123 ")).toBe(false);
  });

  it("GST 号：8 / 9 位数字合法；7 / 10 位、夹字母、前后空白都不合法", () => {
    expect(isValidGstNumber("12345678")).toBe(true);
    expect(isValidGstNumber("123456789")).toBe(true);
    expect(isValidGstNumber("1234567")).toBe(false);
    expect(isValidGstNumber("1234567890")).toBe(false);
    expect(isValidGstNumber("1234567a")).toBe(false);
    expect(isValidGstNumber(" 12345678 ")).toBe(false);
  });
});

describe("register", () => {
  it("注册成功：创建者自动成为该 Organization 的管理员，字段原样读回", async () => {
    const owner = await requester(1);
    const organization = await orgs.register(owner, {
      name: "Test Property Ltd",
      nzbn: NZBN,
    });
    expect(organization.name).toBe("Test Property Ltd");
    expect(organization.nzbn).toBe(NZBN);
    expect("gstNumber" in organization).toBe(false);
    expect(organization.createdAt).toEqual(NOW);
    expect(await repo.getOrganization(organization.id)).toEqual(organization);

    expect(await orgs.isMember(organization.id, owner.id)).toBe(true);
    expect(await repo.getOrganizationMember(organization.id, owner.id)).toEqual({
      orgId: organization.id,
      userId: owner.id,
      role: "admin",
    });
  });

  it("带 GST 号注册：读回带 gstNumber", async () => {
    const owner = await requester(1);
    const organization = await orgs.register(owner, {
      name: "Test Property Ltd",
      nzbn: NZBN,
      gstNumber: "123456789",
    });
    expect(organization.gstNumber).toBe("123456789");
    expect(await repo.getOrganization(organization.id)).toEqual(organization);
  });

  it("非 requester（worker / operator）不能注册", async () => {
    const worker = await repo.createUser({ phone: "+64210000001", role: "worker" });
    const operator = await repo.createUser({ phone: "+64210000002", role: "operator" });
    for (const actor of [worker, operator]) {
      await expect(
        orgs.register(actor, { name: "X Ltd", nzbn: NZBN }),
      ).rejects.toBeInstanceOf(RequesterRoleRequiredError);
    }
  });

  it("NZBN 不是 13 位数字时拒绝：校验发生在写库前，随后的合法注册照常成功", async () => {
    const owner = await requester(1);
    for (const nzbn of ["123456789012", "12345678901234", "123456789012a", ""]) {
      await expect(
        orgs.register(owner, { name: "X Ltd", nzbn }),
      ).rejects.toBeInstanceOf(OrganizationValidationError);
    }
    // 校验失败不产生副作用：同一创建者随后能正常注册。
    const organization = await orgs.register(owner, { name: "X Ltd", nzbn: NZBN });
    expect(await repo.getOrganizationMember(organization.id, owner.id)).toEqual({
      orgId: organization.id,
      userId: owner.id,
      role: "admin",
    });
  });

  it("GST 号给了但不是 8–9 位数字时拒绝（含空串）", async () => {
    const owner = await requester(1);
    for (const gstNumber of ["1234567", "1234567890", "1234567a", ""]) {
      await expect(
        orgs.register(owner, { name: "X Ltd", nzbn: NZBN, gstNumber }),
      ).rejects.toBeInstanceOf(OrganizationValidationError);
    }
    expect(await orgs.isMember((await registerOrg(owner)).organization.id, owner.id)).toBe(true);
  });

  it("name 非法（非字符串、空串、超长、控制字符）时拒绝", async () => {
    const owner = await requester(1);
    const bad: unknown[] = [
      null,
      42,
      "",
      "   ",
      "a".repeat(201),
      "Bad\u0000Name",
      "Bad\tName",
    ];
    for (const name of bad) {
      await expect(
        orgs.register(owner, { name, nzbn: NZBN }),
      ).rejects.toBeInstanceOf(OrganizationValidationError);
    }
    // 合法长度边界：200 字符可以。
    await expect(
      orgs.register(owner, { name: "a".repeat(200), nzbn: NZBN }),
    ).resolves.toBeDefined();
  });
  it("name 含 C1 / 双向 / 零宽 / 单独代理字符时拒绝：不落库，随后的合法注册照常成功", async () => {
    const owner = await requester(1);
    const bad = [
      "\u0085A", // C1 控制字符（NEL）
      "A\u009F", // C1 区间上端
      "A\u202EB", // 双向覆盖（RLO）
      "\u2066A\u2069", // 双向 isolate（LRI / PDI）
      "A\u200EB", // 双向标记（LRM）
      "A\u200BB", // 零宽空格
      "\uFEFFAcme", // 开头 BOM：trim 会去掉，必须查 trim 之前的原串
      "a\uD800b", // 单独高代理
      "\uDC00", // 单独低代理
    ];
    for (const name of bad) {
      await expect(
        orgs.register(owner, { name, nzbn: NZBN }),
      ).rejects.toBeInstanceOf(OrganizationValidationError);
    }
    // 校验失败不落库、无副作用：同一创建者随后的合法注册照常成功。
    const organization = await orgs.register(owner, { name: "Acme Ltd", nzbn: NZBN });
    expect(await repo.getOrganizationMember(organization.id, owner.id)).toEqual({
      orgId: organization.id,
      userId: owner.id,
      role: "admin",
    });
  });

  // #310（#308 评审事项）：名称多拦一层不可见格式字符（软连字符、不可
  // 见算符、谚文填充、行 / 段分隔符）——与文本字段（app/core/text-fields.ts）
  // 对齐同一份共享常量（app/core/invisible-chars.ts），但名称没有「夹在
  // 中间放行」的例外：中间的 ZWJ 也拒绝（发布表单对 emoji ZWJ 序列放行）。
  it("name 含不可见格式字符或夹在中间的零宽连接符时拒绝（#310）：不落库", async () => {
    const owner = await requester(1);
    const bad = [
      "ab\u00ADcd", // 软连字符 U+00AD
      "a\u2061b", // 不可见数学算符 U+2061
      "a\u115Fb", // 初声填充 U+115F
      "a\u2028b", // 行分隔符 U+2028
      "a\u200Db", // 中间的 ZWJ（发布表单放行，名称不放行）
    ];
    for (const name of bad) {
      await expect(
        orgs.register(owner, { name, nzbn: NZBN }),
      ).rejects.toBeInstanceOf(OrganizationValidationError);
    }
  });

  it("name 是正常非 ASCII（毛利语长音、中文、成对代理的 emoji）时注册成功并原样读回", async () => {
    const owner = await requester(1);
    const names = ["Māori Builders Ltd", "新西兰建筑有限公司", "Kiwi 🥝 Builders"];
    let nonAsciiNzbn = 0;
    for (const name of names) {
      // 同一 NZBN 已被注册（#3300）：一次注册一家，NZBN 各不同。
      const organization = await orgs.register(owner, {
        name,
        nzbn: `12345678${String(80001 + nonAsciiNzbn++).slice(0, 5)}`,
      });
      expect(organization.name).toBe(name);
      expect(await repo.getOrganization(organization.id)).toEqual(organization);
    }
  });
});

describe("addMember", () => {
  it("管理员按手机号把已注册的 requester 加为 Member：直接加入，isMember 立即为 true", async () => {
    const { owner, organization } = await ownerWithOrg();
    const colleague = await requester(2);
    const member = await orgs.addMember(owner, organization.id, "+64210000002");
    expect(member).toEqual({
      orgId: organization.id,
      userId: colleague.id,
      role: "member",
    });
    expect(await orgs.isMember(organization.id, colleague.id)).toBe(true);
  });

  it("手机号未注册或归一化失败时拒绝；错误信息不含手机号", async () => {
    const { owner, organization } = await ownerWithOrg();
    const unregistered = "+64219999999";
    const error = await orgs
      .addMember(owner, organization.id, unregistered)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PhoneNotRegisteredError);
    expect((error as Error).message).not.toContain(unregistered);
    expect((error as Error).message).not.toContain("999");

    // 本地格式归一化后能查到已注册用户：requester(2) 已建，直接加入。
    const colleague = await requester(2);
    await expect(
      orgs.addMember(owner, organization.id, "021 000 0002"),
    ).resolves.toBeDefined();
    expect(await orgs.isMember(organization.id, colleague.id)).toBe(true);

    // 归一化失败的输入与查不到用户同一个错误（不区分原因，避免侧信道）。
    for (const raw of ["not-a-phone", "\u0000", "", "tel:+64", 42, null]) {
      const rejected = await orgs
        .addMember(owner, organization.id, raw)
        .catch((e: unknown) => e);
      expect(rejected).toBeInstanceOf(PhoneNotRegisteredError);
      expect((rejected as Error).message).not.toContain("021");
    }
  });

  it("对应用户不是 requester（worker / operator）时拒绝，错误信息不含手机号", async () => {
    const { owner, organization } = await ownerWithOrg();
    const worker = await repo.createUser({ phone: "+64210000003", role: "worker" });
    const operator = await repo.createUser({ phone: "+64210000004", role: "operator" });
    for (const phone of ["+64210000003", "+64210000004"]) {
      const error = await orgs
        .addMember(owner, organization.id, phone)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RequesterRoleRequiredError);
      expect((error as Error).message).not.toContain(phone);
    }
    expect(await repo.getOrganizationMember(organization.id, worker.id)).toBeUndefined();
  });

  it("操作者不是该 Organization 的管理员时拒绝（普通 Member、无关用户、别的 org 的管理员）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");

    const outsider = await requester(3);
    const otherAdmin = await requester(4);
    const otherOrg = await registerOrg(otherAdmin, "Other Ltd");

    const target = await requester(5);
    for (const actor of [member, outsider, otherAdmin]) {
      await expect(
        orgs.addMember(actor, organization.id, "+64210000005"),
      ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
    }
    expect(await orgs.isMember(organization.id, target.id)).toBe(false);
    expect(otherOrg.organization.id).not.toBe(organization.id);
  });

  it("重复加同一用户抛 OrganizationMemberExistsError", async () => {
    const { owner, organization } = await ownerWithOrg();
    await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");
    await expect(
      orgs.addMember(owner, organization.id, "+64210000002"),
    ).rejects.toBeInstanceOf(OrganizationMemberExistsError);
  });
});

describe("listMembers（#2179）", () => {
  it("管理员读到全部成员（按加入顺序），行带组织角色与用户身份（手机号、显示名）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const colleague = await requester(2);
    await repo.updateUserDisplayName(colleague.id, "Collegate Ltd 的同事");
    await orgs.addMember(owner, organization.id, "+64210000002");

    const rows = await orgs.listMembers(owner, organization.id);
    expect(rows.map(({ member }) => [member.userId, member.role])).toEqual([
      [owner.id, "admin"],
      [colleague.id, "member"],
    ]);
    expect(rows[0].user.phone).toBe("+64210000001");
    expect(rows[0].user.displayName).toBeUndefined();
    expect(rows[1].user.phone).toBe("+64210000002");
    expect(rows[1].user.displayName).toBe("Collegate Ltd 的同事");
  });

  it("普通 Member、非成员、别的 org 的管理员、不存在的 org 都拒绝，成员行一次都不读", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");
    const otherAdmin = await requester(3);
    await registerOrg(otherAdmin, "Other Ltd");

    const listSpy = vi.spyOn(repo, "listOrganizationMembers");
    for (const [actor, org] of [
      [member, organization],
      [otherAdmin, organization],
      [owner, { id: "00000000-0000-4000-8000-000000000000" }],
    ] as const) {
      await expect(orgs.listMembers(actor, org.id)).rejects.toBeInstanceOf(
        OrganizationAdminRequiredError,
      );
    }
    expect(listSpy).not.toHaveBeenCalled();
    // 管理员本人照常读到（上面的拒绝没有影响正常路径）。
    expect((await orgs.listMembers(owner, organization.id)).length).toBe(2);
  });

  it("身份一次批量取回：查库次数固定，不随成员数增长", async () => {
    const { owner, organization } = await ownerWithOrg();
    for (const n of [2, 3, 4]) {
      await requester(n);
      await orgs.addMember(owner, organization.id, `+6421000000${n}`);
    }
    const listSpy = vi.spyOn(repo, "listOrganizationMembers");
    const usersSpy = vi.spyOn(repo, "getUsersByIds");
    try {
      const rows = await orgs.listMembers(owner, organization.id);
      expect(rows).toHaveLength(4);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(usersSpy).toHaveBeenCalledTimes(1);
      expect(usersSpy.mock.calls[0]?.[0]).toHaveLength(4);
    } finally {
      listSpy.mockRestore();
      usersSpy.mockRestore();
    }
  });
});

describe("listWorkerMarks（#3918，#3711 拆 1）", () => {
  /** 一个 Worker 账号（手机号每次唯一）。 */
  function worker(n: number): Promise<User> {
    return repo.createUser({
      phone: `+6422${String(n).padStart(7, "0")}`,
      role: "worker",
    });
  }

  /** 在指定时刻执行 fn：标记时间由仓库取 new Date()，拨钟才能造出先后。 */
  async function at<T>(moment: string, fn: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(moment));
    try {
      return await fn();
    } finally {
      vi.useRealTimers();
    }
  }

  /**
   * 直接入库的一张 Job（不走 marketplace：这里只测列表规则）：ownerId 是
   * 所属方（Organization 的 id，或个人的 userId），企业单再带 publishedBy。
   */
  function newJob(ownerId: string, title: string, publishedBy?: string): NewJob {
    return {
      requesterId: ownerId,
      title,
      description: { text: title, lang: "en" },
      price: 10_000,
      timeWindow: { start: NOW, end: NOW },
      status: "open",
      publishedAt: NOW,
      ...(publishedBy === undefined ? {} : { publishedBy }),
    };
  }

  /** ownerId 名下、已被 workerId Grab（未放弃）的一张 Job。 */
  async function grabbedJob(
    ownerId: string,
    title: string,
    workerId: string,
    publishedBy?: string,
  ) {
    const job = await repo.saveJob(newJob(ownerId, title, publishedBy));
    await repo.claimJob(job.id, workerId, new Date("2026-12-01T10:00:00.000Z"));
    return job;
  }

  /**
   * 共用前置：管理员 owner 的 Organization，普通 Member member（显示名
   * 「阿明」）已被加入；worker1 是一个 Worker 账号，Grab 过 member 以
   * Organization 名义发布的 jobByMember。
   */
  async function seedOrgWithMemberAndWorker() {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await repo.updateUserDisplayName(member.id, "阿明");
    await orgs.addMember(owner, organization.id, "+64210000002");
    const worker1 = await worker(1);
    const jobByMember = await grabbedJob(
      organization.id,
      "Move a fridge",
      worker1.id,
      member.id,
    );
    return { owner, organization, member, worker1, jobByMember };
  }

  it("管理员读到企业名下全部标记，按标记时间倒序；行带类型、标记人显示名、标记时间与认人的企业单，不含 workerId", async () => {
    const { owner, organization, member, worker1, jobByMember } =
      await seedOrgWithMemberAndWorker();
    const worker2 = await worker(2);
    const jobByOwner = await grabbedJob(
      organization.id,
      "Clean the garage",
      worker2.id,
      owner.id,
    );
    // 先收藏后拉黑：拉黑那条在前。
    await at("2026-12-05T09:00:00.000Z", () =>
      repo.setRequesterMark(organization.id, worker2.id, "favorite", owner.id),
    );
    await at("2026-12-06T09:00:00.000Z", () =>
      repo.setRequesterMark(organization.id, worker1.id, "block", member.id),
    );

    const rows = await orgs.listWorkerMarks(owner, organization.id);

    expect(rows).toEqual([
      {
        kind: "block",
        createdAt: new Date("2026-12-06T09:00:00.000Z"),
        markedByUser: { displayName: "阿明" },
        jobId: jobByMember.id,
        jobTitle: "Move a fridge",
      },
      {
        kind: "favorite",
        createdAt: new Date("2026-12-05T09:00:00.000Z"),
        // 管理员查得到，但没设显示名（页面回落到「未设置名称」）。
        markedByUser: { displayName: undefined },
        jobId: jobByOwner.id,
        jobTitle: "Clean the garage",
      },
    ]);
    // 行里没有 workerId 这个键（ADR 0013：不下发给页面）。
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([
        "createdAt",
        "jobId",
        "jobTitle",
        "kind",
        "markedByUser",
      ]);
    }
  });

  it("同一时刻的标记按 workerId 升序打平（仓库 listRequesterMarks 的顺序），与写入先后无关", async () => {
    const { owner, organization, member, worker1 } =
      await seedOrgWithMemberAndWorker();
    const worker2 = await worker(2);
    await grabbedJob(organization.id, "Second job", worker2.id, member.id);
    // 同一时刻写入，故意倒着写（workerId 大的先写）。
    const [earlier, later] =
      worker1.id < worker2.id ? [worker1, worker2] : [worker2, worker1];

    await at("2026-12-06T09:00:00.000Z", async () => {
      await repo.setRequesterMark(organization.id, later.id, "block", member.id);
      await repo.setRequesterMark(organization.id, earlier.id, "block", member.id);
    });

    const rows = await orgs.listWorkerMarks(owner, organization.id);
    const titleOf = new Map([
      [worker1.id, "Move a fridge"],
      [worker2.id, "Second job"],
    ]);
    expect(titleOf.size).toBe(2);
    expect(rows.map((row) => row.jobTitle)).toEqual([
      titleOf.get(earlier.id),
      titleOf.get(later.id),
    ]);
  });

  it("标记人被移出企业后，他做的企业标记仍然列出，标记人照常带出", async () => {
    const { owner, organization, member, worker1, jobByMember } =
      await seedOrgWithMemberAndWorker();
    await repo.setRequesterMark(organization.id, worker1.id, "block", member.id);

    await orgs.removeMember(owner, organization.id, member.id);
    expect(await orgs.isMember(organization.id, member.id)).toBe(false);

    const rows = await orgs.listWorkerMarks(owner, organization.id);
    expect(rows).toEqual([
      {
        kind: "block",
        createdAt: expect.any(Date),
        markedByUser: { displayName: "阿明" },
        jobId: jobByMember.id,
        jobTitle: "Move a fridge",
      },
    ]);
  });

  it("个人名义的标记（ownerId 是成员本人）不出现在企业的列表里", async () => {
    const { owner, organization, member, worker1, jobByMember } =
      await seedOrgWithMemberAndWorker();
    // 成员在自己的个人单上也标了同一位 Worker：那一条归个人，不进企业列表。
    await grabbedJob(member.id, "Personal move", worker1.id);
    await repo.setRequesterMark(member.id, worker1.id, "favorite", member.id);
    await repo.setRequesterMark(organization.id, worker1.id, "block", member.id);

    const rows = await orgs.listWorkerMarks(owner, organization.id);

    expect(rows).toHaveLength(1);
    // 企业名下那条认人的是企业单，不是他的个人单。
    expect(rows[0]).toMatchObject({
      kind: "block",
      jobId: jobByMember.id,
      jobTitle: "Move a fridge",
    });
  });

  it("认不出人的行（这位 Worker 在本企业没有未放弃的 Job）：jobId / jobTitle 为 null，其余字段照常", async () => {
    const { owner, organization, member, worker1, jobByMember } =
      await seedOrgWithMemberAndWorker();
    // 这位 Worker 只在别的 Organization 名下接过单：不能拿来认人。
    const otherOwner = await requester(3);
    const { organization: otherOrg } = await registerOrg(otherOwner, "Other Ltd");
    const stranger = await worker(2);
    await grabbedJob(otherOrg.id, "Elsewhere", stranger.id, otherOwner.id);
    await repo.setRequesterMark(organization.id, stranger.id, "block", member.id);
    await repo.setRequesterMark(organization.id, worker1.id, "favorite", member.id);

    const rows = await orgs.listWorkerMarks(owner, organization.id);

    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.jobId !== null)).toEqual([
      {
        kind: "favorite",
        createdAt: expect.any(Date),
        markedByUser: { displayName: "阿明" },
        jobId: jobByMember.id,
        jobTitle: "Move a fridge",
      },
    ]);
    expect(rows.filter((row) => row.jobId === null)).toEqual([
      {
        kind: "block",
        createdAt: expect.any(Date),
        markedByUser: { displayName: "阿明" },
        jobId: null,
        jobTitle: null,
      },
    ]);
  });

  it("标记人查不到（markedBy 为空或对应用户不存在）时 markedByUser 为 null、不报错", async () => {
    const { owner, organization, member } = await seedOrgWithMemberAndWorker();
    const worker2 = await worker(2);
    const worker3 = await worker(3);
    // #3708 之前写入的旧行：标记人为空。
    await repo.setRequesterMark(organization.id, member.id, "favorite", member.id);
    await repo.setRequesterMark(organization.id, worker2.id, "block", null);
    // 标记人的账号已不存在：仓库查不到，不当成错误。
    await repo.setRequesterMark(
      organization.id,
      worker3.id,
      "block",
      "00000000-0000-4000-8000-00000000dead",
    );

    const rows = await orgs.listWorkerMarks(owner, organization.id);

    // 先断言三条都在（下面的否定断言才不是空过）。
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.kind === "block")).toEqual([
      expect.objectContaining({ markedByUser: null }),
      expect.objectContaining({ markedByUser: null }),
    ]);
    expect(rows.filter((row) => row.kind === "favorite")).toEqual([
      expect.objectContaining({ markedByUser: { displayName: "阿明" } }),
    ]);
  });

  it("普通 Member、非成员、别的 org 的管理员、不存在的 org 都拒绝，标记一次都不读", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");
    const outsider = await requester(3);
    const otherAdmin = await requester(4);
    await registerOrg(otherAdmin, "Other Ltd");

    const marksSpy = vi.spyOn(repo, "listRequesterMarks");
    try {
      for (const [actor, org] of [
        [member, organization],
        [outsider, organization],
        [otherAdmin, organization],
        [owner, { id: "00000000-0000-4000-8000-000000000000" }],
      ] as const) {
        await expect(orgs.listWorkerMarks(actor, org.id)).rejects.toBeInstanceOf(
          OrganizationAdminRequiredError,
        );
      }
      expect(marksSpy).not.toHaveBeenCalled();
    } finally {
      marksSpy.mockRestore();
    }
  });

  it("查库次数固定：门禁、标记、标记人、认人的 Job 各一次，0、2、5 条标记时相同", async () => {
    const { owner, organization, member, worker1 } =
      await seedOrgWithMemberAndWorker();
    const methodNames = [
      "getOrganizationMember",
      "listRequesterMarks",
      "getUsersByIds",
      "listLatestJobsForWorkers",
    ] as const;
    /** 第 n 条标记的标记人：成员、空（旧行）、管理员本人、成员（重复）轮着来。 */
    const markerOf = (n: number): string | null =>
      [member.id, null, owner.id, member.id][(n - 1) % 4];
    /** 把标记补到 total 条：第 1 条打在 worker1 上，之后每条换一位 Worker。 */
    async function seedMarksUpTo(total: number) {
      let n = (await repo.listRequesterMarks(organization.id)).length;
      while (n < total) {
        n += 1;
        const marked = n === 1 ? worker1 : await worker(n);
        await repo.setRequesterMark(
          organization.id,
          marked.id,
          "favorite",
          markerOf(n),
        );
      }
    }

    for (const [total, expectedMarkerIds] of [
      [0, []],
      [2, [member.id]],
      [5, [member.id, owner.id]],
    ] as const) {
      await seedMarksUpTo(total);
      const spies = methodNames.map((name) => vi.spyOn(repo, name));
      try {
        const rows = await orgs.listWorkerMarks(owner, organization.id);
        expect(rows).toHaveLength(total);
        for (const spy of spies) {
          expect(spy, spy.getMockName()).toHaveBeenCalledTimes(1);
        }
        // 标记人一次批量取回：id 去重、去空。
        expect([...(spies[2].mock.calls[0]?.[0] ?? [])].sort()).toEqual(
          [...expectedMarkerIds].sort(),
        );
        // 认人的查询按企业走（requester_id = orgId，全体成员发布的单都
        // 算）：只传 (orgId, workerIds)，不带 orgIds——带了就只剩本人发布
        // 的单，别的成员的单认不出人。
        const [ownerArg, workerIdsArg, orgIdsArg] = spies[3].mock.calls[0] ?? [];
        expect(ownerArg).toBe(organization.id);
        expect(new Set(workerIdsArg).size).toBe(total);
        expect(orgIdsArg).toBeUndefined();
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    }
  });
});

describe("removeMember", () => {
  it("管理员移除 Member（含其他管理员）后，实时查询立即返回「不是 Member」", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    const otherAdmin = await requester(3);
    await orgs.addMember(owner, organization.id, "+64210000002");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: otherAdmin.id,
      role: "admin",
    });

    // 管理员可以移除其他管理员，也可以移除普通 Member。
    await orgs.removeMember(owner, organization.id, otherAdmin.id);
    expect(await orgs.isMember(organization.id, otherAdmin.id)).toBe(false);
    expect(
      await repo.getOrganizationMember(organization.id, otherAdmin.id),
    ).toBeUndefined();

    await orgs.removeMember(owner, organization.id, member.id);
    expect(await orgs.isMember(organization.id, member.id)).toBe(false);

    // 创建者自己是最后一个管理员：移不掉。
    await expect(
      orgs.removeMember(owner, organization.id, owner.id),
    ).rejects.toBeInstanceOf(LastOrganizationAdminError);
  });

  it("不能移除最后一个管理员：被拒后成员关系原样保留", async () => {
    const { owner, organization } = await ownerWithOrg();
    await expect(
      orgs.removeMember(owner, organization.id, owner.id),
    ).rejects.toBeInstanceOf(LastOrganizationAdminError);
    expect(await repo.getOrganizationMember(organization.id, owner.id)).toEqual({
      orgId: organization.id,
      userId: owner.id,
      role: "admin",
    });
  });

  it("操作者不是管理员时拒绝", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");
    await expect(
      orgs.removeMember(member, organization.id, owner.id),
    ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
    expect(await orgs.isMember(organization.id, owner.id)).toBe(true);
  });

  it("移除不是 Member 的用户抛错", async () => {
    const { owner, organization } = await ownerWithOrg();
    const outsider = await requester(2);
    await expect(
      orgs.removeMember(owner, organization.id, outsider.id),
    ).rejects.toBeInstanceOf(OrganizationMemberNotFoundError);
  });
});

describe("setMemberPaymentLimit / revokeMemberPaymentLimit（#865，ADR 0010）", () => {
  it("管理员授权 → getOrganizationMember 读到上限；改上限是新值；撤销后键消失（AC3）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");

    await expect(
      orgs.setMemberPaymentLimit(owner, organization.id, member.id, "500000"),
    ).resolves.toBeUndefined();
    expect(
      await repo.getOrganizationMember(organization.id, member.id),
    ).toEqual({
      orgId: organization.id,
      userId: member.id,
      role: "member",
      paymentLimitCents: 500_000,
    });

    // 改上限：直接覆盖为新值。
    await orgs.setMemberPaymentLimit(owner, organization.id, member.id, "600000");
    expect(
      await repo.getOrganizationMember(organization.id, member.id),
    ).toEqual({
      orgId: organization.id,
      userId: member.id,
      role: "member",
      paymentLimitCents: 600_000,
    });

    // 撤销：键不存在（不是值为 undefined 的键）。
    await expect(
      orgs.revokeMemberPaymentLimit(owner, organization.id, member.id),
    ).resolves.toBeUndefined();
    const revoked = await repo.getOrganizationMember(organization.id, member.id);
    expect(revoked).toBeDefined();
    expect("paymentLimitCents" in revoked!).toBe(false);
  });

  it("操作者不是该 Organization 的管理员时拒绝（普通 Member、无关用户、别的 org 的管理员），什么都不写；非管理员拿非法值也是 403，不暴露校验细节", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");

    const outsider = await requester(3);
    const otherAdmin = await requester(4);
    await registerOrg(otherAdmin, "Other Ltd");
    const target = await requester(5);
    await orgs.addMember(owner, organization.id, "+64210000005");
    // 目标先有一个上限：被拒的设置 / 撤销若「先写后抛」，原值就会变
    //（#999 验收补：原先目标没有上限，撤销被拒测不出写入）。
    await orgs.setMemberPaymentLimit(
      owner,
      organization.id,
      target.id,
      "70000",
    );

    for (const actor of [member, outsider, otherAdmin]) {
      await expect(
        orgs.setMemberPaymentLimit(actor, organization.id, target.id, "50000"),
      ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
      await expect(
        orgs.revokeMemberPaymentLimit(actor, organization.id, target.id),
      ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
    }
    // 没有任何写入：目标的上限仍是原值。
    const targetMember = await repo.getOrganizationMember(
      organization.id,
      target.id,
    );
    expect(targetMember?.paymentLimitCents).toBe(70_000);

    // 权限检查在最前：非管理员拿非法值只能得到 403（不暴露校验细节）。
    await expect(
      orgs.setMemberPaymentLimit(member, organization.id, target.id, 42),
    ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
    await expect(
      orgs.setMemberPaymentLimit(member, organization.id, target.id, "1.5"),
    ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
  });

  it("目标不是该 Organization 的成员时抛 OrganizationMemberNotFoundError（404）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const outsider = await requester(2);
    await expect(
      orgs.setMemberPaymentLimit(owner, organization.id, outsider.id, "50000"),
    ).rejects.toBeInstanceOf(OrganizationMemberNotFoundError);
    await expect(
      orgs.revokeMemberPaymentLimit(owner, organization.id, outsider.id),
    ).rejects.toBeInstanceOf(OrganizationMemberNotFoundError);
    // 被拒的调用不产生任何成员行。
    expect(
      await repo.getOrganizationMember(organization.id, outsider.id),
    ).toBeUndefined();
  });

  it("目标是管理员（本人 / 其他管理员）时 400、不写：管理员不受上限约束（#865 的决定 A）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const otherAdmin = await requester(2);
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: otherAdmin.id,
      role: "admin",
    });

    await expect(
      orgs.setMemberPaymentLimit(owner, organization.id, owner.id, "50000"),
    ).rejects.toBeInstanceOf(OrganizationValidationError);
    await expect(
      orgs.setMemberPaymentLimit(owner, organization.id, otherAdmin.id, "50000"),
    ).rejects.toBeInstanceOf(OrganizationValidationError);
    await expect(
      orgs.revokeMemberPaymentLimit(owner, organization.id, otherAdmin.id),
    ).rejects.toBeInstanceOf(OrganizationValidationError);

    // 两位管理员的成员记录都原样：没有上限键。
    expect(await repo.getOrganizationMember(organization.id, owner.id)).toEqual({
      orgId: organization.id,
      userId: owner.id,
      role: "admin",
    });
    expect(
      await repo.getOrganizationMember(organization.id, otherAdmin.id),
    ).toEqual({
      orgId: organization.id,
      userId: otherAdmin.id,
      role: "admin",
    });
  });

  it("上限非法时抛 OrganizationValidationError、原值不变（先校验后写入，不产生副作用）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");
    await orgs.setMemberPaymentLimit(owner, organization.id, member.id, "500000");

    const bad: unknown[] = [
      "0",
      "-1",
      "1.5",
      "1e3",
      "0100",
      " 100",
      String(MAX_PAYMENT_LIMIT_CENTS + 1),
      "1000000000000",
      42,
      0,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      ["500000"],
    ];
    for (const raw of bad) {
      await expect(
        orgs.setMemberPaymentLimit(owner, organization.id, member.id, raw),
      ).rejects.toBeInstanceOf(OrganizationValidationError);
    }
    // 非法输入没有触发任何写入：原值不变。
    expect(
      await repo.getOrganizationMember(organization.id, member.id),
    ).toEqual({
      orgId: organization.id,
      userId: member.id,
      role: "member",
      paymentLimitCents: 500_000,
    });

    // 从未授权的 Member 上首次设非法值：键仍然不存在。
    const fresh = await requester(3);
    await orgs.addMember(owner, organization.id, "+64210000003");
    await expect(
      orgs.setMemberPaymentLimit(owner, organization.id, fresh.id, "0"),
    ).rejects.toBeInstanceOf(OrganizationValidationError);
    const freshMember = await repo.getOrganizationMember(
      organization.id,
      fresh.id,
    );
    expect("paymentLimitCents" in freshMember!).toBe(false);
  });

  it("移除 Member 后再加回，授权随之失效（未授权，无 paymentLimitCents 键）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");
    await orgs.setMemberPaymentLimit(owner, organization.id, member.id, "50000");

    await orgs.removeMember(owner, organization.id, member.id);
    await orgs.addMember(owner, organization.id, "+64210000002");
    const readded = await repo.getOrganizationMember(organization.id, member.id);
    expect(readded).toEqual({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    expect("paymentLimitCents" in readded!).toBe(false);
  });

  it("读到成员行之后目标被并发移除（仓库写入返回 false）：设置和撤销都抛 OrganizationMemberNotFoundError（404）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");
    // 模拟门面读完成员行后、写入前，目标已被另一个请求移除：仓库条件
    // 更新匹配 0 行（#999 验收补：此前删掉 !written 分支测试照过）。
    const racingRepo: Repository = Object.create(repo, {
      setOrganizationMemberPaymentLimit: { value: async () => false },
    });
    const racingOrgs = createOrganizations({
      repo: racingRepo,
      clock: new FakeClock(NOW),
      payments: new FakePaymentGateway(),
    });
    await expect(
      racingOrgs.setMemberPaymentLimit(
        owner,
        organization.id,
        member.id,
        "50000",
      ),
    ).rejects.toBeInstanceOf(OrganizationMemberNotFoundError);
    await expect(
      racingOrgs.revokeMemberPaymentLimit(owner, organization.id, member.id),
    ).rejects.toBeInstanceOf(OrganizationMemberNotFoundError);
  });
});

describe("startPaymentMethodSetup / getPaymentMethodSummary（#1242，ADR 0010）", () => {
  it("管理员发起绑定：建 Customer 并条件写落库，返回 clientSecret；再发起（含第二个管理员）复用同一个 Customer", async () => {
    const { owner, organization } = await ownerWithOrg();
    // 第二个管理员（只能经仓库直接建：core 的 addMember 只加普通 Member）。
    const coAdmin = await requester(2);
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: coAdmin.id,
      role: "admin",
    });

    const first = await orgs.startPaymentMethodSetup(owner, organization.id);
    // 返回值只有 clientSecret：Customer id、SetupIntent id 都不下发
    // （结构兼容下多带属性 tsc 不报错，只能靠这里锁形状）。
    expect(first).toEqual({
      clientSecret: expect.stringMatching(/^seti_fake_/),
    });
    expect(gateway.customers.get([...gateway.customers.keys()][0])).toBe(
      organization.id,
    );
    expect(
      await repo.getOrganizationStripeCustomerId(organization.id),
    ).toBeDefined();

    // 第二个管理员发起不再建 Customer：SetupIntent 新建一个，仍挂在
    // 同一个 Customer 上。
    const second = await orgs.startPaymentMethodSetup(coAdmin, organization.id);
    expect(gateway.customers.size).toBe(1);
    expect(gateway.setupIntents.size).toBe(2);
    expect(second.clientSecret).not.toBe(first.clientSecret);
    for (const intent of gateway.setupIntents.values()) {
      expect(intent.customerId).toBe(
        await repo.getOrganizationStripeCustomerId(organization.id),
      );
    }
  });

  it("Member、非成员、不存在的 org 抛 OrganizationAdminRequiredError，网关一次都没被调用（customers / setupIntents 都是空）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await orgs.addMember(owner, organization.id, "+64210000002");
    const outsider = await requester(3);
    const unknownOrgId = "00000000-0000-0000-0000-000000000000";
    // 别家 Organization 的管理员：是管理员，但不是本 org 的。
    const { owner: otherAdmin } = await registerOrg(
      await requester(4),
      "Other Ltd",
    );

    for (const [actor, orgId] of [
      [member, organization.id],
      [outsider, organization.id],
      [otherAdmin, organization.id],
      [owner, unknownOrgId],
    ] as const) {
      await expect(
        orgs.startPaymentMethodSetup(actor, orgId),
      ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
      await expect(
        orgs.getPaymentMethodSummary(actor, orgId),
      ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
    }
    expect(gateway.customers.size).toBe(0);
    expect(gateway.setupIntents.size).toBe(0);
    // 没走到网关，也没有落任何 Customer。
    expect(
      await repo.getOrganizationStripeCustomerId(organization.id),
    ).toBeUndefined();
  });

  it("并发：条件写失败（别的管理员先写了）时重读已存的 Customer，SetupIntent 挂在已存 Customer 上", async () => {
    const { owner, organization } = await ownerWithOrg();
    // 并发的另一个请求已经建好 Customer 并落库（网关侧也要有：Fake 的
    // createSetupIntent 查不到 customerId 会抛）。
    const raced = await gateway.createCustomer({
      organizationId: organization.id,
    });
    await repo.setOrganizationStripeCustomer(organization.id, raced.customerId);

    // 模拟本请求的读—写—重读与并发交叠：第一次读到 undefined、条件写
    // 失败、重读才看到已存的 Customer。
    let reads = 0;
    const racingRepo: Repository = Object.create(repo, {
      setOrganizationStripeCustomer: { value: async () => false },
      getOrganizationStripeCustomerId: {
        value: async (orgId: string) => {
          reads += 1;
          return reads === 1
            ? undefined
            : repo.getOrganizationStripeCustomerId(orgId);
        },
      },
    });
    const racingOrgs = createOrganizations({
      repo: racingRepo,
      clock: new FakeClock(NOW),
      payments: gateway,
    });

    const result = await racingOrgs.startPaymentMethodSetup(
      owner,
      organization.id,
    );
    expect(result.clientSecret).toMatch(/^seti_fake_/);
    expect(reads).toBe(2);
    // SetupIntent 挂在已存（先写成功）的 Customer 上，库里的 Customer
    // 没被覆盖；本请求早先建的孤儿 Customer 留在网关侧（可接受）。
    expect([...gateway.setupIntents.values()][0].customerId).toBe(
      raced.customerId,
    );
    expect(await repo.getOrganizationStripeCustomerId(organization.id)).toBe(
      raced.customerId,
    );
    expect(gateway.customers.size).toBe(2);
    expect(gateway.setupIntents.size).toBe(1);
  });

  it("条件写失败且重读仍为 undefined（org 被并发删除）：抛 OrganizationAdminRequiredError，不建 SetupIntent", async () => {
    const { owner, organization } = await ownerWithOrg();
    const racingRepo: Repository = Object.create(repo, {
      setOrganizationStripeCustomer: { value: async () => false },
      getOrganizationStripeCustomerId: { value: async () => undefined },
    });
    const racingOrgs = createOrganizations({
      repo: racingRepo,
      clock: new FakeClock(NOW),
      payments: gateway,
    });
    await expect(
      racingOrgs.startPaymentMethodSetup(owner, organization.id),
    ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
    expect(gateway.setupIntents.size).toBe(0);
  });

  it("没绑定时 summary 返回 null；绑定后只返回网关给的 type / brand / last4 三个键", async () => {
    const { owner, organization } = await ownerWithOrg();
    await expect(
      orgs.getPaymentMethodSummary(owner, organization.id),
    ).resolves.toBeNull();

    await orgs.startPaymentMethodSetup(owner, organization.id);
    const intentId = [...gateway.setupIntents.keys()][0];
    await gateway.completeSetupIntent(intentId, {
      type: "card",
      brand: "visa",
      last4: "4242",
    });
    await repo.setOrganizationPaymentMethod(
      organization.id,
      gateway.setupIntents.get(intentId)!.paymentMethodId!,
      null,
    );

    const summary = await orgs.getPaymentMethodSummary(owner, organization.id);
    expect(summary).toEqual({ type: "card", brand: "visa", last4: "4242" });
    expect(Object.keys(summary!)).toEqual(["type", "brand", "last4"]);
  });

  it("nz_bank_account 没有品牌：summary 不带 brand 键", async () => {
    const { owner, organization } = await ownerWithOrg();
    await orgs.startPaymentMethodSetup(owner, organization.id);
    const intentId = [...gateway.setupIntents.keys()][0];
    await gateway.completeSetupIntent(intentId, {
      type: "nz_bank_account",
      last4: "0000",
    });
    await repo.setOrganizationPaymentMethod(
      organization.id,
      gateway.setupIntents.get(intentId)!.paymentMethodId!,
      null,
    );
    const summary = await orgs.getPaymentMethodSummary(owner, organization.id);
    expect(summary).toEqual({ type: "nz_bank_account", last4: "0000" });
    expect("brand" in summary!).toBe(false);
  });
});

describe("confirmPaymentMethodSetup / removePaymentMethod（#1243，ADR 0010）", () => {
  /**
   * 发起并完成一个 SetupIntent（模拟客户端在网关侧完成授权）：start →
   * completeSetupIntent（默认 visa 4242），返回 SetupIntent id 与挂上的
   * 付款方式 id。
   */
  async function completedSetup(
    actor: User,
    orgId: string,
    paymentMethod?: Parameters<FakePaymentGateway["completeSetupIntent"]>[1],
  ) {
    await orgs.startPaymentMethodSetup(actor, orgId);
    const intentId = [...gateway.setupIntents.keys()].at(-1)!;
    await gateway.completeSetupIntent(intentId, paymentMethod);
    return {
      intentId,
      paymentMethodId: gateway.setupIntents.get(intentId)!.paymentMethodId!,
    };
  }

  /** 建第二个管理员（core 的 addMember 只加普通 Member，只能经仓库建）。 */
  async function addCoAdmin(organizationId: string) {
    const coAdmin = await requester(2);
    await repo.addOrganizationMember({
      orgId: organizationId,
      userId: coAdmin.id,
      role: "admin",
    });
    return coAdmin;
  }

  /**
   * 模拟并发（#1318）：命令读旧值（repo.getOrganization）时，另一个
   * 管理员已经带着同一个旧值把 paymentMethodId 写了进去；命令拿到的
   * 仍是写之前读到的快照 stale。
   */
  function concurrentWriteBeforeRead(
    orgId: string,
    paymentMethodId: string | null,
    expectedPrevious: string | null,
    stale: Awaited<ReturnType<Repository["getOrganization"]>>,
  ) {
    vi.spyOn(repo, "getOrganization").mockImplementationOnce(async () => {
      await repo.setOrganizationPaymentMethod(
        orgId,
        paymentMethodId,
        expectedPrevious,
      );
      return stale;
    });
  }

  const attachedTo = (paymentMethodId: string) =>
    gateway.getPaymentMethodCustomerId(paymentMethodId);

  // #1243 审查：Stripe 的 SetupIntent 在付款方式解绑后仍是 succeeded。
  // 重放被替换掉的旧 SetupIntent 必须被拒，库里保持在用的付款方式，
  // 网关一次 detach 都不发。
  it("重放已被替换的旧 SetupIntent：拒绝，库仍是新的付款方式，不解绑任何付款方式", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(
      owner,
      organization.id,
      first.intentId,
    );
    const second = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(
      owner,
      organization.id,
      second.intentId,
    );
    expect(gateway.setupIntents.get(first.intentId)!.status).toBe("succeeded");
    const detach = vi.spyOn(gateway, "detachPaymentMethod");

    await expect(
      orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId),
    ).rejects.toBeInstanceOf(PaymentMethodSetupRejectedError);

    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod
        ?.paymentMethodId,
    ).toBe(second.paymentMethodId);
    expect(detach).not.toHaveBeenCalled();
  });

  it("解绑后重放原 SetupIntent：拒绝，仍是未绑定", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(
      owner,
      organization.id,
      first.intentId,
    );
    await orgs.removePaymentMethod(owner, organization.id);

    await expect(
      orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId),
    ).rejects.toBeInstanceOf(PaymentMethodSetupRejectedError);

    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toBeUndefined();
  });

  // #1243 审查（变异 M3 漏网）：succeeded 却没挂付款方式时拒绝且不写库。
  it("SetupIntent 是 succeeded 但没挂付款方式：拒绝，不写库", async () => {
    const { owner, organization } = await ownerWithOrg();
    await orgs.startPaymentMethodSetup(owner, organization.id);
    const intentId = [...gateway.setupIntents.keys()].at(-1)!;
    const intent = await gateway.getSetupIntent(intentId);
    vi.spyOn(gateway, "getSetupIntent").mockResolvedValueOnce({
      ...intent,
      status: "succeeded",
      paymentMethodId: undefined,
    });

    await expect(
      orgs.confirmPaymentMethodSetup(owner, organization.id, intentId),
    ).rejects.toBeInstanceOf(PaymentMethodSetupRejectedError);

    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toBeUndefined();
  });

  it("任一管理员都能确认绑定：写入库后 summary 读得到掩码；另一个管理员也能替换", async () => {
    const { owner, organization } = await ownerWithOrg();
    const coAdmin = await addCoAdmin(organization.id);

    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId);
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toEqual({
      customerId: await repo.getOrganizationStripeCustomerId(organization.id),
      paymentMethodId: first.paymentMethodId,
    });
    expect(await orgs.getPaymentMethodSummary(owner, organization.id)).toEqual({
      type: "card",
      brand: "visa",
      last4: "4242",
    });

    // 另一个管理员替换：新的 visa 0002 覆盖旧的，paymentMethodId 变了。
    const second = await completedSetup(
      coAdmin,
      organization.id,
      { type: "card", brand: "visa", last4: "0002" },
    );
    expect(second.paymentMethodId).not.toBe(first.paymentMethodId);
    await orgs.confirmPaymentMethodSetup(
      coAdmin,
      organization.id,
      second.intentId,
    );
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toEqual({
      customerId: await repo.getOrganizationStripeCustomerId(organization.id),
      paymentMethodId: second.paymentMethodId,
    });
    expect(await orgs.getPaymentMethodSummary(coAdmin, organization.id)).toEqual(
      { type: "card", brand: "visa", last4: "0002" },
    );
  });

  it("替换时写成功之后才 detach 旧的：用旧 pm 调 1 次；新旧相同时不调", async () => {
    const { owner, organization } = await ownerWithOrg();
    const detach = vi.spyOn(gateway, "detachPaymentMethod");

    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId);
    // 首次绑定不是替换：没有旧付款方式，不调 detach。
    expect(detach).not.toHaveBeenCalled();

    const write = vi.spyOn(repo, "setOrganizationPaymentMethod");
    const second = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, second.intentId);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith(first.paymentMethodId);
    // 顺序：先写库，后 detach。
    expect(write).toHaveBeenCalledTimes(1);
    // 写库带读到的旧值作条件（#1318）。
    expect(write).toHaveBeenCalledWith(
      organization.id,
      second.paymentMethodId,
      first.paymentMethodId,
    );
    expect(write.mock.invocationCallOrder[0]).toBeLessThan(
      detach.mock.invocationCallOrder[0],
    );

    // 重复确认同一个 SetupIntent（新旧相同）：不再 detach。
    detach.mockClear();
    write.mockClear();
    await orgs.confirmPaymentMethodSetup(owner, organization.id, second.intentId);
    expect(detach).not.toHaveBeenCalled();
    // 新旧相同时条件照样成立：这次重复确认写库成功（期望旧值 = 新值），
    // 不是被条件挡下之后当作冲突处理。
    expect(write).toHaveBeenCalledTimes(1);
    expect(await write.mock.results[0].value).toBe(true);
    expect(write).toHaveBeenCalledWith(
      organization.id,
      second.paymentMethodId,
      second.paymentMethodId,
    );
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toEqual({
      customerId: await repo.getOrganizationStripeCustomerId(organization.id),
      paymentMethodId: second.paymentMethodId,
    });
  });

  // #1318：两个管理员同时替换付款方式。两边都读到旧值，并发方先写了
  // 进去；后到的一方带旧值作条件的写库失败——库里保持在并发方写入的
  // 值，网关侧不碰旧 pm（它归并发方处理），只收回自己这一侧刚挂上的新
  // pm，不留孤儿付款方式，并报 PaymentMethodSetupRejectedError（400）。
  it("并发替换、写库条件不满足：抛 PaymentMethodSetupRejectedError，库保持并发方写入的值，旧 pm 不 detach，本次新 pm detach 1 次（#1318）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(
      owner,
      organization.id,
      first.intentId,
    );
    const stale = await repo.getOrganization(organization.id);
    expect(stale?.paymentMethod?.paymentMethodId).toBe(first.paymentMethodId);
    // 并发方确认的是另一条 SetupIntent；本次要确认的是第三条。
    const other = await completedSetup(owner, organization.id, {
      type: "card",
      brand: "visa",
      last4: "0002",
    });
    const mine = await completedSetup(owner, organization.id, {
      type: "card",
      brand: "mastercard",
      last4: "0003",
    });
    expect(other.paymentMethodId).not.toBe(first.paymentMethodId);
    expect(mine.paymentMethodId).not.toBe(other.paymentMethodId);
    concurrentWriteBeforeRead(
      organization.id,
      other.paymentMethodId,
      first.paymentMethodId,
      stale,
    );
    const detach = vi.spyOn(gateway, "detachPaymentMethod");
    const write = vi.spyOn(repo, "setOrganizationPaymentMethod");

    const error: unknown = await orgs
      .confirmPaymentMethodSetup(owner, organization.id, mine.intentId)
      .catch((caught: unknown) => caught);

    // ① 报冲突（命令层映射成 400）；文案不带付款方式 id。
    expect(error).toBeInstanceOf(PaymentMethodSetupRejectedError);
    expect((error as Error).message).toBe(
      "confirmPaymentMethodSetup: organization has no stripe customer or payment method changed concurrently",
    );
    // 写库带的是读到的旧值；并发方那一次不算，本次只写了这一回、没写进去。
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      organization.id,
      mine.paymentMethodId,
      first.paymentMethodId,
    );
    expect(await write.mock.results[1].value).toBe(false);
    // ② 库里是并发方写入的值（条件写失败不改库）。
    const saved = (await repo.getOrganization(organization.id))?.paymentMethod;
    const customerId = await repo.getOrganizationStripeCustomerId(
      organization.id,
    );
    expect(saved).toEqual({
      customerId,
      paymentMethodId: other.paymentMethodId,
    });
    // ③ 只 detach 本次的新 pm，恰好 1 次。
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith(mine.paymentMethodId);
    // ④ 旧 pm 与并发方的 pm 都没被 detach，仍挂在 Customer 上；本次的
    // 新 pm 已解绑（之后不能再拿这条 SetupIntent 把它写回来）。
    expect(await attachedTo(first.paymentMethodId)).toBe(customerId);
    expect(await attachedTo(other.paymentMethodId)).toBe(customerId);
    expect(await attachedTo(mine.paymentMethodId)).toBeUndefined();
  });

  // #1318：首次绑定也会撞并发。双方都读到「未绑定」（期望旧值 null），
  // 并发方先写，后到的一方同样收回自己的 pm。
  it("首次绑定撞上并发（期望旧值 null）：抛 PaymentMethodSetupRejectedError，库是并发方的 pm，本次新 pm detach 1 次，不 detach 并发方的（#1318）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const stale = await repo.getOrganization(organization.id);
    expect("paymentMethod" in stale!).toBe(false);
    const other = await completedSetup(owner, organization.id);
    const mine = await completedSetup(owner, organization.id, {
      type: "card",
      brand: "visa",
      last4: "0002",
    });
    expect(other.paymentMethodId).not.toBe(mine.paymentMethodId);
    concurrentWriteBeforeRead(
      organization.id,
      other.paymentMethodId,
      null,
      stale,
    );
    const detach = vi.spyOn(gateway, "detachPaymentMethod");
    const write = vi.spyOn(repo, "setOrganizationPaymentMethod");

    await expect(
      orgs.confirmPaymentMethodSetup(owner, organization.id, mine.intentId),
    ).rejects.toBeInstanceOf(PaymentMethodSetupRejectedError);

    // 读到「未绑定」时期望旧值传 null（不是 undefined 或别的值）。
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      organization.id,
      mine.paymentMethodId,
      null,
    );
    const customerId = await repo.getOrganizationStripeCustomerId(
      organization.id,
    );
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toEqual({ customerId, paymentMethodId: other.paymentMethodId });
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith(mine.paymentMethodId);
    expect(await attachedTo(mine.paymentMethodId)).toBeUndefined();
    expect(await attachedTo(other.paymentMethodId)).toBe(customerId);
  });

  // #1318：两人确认同一条 SetupIntent。先到的一方已经把这个 pm 写成
  // 在用值，后到的一方写库失败时不能把它 detach 掉——那会解绑正在
  // 用的付款方式。照样报 400，让用户刷新后看到已绑定的结果。
  it("并发方写入的正是本次同一个新 pm（两人确认同一 SetupIntent）：抛 PaymentMethodSetupRejectedError，但 detach 0 次，在用的 pm 仍挂在 Customer 上（#1318）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(
      owner,
      organization.id,
      first.intentId,
    );
    const stale = await repo.getOrganization(organization.id);
    const second = await completedSetup(owner, organization.id);
    concurrentWriteBeforeRead(
      organization.id,
      second.paymentMethodId,
      first.paymentMethodId,
      stale,
    );
    const detach = vi.spyOn(gateway, "detachPaymentMethod");

    await expect(
      orgs.confirmPaymentMethodSetup(owner, organization.id, second.intentId),
    ).rejects.toBeInstanceOf(PaymentMethodSetupRejectedError);

    // 目标存在且唯一：库里确实是这个 pm，下面「不 detach」才不是空过。
    const customerId = await repo.getOrganizationStripeCustomerId(
      organization.id,
    );
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toEqual({ customerId, paymentMethodId: second.paymentMethodId });
    expect(detach).not.toHaveBeenCalled();
    // 在用的 pm 仍挂在 Customer 上，没被后到的一方解绑。
    expect(await attachedTo(second.paymentMethodId)).toBe(customerId);
  });

  // #1318：收回新 pm 时 detach 失败，与写成功后的 detach 一样只记一条
  // 日志、照常报冲突——不把网关的错冒成 500，也不吞掉冲突。
  it("并发冲突时 detach 本次新 pm 失败：只记一条日志（orgId + 错误名），照样抛 PaymentMethodSetupRejectedError，库保持并发方的值（#1318）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(
      owner,
      organization.id,
      first.intentId,
    );
    const stale = await repo.getOrganization(organization.id);
    const other = await completedSetup(owner, organization.id, {
      type: "card",
      brand: "visa",
      last4: "0002",
    });
    const mine = await completedSetup(owner, organization.id, {
      type: "card",
      brand: "mastercard",
      last4: "0003",
    });
    concurrentWriteBeforeRead(
      organization.id,
      other.paymentMethodId,
      first.paymentMethodId,
      stale,
    );
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const detach = vi
      .spyOn(gateway, "detachPaymentMethod")
      .mockRejectedValueOnce(new Error("boom stripe pm_secret"));
    expect(mine.paymentMethodId).not.toBe("pm_secret");

    const error: unknown = await orgs
      .confirmPaymentMethodSetup(owner, organization.id, mine.intentId)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PaymentMethodSetupRejectedError);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith(mine.paymentMethodId);
    expect(errorLog).toHaveBeenCalledTimes(1);
    // 固定文案只有 orgId 和错误名：pm id、错误 message 都不进日志。
    expect(errorLog).toHaveBeenCalledWith(
      `payment method detach ${organization.id}: Error`,
    );
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("pm_secret");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("boom");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
      mine.paymentMethodId,
    );
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod
        ?.paymentMethodId,
    ).toBe(other.paymentMethodId);
  });

  it("detach 失败只记一条日志（orgId + 错误名，不带 id 与错误文本），新付款方式保持写入", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId);

    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const detach = vi
      .spyOn(gateway, "detachPaymentMethod")
      .mockRejectedValueOnce(new Error("boom stripe pm_123"));
    const second = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, second.intentId);

    expect(detach).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledTimes(1);
    // 固定文案只有 orgId 和错误名：pm id、错误 message 都不进日志。
    expect(errorLog).toHaveBeenCalledWith(
      `payment method detach ${organization.id}: Error`,
    );
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("pm_123");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("boom");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
      first.paymentMethodId,
    );
    // 新付款方式保持写入。
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toEqual({
      customerId: await repo.getOrganizationStripeCustomerId(organization.id),
      paymentMethodId: second.paymentMethodId,
    });
  });

  it("别人的 SetupIntent、没 complete 的 SetupIntent 都抛 PaymentMethodSetupRejectedError，paymentMethod 不变、不 detach", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId);
    const detach = vi.spyOn(gateway, "detachPaymentMethod");

    // 别家 org 的 SetupIntent（succeeded，但挂在别人的 Customer 上）。
    const { owner: otherOwner, organization: otherOrg } = await registerOrg(
      await requester(3),
      "Other Ltd",
    );
    const other = await completedSetup(otherOwner, otherOrg.id);
    await expect(
      orgs.confirmPaymentMethodSetup(owner, organization.id, other.intentId),
    ).rejects.toBeInstanceOf(PaymentMethodSetupRejectedError);

    // 本 org 没完成绑定的 SetupIntent（requires_payment_method）。
    await orgs.startPaymentMethodSetup(owner, organization.id);
    const pendingId = [...gateway.setupIntents.keys()].at(-1)!;
    await expect(
      orgs.confirmPaymentMethodSetup(owner, organization.id, pendingId),
    ).rejects.toBeInstanceOf(PaymentMethodSetupRejectedError);

    // 库里的绑定没变，也没 detach 任何东西。
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toEqual({
      customerId: await repo.getOrganizationStripeCustomerId(organization.id),
      paymentMethodId: first.paymentMethodId,
    });
    expect(detach).not.toHaveBeenCalled();
  });

  // #1317：格式合法、但网关上没有的 SetupIntent id——命令层的形状校验
  // 挡不下它，以前网关的错误一路冒成 500。现在与其余门槛一样拒绝：
  // 什么都不写，也不 detach 在用的付款方式。
  it("不存在的 SetupIntent：抛 PaymentMethodSetupRejectedError，Organization 前后相同，不写付款方式、不 detach（#1317）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId);
    const before = await repo.getOrganization(organization.id);
    const attach = vi.spyOn(repo, "setOrganizationPaymentMethod");
    const detach = vi.spyOn(gateway, "detachPaymentMethod");
    const getPaymentMethodCustomerId = vi.spyOn(
      gateway,
      "getPaymentMethodCustomerId",
    );
    const getSetupIntent = vi.spyOn(gateway, "getSetupIntent");
    const missingId = "seti_1317_no_such_intent";
    expect(gateway.setupIntents.has(missingId)).toBe(false);

    const error: unknown = await orgs
      .confirmPaymentMethodSetup(owner, organization.id, missingId)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PaymentMethodSetupRejectedError);
    // 文案只说类别，不带 SetupIntent id（路由层会记日志）。
    expect((error as Error).message).toBe(
      "confirmPaymentMethodSetup: setup intent not found",
    );
    // Organization 行前后相同：Customer 与在用的付款方式都没动。
    expect(await repo.getOrganization(organization.id)).toEqual(before);
    expect(gateway.setupIntents.size).toBe(1);
    // 不 attach、不 detach：网关只被问了这一次 getSetupIntent。
    expect(getSetupIntent).toHaveBeenCalledTimes(1);
    expect(getSetupIntent).toHaveBeenCalledWith(missingId);
    expect(attach).toHaveBeenCalledTimes(0);
    expect(detach).toHaveBeenCalledTimes(0);
    expect(getPaymentMethodCustomerId).toHaveBeenCalledTimes(0);
  });

  // #1317：网关自己的故障不是「调用方给错了 id」，必须原样冒出——
  // 吞成 PaymentMethodSetupRejectedError 的话，命令层会把 Stripe 故障
  // 报成 400。
  it("网关读 SetupIntent 出别的错（网络故障等）：同一个错误原样冒出，不转成 PaymentMethodSetupRejectedError，什么都不写（#1317）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId);
    const before = await repo.getOrganization(organization.id);
    const attach = vi.spyOn(repo, "setOrganizationPaymentMethod");
    const detach = vi.spyOn(gateway, "detachPaymentMethod");
    const gatewayError = new Error("stripe unreachable");
    vi.spyOn(gateway, "getSetupIntent").mockRejectedValueOnce(gatewayError);

    const error: unknown = await orgs
      .confirmPaymentMethodSetup(owner, organization.id, first.intentId)
      .catch((caught: unknown) => caught);

    expect(error).toBe(gatewayError);
    expect(error).not.toBeInstanceOf(PaymentMethodSetupRejectedError);
    expect(await repo.getOrganization(organization.id)).toEqual(before);
    expect(attach).toHaveBeenCalledTimes(0);
    expect(detach).toHaveBeenCalledTimes(0);
  });

  it("status 不是 succeeded 时即使已挂付款方式也拒（真实 Stripe 的 processing / requires_action 可能带 payment_method）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId);
    const customerId = await repo.getOrganizationStripeCustomerId(
      organization.id,
    );
    expect(customerId).toBeDefined();
    const detach = vi.spyOn(gateway, "detachPaymentMethod");

    for (const status of ["processing", "requires_action"] as const) {
      vi.spyOn(gateway, "getSetupIntent").mockResolvedValueOnce({
        id: "seti_fake_processing",
        clientSecret: "seti_fake_processing_secret",
        customerId: customerId!,
        status,
        paymentMethodId: "pm_x",
      });
      await expect(
        orgs.confirmPaymentMethodSetup(
          owner,
          organization.id,
          "seti_fake_processing",
        ),
      ).rejects.toBeInstanceOf(PaymentMethodSetupRejectedError);
    }

    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toEqual({ customerId, paymentMethodId: first.paymentMethodId });
    expect(detach).toHaveBeenCalledTimes(0);
  });

  it("Member、非成员、不存在的 org（含没有 Customer 的）抛 OrganizationAdminRequiredError，getSetupIntent / detach 都零调用", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(4);
    await orgs.addMember(owner, organization.id, "+64210000004");
    const outsider = await requester(5);
    const done = await completedSetup(owner, organization.id);
    // 先以管理员身份绑定成功，被拒的调用不能动这条已有的绑定。
    await orgs.confirmPaymentMethodSetup(owner, organization.id, done.intentId);
    const unknownOrgId = "00000000-0000-0000-0000-000000000000";
    const getSetupIntent = vi.spyOn(gateway, "getSetupIntent");
    const detach = vi.spyOn(gateway, "detachPaymentMethod");

    for (const [actor, orgId] of [
      [member, organization.id],
      [outsider, organization.id],
      [owner, unknownOrgId],
    ] as const) {
      await expect(
        orgs.confirmPaymentMethodSetup(actor, orgId, done.intentId),
      ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
      await expect(
        orgs.removePaymentMethod(actor, orgId),
      ).rejects.toBeInstanceOf(OrganizationAdminRequiredError);
    }
    expect(getSetupIntent).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
    // 被拒的调用没有写入。
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toEqual({
      customerId: await repo.getOrganizationStripeCustomerId(organization.id),
      paymentMethodId: done.paymentMethodId,
    });
    expect(
      (await repo.getOrganization(unknownOrgId)) === undefined,
    ).toBe(true);
  });

  it("解绑：paymentMethod 键消失、Customer id 保留，detach 用旧 pm 调 1 次；detach 失败解绑仍生效", async () => {
    const { owner, organization } = await ownerWithOrg();
    const detach = vi.spyOn(gateway, "detachPaymentMethod");
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId);
    const customerIdBefore = await repo.getOrganizationStripeCustomerId(
      organization.id,
    );
    expect(customerIdBefore).toBeDefined();

    const write = vi.spyOn(repo, "setOrganizationPaymentMethod");
    await orgs.removePaymentMethod(owner, organization.id);
    // 顺序：先把付款方式写成 null，后 detach。
    expect(write).toHaveBeenCalledTimes(1);
    // 解绑同样带读到的旧值作条件（#1318）。
    expect(write).toHaveBeenCalledWith(
      organization.id,
      null,
      first.paymentMethodId,
    );
    expect(write.mock.invocationCallOrder[0]).toBeLessThan(
      detach.mock.invocationCallOrder[0],
    );
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toBeUndefined();
    expect(await repo.getOrganizationStripeCustomerId(organization.id)).toBe(
      customerIdBefore,
    );
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith(first.paymentMethodId);
    // 解绑后 summary 回到 null。
    expect(await orgs.getPaymentMethodSummary(owner, organization.id)).toBeNull();

    // detach 失败：解绑照样生效，错误只记一条日志。
    detach.mockRejectedValueOnce(new Error("boom stripe pm_456"));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const second = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, second.intentId);
    await orgs.removePaymentMethod(owner, organization.id);
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toBeUndefined();
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(
      `payment method detach ${organization.id}: Error`,
    );
  });

  it("没绑定时解绑什么都不做：网关零调用；本 org 没有 Customer 时确认也拒", async () => {
    const { owner, organization } = await ownerWithOrg();
    const detach = vi.spyOn(gateway, "detachPaymentMethod");
    await orgs.removePaymentMethod(owner, organization.id);
    expect(detach).not.toHaveBeenCalled();

    // 没绑定过也没建过 Customer（start 都没调过）：确认绑定没有可
    // 比对的 Customer，同样拒。
    await expect(
      orgs.confirmPaymentMethodSetup(owner, organization.id, "seti_fake_x"),
    ).rejects.toBeInstanceOf(PaymentMethodSetupRejectedError);
    expect(detach).not.toHaveBeenCalled();
  });

  // #1389：解绑时撞上并发替换。读到旧值之后，并发方已把库里换成另一
  // 个 pm；解绑的清库条件不满足——不再静默成功，抛
  // PaymentMethodChangedError（命令层映射成 409），旧 pm 不 detach
  //（它归并发方处理），库里保持在并发方写入的值。
  it("解绑撞上并发替换、写库条件不满足：抛 PaymentMethodChangedError，库保持并发方写入的 pm，不 detach（#1389）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(owner, organization.id, first.intentId);
    const stale = await repo.getOrganization(organization.id);
    expect(stale?.paymentMethod?.paymentMethodId).toBe(first.paymentMethodId);
    // 并发方在读旧值之后把付款方式换成了另一个 pm。
    const other = await completedSetup(owner, organization.id, {
      type: "card",
      brand: "visa",
      last4: "0002",
    });
    expect(other.paymentMethodId).not.toBe(first.paymentMethodId);
    concurrentWriteBeforeRead(
      organization.id,
      other.paymentMethodId,
      first.paymentMethodId,
      stale,
    );
    const detach = vi.spyOn(gateway, "detachPaymentMethod");
    const write = vi.spyOn(repo, "setOrganizationPaymentMethod");

    const error: unknown = await orgs
      .removePaymentMethod(owner, organization.id)
      .catch((caught: unknown) => caught);

    // ① 报冲突（命令层映射成 409）；文案与 name 不带 pm / Customer id。
    expect(error).toBeInstanceOf(PaymentMethodChangedError);
    expect((error as Error).name).toBe("PaymentMethodChangedError");
    expect((error as Error).message).not.toMatch(/pm_|cus_/);
    expect((error as Error).name).not.toMatch(/pm_|cus_/);
    // 写库带的是读到的旧值；并发方那一次不算，本次只写了这一回、没写进去。
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      organization.id,
      null,
      first.paymentMethodId,
    );
    expect(await write.mock.results[1].value).toBe(false);
    // ② 库里是并发方写入的值（条件写失败不改库）。
    const saved = (await repo.getOrganization(organization.id))?.paymentMethod;
    const customerId = await repo.getOrganizationStripeCustomerId(
      organization.id,
    );
    expect(saved).toEqual({
      customerId,
      paymentMethodId: other.paymentMethodId,
    });
    // ③ 并发方的 pm 仍挂在 Customer 上，谁都没被 detach。
    expect(detach).toHaveBeenCalledTimes(0);
    expect(await attachedTo(first.paymentMethodId)).toBe(customerId);
    expect(await attachedTo(other.paymentMethodId)).toBe(customerId);
  });

  // #1389 审查：两个管理员同时解绑同一张卡，后到的一方条件写失败，但
  // 库里已是未绑定、目标已达成：按幂等成功返回，不报冲突、不再 detach。
  it("两人同时解绑：后到的一方条件写失败但库已未绑定，幂等成功、不报冲突、不 detach（#1389）", async () => {
    const { owner, organization } = await ownerWithOrg();
    const first = await completedSetup(owner, organization.id);
    await orgs.confirmPaymentMethodSetup(
      owner,
      organization.id,
      first.intentId,
    );
    const stale = await repo.getOrganization(organization.id);
    concurrentWriteBeforeRead(
      organization.id,
      null,
      first.paymentMethodId,
      stale,
    );
    const detach = vi.spyOn(gateway, "detachPaymentMethod");
    const write = vi.spyOn(repo, "setOrganizationPaymentMethod");

    await expect(
      orgs.removePaymentMethod(owner, organization.id),
    ).resolves.toBeUndefined();

    expect(write).toHaveBeenCalledTimes(2);
    expect(await write.mock.results[1].value).toBe(false);
    expect(
      (await repo.getOrganization(organization.id))?.paymentMethod,
    ).toBeUndefined();
    expect(detach).toHaveBeenCalledTimes(0);
  });
});

describe("listJobRowsPage（#186，#3616 拆 2）", () => {
  /** 测试用的固定页参数（第 1 页、每页 50 条）：与路由页一致。 */
  const PAGE = { limit: 50, offset: 0 };
  /** 直接入库的一个新 Job（不走 marketplace：这里只测过滤规则）。 */
  function newJob(requesterId: string, publishedBy?: string): NewJob {
    return {
      requesterId,
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow: { start: NOW, end: NOW },
      status: "open",
      publishedAt: NOW,
      ...(publishedBy === undefined ? {} : { publishedBy }),
    };
  }

  it("Organization 名下的 Job 列表：所有 Member 发布的（requesterId = orgId）都在，Member 以个人名义发布的不在", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    // 两个 Member（管理员 + 普通 Member）各以组织名义、各以个人名义发一单。
    const byOwner = await repo.saveJob(newJob(organization.id, owner.id));
    const byMember = await repo.saveJob(newJob(organization.id, member.id));
    await repo.saveJob(newJob(owner.id));
    await repo.saveJob(newJob(member.id));

    const page = await orgs.listJobRowsPage(organization.id, PAGE);
    expect(page.rows).toHaveLength(2);
    // total 只算 Organization 名下的单，个人名义的不计入。
    expect(page.total).toBe(2);
    expect(page.rows.map((row) => row.id)).toEqual(
      expect.arrayContaining([byOwner.id, byMember.id]),
    );
  });

  it("待付款 / 支付失败的单金额取付款记录（#695 Q1=A）：getJobPayments 恰好一次、只传 Organization 名下的候选 id，getJobPayment 不调", async () => {
    const { owner, organization } = await ownerWithOrg();
    const member = await requester(2);
    const orgPending = await repo.saveJobAwaitingPayment(
      newJob(organization.id, owner.id),
      { price: 12_000, fee: 630 },
    );
    const orgFailed = await repo.saveJobAwaitingPayment(
      newJob(organization.id, owner.id),
      { price: 80_000, fee: 4_000 },
    );
    await repo.settleJobPayment(orgFailed.id, "failed", []);
    // Member 以个人名义发布的待付款单、别人的支付失败单：不是这个
    // Organization 的行，不该进参数。
    await repo.saveJobAwaitingPayment(newJob(member.id), {
      price: 20_000,
      fee: 1_000,
    });
    const other = await requester(3);
    const otherFailed = await repo.saveJobAwaitingPayment(newJob(other.id), {
      price: 30_000,
      fee: 1_500,
    });
    await repo.settleJobPayment(otherFailed.id, "failed", []);

    const paymentsSpy = vi.spyOn(repo, "getJobPayments");
    const singleSpy = vi.spyOn(repo, "getJobPayment");

    const page = await orgs.listJobRowsPage(organization.id, PAGE);

    expect(page.rows).toHaveLength(2);
    expect(page.rows.map((row) => row.id).sort()).toEqual(
      [orgPending.id, orgFailed.id].sort(),
    );
    expect(
      page.rows.find((row) => row.id === orgPending.id),
    ).toMatchObject({ jobPriceCents: 12_000, serviceFeeCents: 630 });
    expect(
      page.rows.find((row) => row.id === orgFailed.id),
    ).toMatchObject({ jobPriceCents: 80_000, serviceFeeCents: 4_000 });
    expect(paymentsSpy).toHaveBeenCalledTimes(1);
    // 按集合比对，不依赖顺序。
    expect(new Set(paymentsSpy.mock.calls[0]![0])).toEqual(
      new Set([orgPending.id, orgFailed.id]),
    );
    expect(singleSpy).toHaveBeenCalledTimes(0);
  });

  it("隐藏过的支付失败单不再列出，未隐藏的照常列出，recover 转回 open 后重新出现（#1413）", async () => {
    const { organization } = await ownerWithOrg();
    // 未隐藏的支付失败单：作为否定断言的对照，先证明它能列出。
    const failed = await repo.saveJobAwaitingPayment(newJob(organization.id), {
      price: 12_000,
      fee: 630,
    });
    await repo.settleJobPayment(failed.id, "failed", []);
    // 要隐藏的支付失败单（造法同 repository-contract：先绑 intent，再
    // 结算成 failed，之后隐藏、最后 recover）。
    const hidden = await repo.saveJobAwaitingPayment(newJob(organization.id), {
      price: 80_000,
      fee: 4_000,
    });
    await repo.setJobPaymentIntent(hidden.id, "pi_recover_1413");
    await repo.settleJobPayment(hidden.id, "failed", []);

    const before = await orgs.listJobRowsPage(organization.id, PAGE);
    expect(before.rows.map((row) => row.id).sort()).toEqual(
      [failed.id, hidden.id].sort(),
    );

    await repo.hideFailedJob(hidden.id, new Date("2027-01-06T00:00:00Z"));

    const afterHide = await orgs.listJobRowsPage(organization.id, PAGE);
    // 未隐藏的支付失败单照常出现；隐藏过的消失，也不计入 total。
    expect(afterHide.rows.map((row) => row.id)).toEqual([failed.id]);
    expect(afterHide.total).toBe(1);

    // 晚到的成功 webhook：recover 把单转回 open（清空 hiddenAt，#3342），
    // 状态不再是 paymentFailed，重新出现在列表里。
    expect(
      await repo.recoverFailedJobPayment(hidden.id, "pi_recover_1413", []),
    ).toBe(true);
    const afterRecover = await orgs.listJobRowsPage(organization.id, PAGE);
    // 两张单 createdAt 相同，列表顺序随 id 而定：按集合比对，不依赖顺序。
    expect(afterRecover.rows.map((row) => row.id).sort()).toEqual(
      [failed.id, hidden.id].sort(),
    );
    expect(afterRecover.total).toBe(2);
  });

  // #3616 拆 2：分页取本页，total 不含隐藏过的支付失败单；offset 越界
  // 时 rows 为空、total 照旧。造数错开 publishedAt（分钟粒度），避免
  // 同秒排序歧义让断言不稳。
  it("分页：第 1 页是最新的 limit 张、下一页接着取，total 排除隐藏过的支付失败单，offset 越界返回空 rows 且 total 不变", async () => {
    const { organization } = await ownerWithOrg();
    const ids: string[] = [];
    for (const minute of [0, 1, 2]) {
      const saved = await repo.saveJob({
        ...newJob(organization.id),
        title: `Org job ${minute}`,
        publishedAt: new Date(Date.UTC(2027, 0, 1, 0, minute, 0)),
      });
      ids.push(saved.id);
    }
    // 隐藏过的支付失败单发布得最晚（若可见会排在第 1 页最前）。
    const hidden = await repo.saveJobAwaitingPayment(
      {
        ...newJob(organization.id),
        publishedAt: new Date(Date.UTC(2027, 0, 1, 0, 3, 0)),
      },
      { price: 80_000, fee: 4_000 },
    );
    await repo.setJobPaymentIntent(hidden.id, "pi_page_3624");
    await repo.settleJobPayment(hidden.id, "failed", []);
    await repo.hideFailedJob(hidden.id, new Date("2027-01-06T00:00:00Z"));

    const firstPage = await orgs.listJobRowsPage(organization.id, {
      limit: 2,
      offset: 0,
    });
    // publishedAt 倒序（最新在前），隐藏的失败单不在第 1 页。
    expect(firstPage.rows.map((row) => row.id)).toEqual([
      ids[2],
      ids[1],
    ]);
    // total 排除隐藏单：3 张可见。
    expect(firstPage.total).toBe(3);

    const secondPage = await orgs.listJobRowsPage(organization.id, {
      limit: 2,
      offset: 2,
    });
    expect(secondPage.rows.map((row) => row.id)).toEqual([ids[0]]);
    expect(secondPage.total).toBe(3);

    const beyond = await orgs.listJobRowsPage(organization.id, {
      limit: 2,
      offset: 99,
    });
    expect(beyond.rows).toEqual([]);
    expect(beyond.total).toBe(3);
    // 隐藏单确实在库里（按 requesterJobRows 的口径过滤了它），不是造数失败。
    expect(await repo.getJob(hidden.id)).toBeDefined();
  });

  // #3539：Assignment 改只按 Organization 名下的 Job 一次查回，不整表
  // 读取。换上计数仓库后，加 100 条别的 Job 的 Assignment 前后整份 repo
  // 调用表一致——回归成整表 listAssignments 时变红。
  it("查库次数不随全表 Assignment 数增长（#3539）：加 100 条别的 Job 的 Assignment 前后整份 repo 调用一致；listAssignments 0 次、listAssignmentsForJobs 恰好 1 次且只传本 Organization 的 Job", async () => {
    const { organization } = await ownerWithOrg();
    const mine = await repo.saveJob(newJob(organization.id));
    const other = await requester(3);
    const otherJob = await repo.saveJob(newJob(other.id));
    // 计数代理换上后要重开一个门面：beforeEach 的 orgs 已捕获原仓库。
    const counted = countingProxy(repo);
    const orgsCounted = createOrganizations({
      repo: counted.proxy,
      clock: new FakeClock(NOW),
      payments: gateway,
    });
    const forJobsSpy = vi.spyOn(repo, "listAssignmentsForJobs");
    const run = async () => {
      counted.reset();
      return orgsCounted.listJobRowsPage(organization.id, PAGE);
    };

    const withFew = await run();
    expect(withFew.rows.map((row) => row.id)).toEqual([mine.id]);
    const few = { ...counted.calls };
    // #3616 拆 2：Job 按 Requester 分页读——整表 listJobs 0 次，
    // listRequesterJobsPage 恰好 1 次。
    expect(few.listJobs).toBeUndefined();
    expect(few.listRequesterJobsPage).toBe(1);
    // #3539：Assignment 按 Job 读——整表 listAssignments 0 次，
    // listAssignmentsForJobs 恰好 1 次。
    expect(few.listAssignments).toBeUndefined();
    expect(few.listAssignmentsForJobs).toBe(1);

    // 100 条别的 Job 的 Assignment：别人的单（不该进 jobIds）逐张被
    // worker-noise 直接走仓库层 Grab，slot 错开时间窗（#479 的重叠拦截
    // 按工人算）。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const offset = slot * 3 * 3_600_000;
      const noiseJob = await repo.saveJob({
        ...newJob(other.id),
        title: `Someone else's job ${slot}`,
        timeWindow: {
          start: new Date(new Date("2027-01-08T20:00:00Z").getTime() + offset),
          end: new Date(new Date("2027-01-08T22:00:00Z").getTime() + offset),
        },
      });
      const claimed = await repo.claimJob(
        noiseJob.id,
        "worker-noise",
        new Date("2027-01-09T00:00:00Z"),
      );
      if (claimed === undefined) {
        throw new Error(`claimJob(第 ${slot} 张) 意外返回 undefined`);
      }
    }

    const withMany = await run();
    // 展示不变：别的 Requester 的单不出现，本 Organization 的行照旧。
    expect(withMany).toEqual(withFew);
    const many = { ...counted.calls };
    expect(many).toEqual(few);
    // 传入的 jobIds 只有本 Organization 名下的单（两轮各一次），
    // 100 张别人的单不在里面。
    expect(forJobsSpy).toHaveBeenCalledTimes(2);
    expect(forJobsSpy.mock.calls[0]![0]).toEqual([mine.id]);
    expect(forJobsSpy.mock.calls[1]![0]).toEqual([mine.id]);
    // 别人的单也在库里（newJob 确实存进去了），不是造数失败导致的空过。
    expect(await repo.getJob(otherJob.id)).toBeDefined();
  });

  // #3573：账本也改只按 Organization 名下的 Job 批量读，不整表读取。
  // 写法照上面的 #3539：加 100 张别人的单和对应分录前后整份 repo 调用
  // 与金额行一致——回归成整表 listLedgerEntries 时变红。
  it("查库次数不随全表分录数增长（#3573）：加 100 张别人的单和分录前后整份 repo 调用与金额行一致；listLedgerEntries 0 次、listLedgerEntriesForJobs 恰好 1 次且只传本 Organization 的 Job", async () => {
    const { organization } = await ownerWithOrg();
    const mine = await repo.saveJob(newJob(organization.id));
    const other = await requester(3);
    const otherJob = await repo.saveJob(newJob(other.id));
    // 本 Organization 的单记账：价格入 SECURED、Service Fee 入 FEE，行
    // 上的费用格来自它（ADR 0004 价格透明）。
    for (const part of [
      {
        from: `REQUESTER:${organization.id}`,
        to: `SECURED:${mine.id}`,
        amount: 10_000,
        memo: "Secure Job price",
      },
      {
        from: `REQUESTER:${organization.id}`,
        to: "FEE",
        amount: 500,
        memo: "Service Fee",
      },
    ]) {
      await repo.appendLedgerEntry({
        at: new Date("2027-01-05T00:00:00Z"),
        ...part,
        jobId: mine.id,
      });
    }
    // 计数代理换上后要重开一个门面：beforeEach 的 orgs 已捕获原仓库。
    const counted = countingProxy(repo);
    const orgsCounted = createOrganizations({
      repo: counted.proxy,
      clock: new FakeClock(NOW),
      payments: gateway,
    });
    const forJobsSpy = vi.spyOn(repo, "listLedgerEntriesForJobs");
    const run = async () => {
      counted.reset();
      return orgsCounted.listJobRowsPage(organization.id, PAGE);
    };

    const withFew = await run();
    expect(withFew.rows.map((row) => row.id)).toEqual([mine.id]);
    // 金额来自账本：费用格是 FEE 分录的净额。
    expect(withFew.rows[0]).toMatchObject({
      jobPriceCents: 10_000,
      serviceFeeCents: 500,
    });
    const few = { ...counted.calls };
    // #3616 拆 2：Job 按 Requester 分页读，整表 listJobs 0 次。
    expect(few.listJobs).toBeUndefined();
    expect(few.listRequesterJobsPage).toBe(1);

    // 100 张别人的单与对应分录（不该进 jobIds）：直接仓库层写账。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const offset = slot * 3 * 3_600_000;
      const noiseJob = await repo.saveJob({
        ...newJob(other.id),
        title: `Someone else's job ${slot}`,
        timeWindow: {
          start: new Date(new Date("2027-01-08T20:00:00Z").getTime() + offset),
          end: new Date(new Date("2027-01-08T22:00:00Z").getTime() + offset),
        },
      });
      await repo.appendLedgerEntry({
        at: new Date(Date.UTC(2027, 0, 2, 0, 0, slot)),
        from: `REQUESTER:${other.id}`,
        to: `SECURED:${noiseJob.id}`,
        amount: 10_000,
        jobId: noiseJob.id,
        memo: "noise",
      });
    }

    const withMany = await run();
    // 展示不变：别的 Requester 的单不出现，本 Organization 的行照旧。
    expect(withMany).toEqual(withFew);
    const many = { ...counted.calls };
    expect(many).toEqual(few);
    // #3573：账本按 Job 读——整表 listLedgerEntries 0 次，
    // listLedgerEntriesForJobs 恰好 1 次，两轮传的都是本 Organization
    // 名下的单，100 张别人的单不在里面。
    expect(few.listLedgerEntries).toBeUndefined();
    expect(few.listLedgerEntriesForJobs).toBe(1);
    expect(forJobsSpy).toHaveBeenCalledTimes(2);
    expect(forJobsSpy.mock.calls[0]![0]).toEqual([mine.id]);
    expect(forJobsSpy.mock.calls[1]![0]).toEqual([mine.id]);
    // 别人的单也在库里（newJob 确实存进去了），不是造数失败导致的空过。
    expect(await repo.getJob(otherJob.id)).toBeDefined();
  });
});

// #1431：发布页 Organization 选择器的数据源。授权规则与命令层
// paymentLimitFor（#1125）同一条：管理员可以，Member 要有
// paymentLimitCents 键；付款方式绑定与否不参与筛选（那是发布时的 409）。
describe("listPublishableOrganizations（#1431）", () => {
  it("管理员：看到自己管理的 Organization，isAdmin=true；没绑付款方式 hasPaymentMethod=false（#3309）", async () => {
    const { owner, organization } = await ownerWithOrg();
    expect(await orgs.listPublishableOrganizations(owner.id)).toEqual([
      {
        id: organization.id,
        name: organization.name,
        hasPaymentMethod: false,
        isAdmin: true,
      },
    ]);
  });

  it("已授权 Member（paymentLimitCents 键存在）：列表里有该 Organization，isAdmin=false（#3309）", async () => {
    const { owner, organization } = await ownerWithOrg();
    await requester(2);
    const member = await orgs.addMember(owner, organization.id, "+64210000002");
    await orgs.setMemberPaymentLimit(
      owner,
      organization.id,
      member.userId,
      "50000",
    );
    expect(await orgs.listPublishableOrganizations(member.userId)).toEqual([
      {
        id: organization.id,
        name: organization.name,
        hasPaymentMethod: false,
        isAdmin: false,
      },
    ]);
  });

  it("绑了付款方式后 hasPaymentMethod=true，解绑后回到 false（#3309）", async () => {
    const { owner, organization } = await ownerWithOrg();
    // 付款方式挂在 Customer 上（#1120）：先建 Customer 再绑定。
    expect(
      await repo.setOrganizationStripeCustomer(organization.id, "cus_3309"),
    ).toBe(true);
    expect(
      await repo.setOrganizationPaymentMethod(organization.id, "pm_3309", null),
    ).toBe(true);
    expect(await orgs.listPublishableOrganizations(owner.id)).toEqual([
      {
        id: organization.id,
        name: organization.name,
        hasPaymentMethod: true,
        isAdmin: true,
      },
    ]);
    // 解绑：只清付款方式，Customer 原样保留。
    expect(
      await repo.setOrganizationPaymentMethod(organization.id, null, "pm_3309"),
    ).toBe(true);
    expect(await orgs.listPublishableOrganizations(owner.id)).toEqual([
      {
        id: organization.id,
        name: organization.name,
        hasPaymentMethod: false,
        isAdmin: true,
      },
    ]);
  });

  it("未授权 Member（没有 paymentLimitCents 键）：列表里没有该 Organization", async () => {
    const { owner, organization } = await ownerWithOrg();
    await requester(2);
    const member = await orgs.addMember(owner, organization.id, "+64210000002");
    expect(await orgs.listPublishableOrganizations(member.userId)).toEqual([]);
  });

  it("被移出的 Member：列表里不再有该 Organization", async () => {
    const { owner, organization } = await ownerWithOrg();
    await requester(2);
    const member = await orgs.addMember(owner, organization.id, "+64210000002");
    await orgs.setMemberPaymentLimit(
      owner,
      organization.id,
      member.userId,
      "50000",
    );

    await orgs.removeMember(owner, organization.id, member.userId);
    expect(await orgs.listPublishableOrganizations(member.userId)).toEqual([]);
    // 管理员不受影响，照常看到该 Organization。
    expect(await orgs.listPublishableOrganizations(owner.id)).toEqual([
      {
        id: organization.id,
        name: organization.name,
        hasPaymentMethod: false,
        isAdmin: true,
      },
    ]);
  });

  it("非成员：列表为空", async () => {
    await ownerWithOrg();
    const outsider = await requester(2);
    expect(await orgs.listPublishableOrganizations(outsider.id)).toEqual([]);
  });

  it("同一个人在多个 Organization：只列可以以其名义发布的，按加入顺序", async () => {
    const user = await requester(1);
    const { organization: orgA } = await registerOrg(user, "Alpha Org");
    const otherOwner = await requester(2);
    const { organization: orgB } = await registerOrg(otherOwner, "Beta Org");

    // user 在 orgB 只是未授权 Member：列表里只有自己管理的 orgA。
    await orgs.addMember(otherOwner, orgB.id, "+64210000001");
    expect(await orgs.listPublishableOrganizations(user.id)).toEqual([
      {
        id: orgA.id,
        name: orgA.name,
        hasPaymentMethod: false,
        isAdmin: true,
      },
    ]);

    // 授权后 orgB 也出现，按加入顺序排在 orgA 之后；user 在 orgB 不是
    // 管理员，isAdmin=false（#3309）。
    await orgs.setMemberPaymentLimit(otherOwner, orgB.id, user.id, "50000");
    expect(await orgs.listPublishableOrganizations(user.id)).toEqual([
      {
        id: orgA.id,
        name: orgA.name,
        hasPaymentMethod: false,
        isAdmin: true,
      },
      {
        id: orgB.id,
        name: orgB.name,
        hasPaymentMethod: false,
        isAdmin: false,
      },
    ]);
  });

  it("Organization 绑了付款方式后，返回值里不出现 Customer id、付款方式 id 和 last4", async () => {
    const { owner, organization } = await ownerWithOrg();
    expect(
      await repo.setOrganizationStripeCustomer(organization.id, "cus_1431"),
    ).toBe(true);
    expect(
      await repo.setOrganizationPaymentMethod(organization.id, "pm_1431", null),
    ).toBe(true);

    // 先断言列表非空，避免「没有数据」时 JSON 断言空过（#1101）。
    const publishable = await orgs.listPublishableOrganizations(owner.id);
    expect(publishable).toHaveLength(1);
    expect(publishable[0]!.id).toBe(organization.id);
    const serialized = JSON.stringify(publishable);
    expect(serialized).not.toContain("cus_");
    expect(serialized).not.toContain("pm_");
    expect(serialized).not.toContain("last4");
  });
});

// canPublishOnBehalf 的边界：判「键在不在」用 Object.hasOwn。额度为 0 的
// 授权实际写不进存储（parsePaymentLimitCents 和 PG 的 CHECK 都拒非正数），
// 但这条锁住「不写成真值 / 大于 0 判断」——有的话也按已授权算。
describe("canPublishOnBehalf（#1431）", () => {
  const member = (extra: Partial<OrganizationMember> = {}): OrganizationMember => ({
    orgId: "org-1",
    userId: "u-1",
    role: "member",
    ...extra,
  });

  it("member 没有 paymentLimitCents 键：不能发布", () => {
    expect(canPublishOnBehalf(member())).toBe(false);
  });

  it("member 有 paymentLimitCents 键（额度 0 也算已授权）：可以发布", () => {
    expect(canPublishOnBehalf(member({ paymentLimitCents: 0 }))).toBe(true);
    expect(canPublishOnBehalf(member({ paymentLimitCents: 50000 }))).toBe(true);
    // 键在、值是 undefined 也算已授权（与命令层 Object.hasOwn 一致）：
    // 写成 !== undefined 的实现会在这里变红。
    const undefinedLimit = {
      ...member(),
      paymentLimitCents: undefined,
    } as OrganizationMember;
    expect(canPublishOnBehalf(undefinedLimit)).toBe(true);
  });

  it("admin：可以发布（有没有 paymentLimitCents 键都一样）", () => {
    expect(canPublishOnBehalf({ orgId: "org-1", userId: "u-1", role: "admin" })).toBe(true);
    expect(
      canPublishOnBehalf({ orgId: "org-1", userId: "u-1", role: "admin", paymentLimitCents: 0 }),
    ).toBe(true);
  });
});
