// currentAssignment / loadOperatorJobDetail 的业务规则（#706，运营人工
// 核对 2/3）：运营后台 Job 详情只读，「当前 Worker」口径 = abandonedAt
// 为空且状态不是 withdrawn（#402 免责退出不写 abandonedAt，也要排除）；
// #629 之后一张 Job 可能有多条 Assignment。下单人口径 = publishedBy ??
// requesterId（ADR 0007：Organization 名下的 Job 电话给下单 Member）。
import { describe, expect, it, vi } from "vitest";

import { createDisputes, InMemoryDisputeStore } from "../core/dispute";
import type { DisputeRecord } from "../core/dispute";
import { FakeClock, InMemoryPhotoStore, InMemoryRepository } from "../core/fakes";
import { preconditionOf } from "../core/marketplace/shared";
import type { Assignment, Job } from "../core/ports";
import { currentAssignment, loadOperatorJobDetail } from "./job-detail";

const NOW = new Date("2027-01-05T00:00:00Z");
// No-show 判定与裁定时刻（#2735 用例共用）。
const T_NO_SHOW = new Date("2027-01-10T05:00:00Z");
const T_RESOLVED = new Date("2027-01-12T22:00:00Z");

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

/** Disputes 门面（内存 store）与它的 store：裁定造数用，与被测函数同一个 repo。 */
function disputesFor(repo: InMemoryRepository) {
  const store = new InMemoryDisputeStore(repo);
  const disputes = createDisputes({
    clock: new FakeClock(new Date()),
    repo,
    store,
    photos: new InMemoryPhotoStore(),
  });
  return { disputes, store };
}

/** 造 No-show 单：withdrawn + noShowAt（写法同 worker 路由测试的 seedNoShow）。 */
async function seedNoShow(repo: InMemoryRepository, jobId: string) {
  await grabJob(repo, jobId);
  const [stored] = (await repo.listAssignments()).filter(
    (a) => a.jobId === jobId,
  );
  await repo.transitionAssignment(
    { ...stored, status: "withdrawn", noShowAt: T_NO_SHOW },
    preconditionOf("grabbed", stored!),
  );
  return stored!;
}

/** 带 disputes 的 loadOperatorJobDetail（既有用例不关心裁定，内存 store 即可）。 */
function loadDetail(repo: InMemoryRepository, jobId: string) {
  return loadOperatorJobDetail(repo, jobId, NOW, disputesFor(repo).disputes);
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

    const detail = await loadDetail(repo, job.id);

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

    const detail = await loadDetail(repo, job.id);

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

    const detail = await loadDetail(repo, job.id);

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

    const detail = await loadDetail(repo, job.id);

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

    const detail = await loadDetail(repo, job.id);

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

    const detail = await loadDetail(repo, job.id);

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

    const detail = await loadDetail(repo, job.id);

    expect(detail?.placedBy.displayName).toBe("Mia Chen");
    expect(detail?.placedBy.organizationName).toBe("Acme Ltd");
  });

  // Watch out：用户记录缺失（脏数据）不能抛错，电话回落空串、姓名回落。
  it("用户记录缺失（脏数据）：电话空串、不带 displayName、不抛错（#1031）", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo, { requesterId: "ghost-user" });

    const detail = await loadDetail(repo, job.id);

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

    const detail = await loadDetail(repo, job.id);

    expect(detail?.worker).toBeUndefined();
  });

  it("Job 不存在：返回 undefined（路由据此回 404）", async () => {
    const repo = new InMemoryRepository();

    expect(await loadDetail(repo, "no-such-job")).toBeUndefined();
  });
});

// #2735：Job 有被判 No-show 的接单时详情带 noShow（时间线的两个时刻）。
// 误判成立只认 kind = noShow 且 noShowVerdict = noShowOverturned 的记录
//（拒收申诉、维持裁定、未裁定都不算）；重新放出的 Job 可能有多条带
// noShowAt 的接单，只取判定时刻最新的一条，整次 load 至多一次 disputes.get。
describe("loadOperatorJobDetail 的 No-show 区块（#2735）", () => {
  const APPEAL = {
    text: "I was there, check-in kept failing.",
    lang: "en" as const,
  };

  it("误判申诉成立：noShow 带 noShowAt 与裁定时刻 overturnedAt，只调一次 disputes.get", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const stored = await seedNoShow(repo, job.id);
    const { disputes, store } = disputesFor(repo);
    await disputes.openNoShowAppeal("worker-1", stored.id, APPEAL);
    await store.resolveNoShowAppeal(stored.id, {
      verdict: "noShowOverturned",
      operatorId: "operator-1",
      at: T_RESOLVED,
    });
    const spy = vi.spyOn(disputes, "get");

    const detail = await loadOperatorJobDetail(repo, job.id, NOW, disputes);

    expect(detail?.noShow).toEqual({
      noShowAt: T_NO_SHOW,
      overturnedAt: T_RESOLVED,
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("裁定维持：noShow 只有 noShowAt，没有 overturnedAt 键", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const stored = await seedNoShow(repo, job.id);
    const { disputes, store } = disputesFor(repo);
    await disputes.openNoShowAppeal("worker-1", stored.id, APPEAL);
    await store.resolveNoShowAppeal(stored.id, {
      verdict: "noShowUpheld",
      operatorId: "operator-1",
      at: T_RESOLVED,
    });

    const detail = await loadOperatorJobDetail(repo, job.id, NOW, disputes);

    expect(detail?.noShow).toEqual({ noShowAt: T_NO_SHOW });
    expect(detail?.noShow).not.toHaveProperty("overturnedAt");
  });

  it("申诉未裁定（pending）：同样只有 noShowAt", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const stored = await seedNoShow(repo, job.id);
    const { disputes } = disputesFor(repo);
    await disputes.openNoShowAppeal("worker-1", stored.id, APPEAL);

    const detail = await loadOperatorJobDetail(repo, job.id, NOW, disputes);

    expect(detail?.noShow).toEqual({ noShowAt: T_NO_SHOW });
    expect(detail?.noShow).not.toHaveProperty("overturnedAt");
  });

  // Watch out：kind 不是 noShow 的 Dispute（拒收申诉）不算误判成立。
  // 合法路径写不出的脏形状（kind 缺省却带撤销裁定）只能拿记录桩直接喂
  // ——去掉 kind 判断这条会变红。
  it("Dispute 记录不是 noShow kind：不算误判成立，没有 overturnedAt", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const stored = await seedNoShow(repo, job.id);
    const dirty: DisputeRecord = {
      assignmentId: stored.id,
      jobId: job.id,
      // kind 缺省（拒收申诉的形状）却带着撤销裁定：脏数据
      noShowVerdict: "noShowOverturned",
      resolvedAt: T_RESOLVED,
      photoRefs: [],
    };

    const detail = await loadOperatorJobDetail(repo, job.id, NOW, {
      get: async () => dirty,
    });

    expect(detail?.noShow).toEqual({ noShowAt: T_NO_SHOW });
    expect(detail?.noShow).not.toHaveProperty("overturnedAt");
  });

  it("没有 No-show 单：不带 noShow 键，disputes.get 一次都不调", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    await grabJob(repo, job.id);
    const { disputes } = disputesFor(repo);
    const spy = vi.spyOn(disputes, "get");

    const detail = await loadOperatorJobDetail(repo, job.id, NOW, disputes);

    expect(detail?.noShow).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(0);
  });

  it("重新放出后两条 No-show 接单：取判定时刻最新的一条，仍只调一次 disputes.get", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const first = await seedNoShow(repo, job.id);
    // 重新放出照存储直写：Assignment 一字不动，Job 回 open（同
    // marketplace.test.ts 的 noShowJudgedReopenedJob 夹具）。
    const judged = (await repo.listAssignments()).find((a) => a.id === first.id)!;
    await repo.transitionAssignmentAndJobWithEntries(
      judged,
      preconditionOf("withdrawn", judged),
      "open",
      [],
    );
    await repo.claimJob(job.id, "worker-1", new Date("2027-01-10T09:00:00Z"));
    const second = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id && a.noShowAt === undefined,
    )!;
    const T_SECOND = new Date("2027-01-11T06:00:00Z");
    await repo.transitionAssignment(
      { ...second, status: "withdrawn", noShowAt: T_SECOND },
      preconditionOf("grabbed", second),
    );
    // 只有第二条（最新的）裁定误判成立：区块显示它的裁定。
    const { disputes, store } = disputesFor(repo);
    await disputes.openNoShowAppeal("worker-1", second.id, APPEAL);
    await store.resolveNoShowAppeal(second.id, {
      verdict: "noShowOverturned",
      operatorId: "operator-1",
      at: T_RESOLVED,
    });
    const spy = vi.spyOn(disputes, "get");

    const detail = await loadOperatorJobDetail(repo, job.id, NOW, disputes);

    expect(detail?.noShow).toEqual({
      noShowAt: T_SECOND,
      overturnedAt: T_RESOLVED,
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
