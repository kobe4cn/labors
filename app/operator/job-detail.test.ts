// currentAssignment / loadOperatorJobDetail 的业务规则（#706，运营人工
// 核对 2/3）：运营后台 Job 详情只读，「当前 Worker」口径 = abandonedAt
// 为空且状态不是 withdrawn（#402 免责退出不写 abandonedAt，也要排除）；
// #629 之后一张 Job 可能有多条 Assignment。下单人口径 = publishedBy ??
// requesterId（ADR 0007：Organization 名下的 Job 电话给下单 Member）。
import { describe, expect, it } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import { preconditionOf } from "../core/marketplace/shared";
import type { Assignment, Job } from "../core/ports";
import { currentAssignment, loadOperatorJobDetail } from "./job-detail";

const NOW = new Date("2027-01-05T00:00:00Z");

function assignment(
  overrides: Partial<Assignment> & { jobId: string; id: string },
): Assignment {
  return {
    workerId: "worker-1",
    requesterId: "requester-1",
    status: "grabbed",
    grabbedAt: new Date("2027-01-02T00:00:00Z"),
    variations: [],
    rejections: [],
    ...overrides,
  };
}

describe("currentAssignment", () => {
  it("取该 Job 未放弃、未撤回的那条 Assignment", () => {
    const current = assignment({ id: "a-1", jobId: "job-1" });

    expect(currentAssignment("job-1", [current])).toBe(current);
  });

  it("排除 withdrawn 且无 abandonedAt 的（#402 免责退出）：返回 undefined", () => {
    const withdrawn = assignment({ id: "a-1", jobId: "job-1", status: "withdrawn" });

    expect(currentAssignment("job-1", [withdrawn])).toBeUndefined();
  });

  it("排除 abandonedAt 有值的（Abandonment 旧记录）：返回 undefined", () => {
    const abandoned = assignment({
      id: "a-1",
      jobId: "job-1",
      status: "withdrawn",
      abandonedAt: new Date("2027-01-03T00:00:00Z"),
    });

    expect(currentAssignment("job-1", [abandoned])).toBeUndefined();
  });

  it("先放弃、后来又有新的有效 Assignment（#629 放弃后重新 Grab）：取新的那条", () => {
    const fresh = assignment({ id: "a-new", jobId: "job-1", status: "checkedIn" });

    expect(
      currentAssignment("job-1", [
        assignment({
          id: "a-old",
          jobId: "job-1",
          status: "withdrawn",
          abandonedAt: new Date("2027-01-03T00:00:00Z"),
        }),
        fresh,
      ]),
    ).toBe(fresh);
  });

  it("只看本 Job：别的 Job 的 Assignment 不算", () => {
    const other = assignment({ id: "a-other", jobId: "job-2" });

    expect(currentAssignment("job-1", [other])).toBeUndefined();
  });
});

/** 建一个 Requester 并发布一张 Job（默认个人发布、无地址）。 */
async function seedJob(repo: InMemoryRepository, overrides: Partial<Job> = {}) {
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  return repo.saveJob({
    requesterId: "requester-1",
    title: "Garden tidy-up",
    description: { text: "Trim the hedge", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
    ...overrides,
  });
}

/** 建 Worker 并让TA Grab 这张 Job（Job 转 grabbed、Assignment grabbed）。 */
async function grabJob(repo: InMemoryRepository, jobId: string) {
  await repo.createUser({
    id: "worker-1",
    phone: "+64210000002",
    role: "worker",
  });
  await repo.claimJob(jobId, "worker-1", new Date("2027-01-02T00:00:00Z"));
}

describe("loadOperatorJobDetail", () => {
  it("普通 Requester 的 Job：逐字段带出，没有 Worker 区块", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo, {
      addressStreet: "12 Main Street",
      addressSuburb: "Parnell",
      addressCity: "Auckland",
      addressPostcode: "1010",
    });

    const detail = await loadOperatorJobDetail(repo, job.id, NOW);

    expect(detail?.title).toBe("Garden tidy-up");
    expect(detail?.descriptionText).toBe("Trim the hedge");
    expect(detail?.address).toBe("12 Main Street, Parnell, Auckland 1010");
    expect(detail?.dropoff).toBeUndefined();
    expect(detail?.timeWindow.start).toEqual(new Date("2027-01-08T20:00:00Z"));
    expect(detail?.timeWindow.end).toEqual(new Date("2027-01-08T22:00:00Z"));
    expect(detail?.price).toBe(12000);
    expect(detail?.status).toBe("open");
    expect(detail?.placedBy).toEqual({
      userId: "requester-1",
      phone: "+64210000001",
    });
    expect(detail?.worker).toBeUndefined();
  });

  it("送货类 Job：dropoff 地址也拼成一行", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo, {
      addressStreet: "PlaceMakers Penrose",
      addressSuburb: "Penrose",
      addressCity: "Auckland",
      addressPostcode: "1061",
      dropoffStreet: "8 Queen Street",
      dropoffSuburb: "Auckland Central",
      dropoffCity: "Auckland",
      dropoffPostcode: "1010",
    });

    const detail = await loadOperatorJobDetail(repo, job.id, NOW);

    expect(detail?.address).toBe("PlaceMakers Penrose, Penrose, Auckland 1061");
    expect(detail?.dropoff).toBe("8 Queen Street, Auckland Central, Auckland 1010");
  });

  it("Organization 名下的 Job：电话是下单 Member 的，并带 Organization 名称", async () => {
    const repo = new InMemoryRepository();
    await repo.createUser({
      id: "member-1",
      phone: "+64219999999",
      role: "requester",
    });
    const org = await repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "member-1",
    );
    const job = await seedJob(repo, {
      requesterId: org.id,
      publishedBy: "member-1",
    });

    const detail = await loadOperatorJobDetail(repo, job.id, NOW);

    expect(detail?.placedBy).toEqual({
      userId: "member-1",
      phone: "+64219999999",
      organizationName: "Acme Ltd",
    });
  });

  it("有当前 Worker：电话、Tier、Assignment 状态", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    await grabJob(repo, job.id);

    const detail = await loadOperatorJobDetail(repo, job.id, NOW);

    expect(detail?.status).toBe("grabbed");
    expect(detail?.worker).toEqual({
      userId: "worker-1",
      phone: "+64210000002",
      // 没有任何完成记录与评分的 Worker 是 newcomer（newcomer 恒满足）。
      tier: "newcomer",
      assignmentStatus: "grabbed",
    });
  });

  // #1031：姓名只下发给 Operator（ADR 0013），写在 detail 里由路由回落。
  it("下单人和 Worker 都有姓名：displayName 带真实姓名（#1031）", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    await repo.updateUserDisplayName("requester-1", "Aroha Smith");
    await grabJob(repo, job.id);
    await repo.updateUserDisplayName("worker-1", "Hemi Jones");

    const detail = await loadOperatorJobDetail(repo, job.id, NOW);

    expect(detail?.placedBy.displayName).toBe("Aroha Smith");
    expect(detail?.worker?.displayName).toBe("Hemi Jones");
    expect(detail?.worker?.phone).toBe("+64210000002");
  });

  // #1031：没有姓名时不带 displayName 键（写法同 organizationName），
  // 路由据此回落到 userNameKey 的文案。
  it("下单人和 Worker 都没有姓名：不带 displayName 键（#1031）", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    await grabJob(repo, job.id);

    const detail = await loadOperatorJobDetail(repo, job.id, NOW);

    expect(detail?.placedBy).not.toHaveProperty("displayName");
    expect(detail?.worker).not.toHaveProperty("displayName");
    expect(detail?.placedBy.phone).toBe("+64210000001");
    expect(detail?.worker?.phone).toBe("+64210000002");
  });

  // #1031：Organization 名下的 Job，姓名是下单 Member（publishedBy）的，
  // 不是 orgId 的（orgId 查不到用户，Organization 名称照旧单独下发）。
  it("Organization 名下的 Job：displayName 是下单 Member 的（#1031）", async () => {
    const repo = new InMemoryRepository();
    await repo.createUser({
      id: "member-1",
      phone: "+64219999999",
      role: "requester",
    });
    const org = await repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "member-1",
    );
    await repo.updateUserDisplayName("member-1", "Mia Chen");
    const job = await seedJob(repo, {
      requesterId: org.id,
      publishedBy: "member-1",
    });

    const detail = await loadOperatorJobDetail(repo, job.id, NOW);

    expect(detail?.placedBy.displayName).toBe("Mia Chen");
    expect(detail?.placedBy.organizationName).toBe("Acme Ltd");
  });

  // Watch out：用户记录缺失（脏数据）不能抛错，电话回落空串、姓名回落。
  it("用户记录缺失（脏数据）：电话空串、不带 displayName、不抛错（#1031）", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo, { requesterId: "ghost-user" });

    const detail = await loadOperatorJobDetail(repo, job.id, NOW);

    expect(detail?.placedBy).toEqual({ userId: "ghost-user", phone: "" });
    expect(detail?.placedBy).not.toHaveProperty("displayName");
  });

  // 验收标准 3：已撤回接单（withdrawn）的 Worker 不出现在「当前 Worker」。
  it("Worker 已 withdrawn（#402 免责退出，无 abandonedAt）：不出现 Worker 区块", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    await grabJob(repo, job.id);
    const [stored] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    await repo.transitionAssignment(
      { ...stored, status: "withdrawn" },
      preconditionOf("grabbed", stored),
    );

    const detail = await loadOperatorJobDetail(repo, job.id, NOW);

    expect(detail?.worker).toBeUndefined();
  });

  it("Job 不存在：返回 undefined（路由据此回 404）", async () => {
    const repo = new InMemoryRepository();

    expect(await loadOperatorJobDetail(repo, "no-such-job", NOW)).toBeUndefined();
  });
});
