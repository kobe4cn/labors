// currentAssignment / loadOperatorJobDetail 的业务规则（#706，运营人工
// 核对 2/3）：运营后台 Job 详情只读，「当前 Worker」口径 = abandonedAt
// 为空且状态不是 withdrawn（#402 免责退出不写 abandonedAt，也要排除）；
// #629 之后一张 Job 可能有多条 Assignment。下单人口径 = publishedBy ??
// requesterId（ADR 0007：Organization 名下的 Job 电话给下单 Member）。
import { describe, expect, it, vi } from "vitest";

import { createDisputes, InMemoryDisputeStore } from "../core/dispute";
import type { DisputeRecord } from "../core/dispute";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../core/fakes";
import { withInstantPayment } from "../core/fakes/instant-payment";
import { createMarketplace } from "../core/marketplace";
import { preconditionOf } from "../core/marketplace/shared";
import { locationCheck } from "../core/location-check";
import type { Assignment, Job } from "../core/ports";
import { InMemoryWarrantyClaimStore } from "../core/warranty-claim";
import { countingProxy } from "../test/counting-proxy";
import { currentAssignment, loadOperatorJobDetail } from "./job-detail";
import type { OperatorJobEvent } from "./job-event-timeline";

const NOW = new Date("2027-01-05T00:00:00Z");
// No-show 判定与裁定时刻（#2735 用例共用）。
const T_NO_SHOW = new Date("2027-01-10T05:00:00Z");
const T_RESOLVED = new Date("2027-01-12T22:00:00Z");
// 造申诉的固定时刻：晚于各用例最晚的 No-show 判定（01-11 06:00）、在 7 天
// 申诉窗口内。不要用真实时钟——noShowAt 是写死的 2027-01 字面量，真实日期
// 一过窗口 openNoShowAppeal 就报 appeal window closed。
const T_APPEAL = new Date("2027-01-11T08:00:00Z");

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
    clock: new FakeClock(T_APPEAL),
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
      disputeResolved: false,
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

  it("重新放出后两条 No-show 接单：区块取判定时刻最新的一条；disputes.get 每条带 noShowAt 的 Assignment 一次（#2821）", async () => {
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
    // #2821：事件记录要列出每条 Assignment 的 No-show 撤销，两条各查一次。
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

// #2821：事件记录（events）的拼装接线。事件编排与并列顺序本身在
// job-event-timeline.test.ts；这里测 loadOperatorJobDetail：全部
// Assignment 的事件都在、撤销裁定按单各查一次、原始坐标不进返回值、
// Check-in 的定位视图已算好传入。
describe("loadOperatorJobDetail 的事件记录（#2821）", () => {
  const T_REOPEN = new Date("2027-01-10T09:00:00Z");
  const T_SECOND_GRAB = new Date("2027-01-10T10:00:00Z");
  const T_SECOND_NO_SHOW = new Date("2027-01-11T06:00:00Z");

  it("重新放出后两条接单：events 含两条 Assignment 的事件与重新放出；事件只带 workerId、不带坐标", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const first = await seedNoShow(repo, job.id);
    // 重新放出照存储直写：Assignment 一字不动，Job 回 open 并写
    // reopenedAt（同 marketplace.test.ts 的 noShowJudgedReopenedJob 夹具）。
    const judged = (await repo.listAssignments()).find(
      (a) => a.id === first.id,
    )!;
    await repo.transitionAssignmentAndJobWithEntries(
      judged,
      preconditionOf("withdrawn", judged),
      "open",
      [],
      { reopenedAt: T_REOPEN },
    );
    await repo.createUser({
      id: "worker-2",
      phone: "+64210000003",
      role: "worker",
    });
    await repo.claimJob(job.id, "worker-2", T_SECOND_GRAB);
    const second = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id && a.noShowAt === undefined,
    )!;
    await repo.transitionAssignment(
      { ...second, status: "withdrawn", noShowAt: T_SECOND_NO_SHOW },
      preconditionOf("grabbed", second),
    );
    const { disputes } = disputesFor(repo);
    const spy = vi.spyOn(disputes, "get");

    const detail = await loadOperatorJobDetail(repo, job.id, NOW, disputes);

    expect(
      detail?.events.map((event) => ({
        kind: event.kind,
        at: event.at,
        workerId: "workerId" in event ? event.workerId : undefined,
      })),
    ).toEqual([
      { kind: "grab", at: first.grabbedAt, workerId: "worker-1" },
      { kind: "noShow", at: T_NO_SHOW, workerId: "worker-1" },
      { kind: "reopened", at: T_REOPEN, workerId: undefined },
      { kind: "grab", at: T_SECOND_GRAB, workerId: "worker-2" },
      { kind: "noShow", at: T_SECOND_NO_SHOW, workerId: "worker-2" },
    ]);
    // 事件只带 workerId：两位 Worker 的 id 在，坐标不在。
    const serialized = JSON.stringify(detail?.events);
    expect(serialized).toContain("worker-1");
    expect(serialized).toContain("worker-2");
    expect(serialized).not.toContain('"lat"');
    expect(serialized).not.toContain('"lng"');
    expect(serialized).not.toContain('"checkInLocation"');
    // 撤销裁定按单查：两条各一次。
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("较早那条 No-show 被撤销：events 带 worker-1 的 noShowOverturned，worker-2 没有；noShow 卡片只看最新一条、不带 overturnedAt", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const first = await seedNoShow(repo, job.id);
    const judged = (await repo.listAssignments()).find(
      (a) => a.id === first.id,
    )!;
    await repo.transitionAssignmentAndJobWithEntries(
      judged,
      preconditionOf("withdrawn", judged),
      "open",
      [],
      { reopenedAt: T_REOPEN },
    );
    await repo.createUser({
      id: "worker-2",
      phone: "+64210000003",
      role: "worker",
    });
    await repo.claimJob(job.id, "worker-2", T_SECOND_GRAB);
    const second = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id && a.noShowAt === undefined,
    )!;
    await repo.transitionAssignment(
      { ...second, status: "withdrawn", noShowAt: T_SECOND_NO_SHOW },
      preconditionOf("grabbed", second),
    );
    // 只有较早那条（worker-1）裁定误判成立；最新那条（worker-2）不裁定。
    const { disputes, store } = disputesFor(repo);
    await disputes.openNoShowAppeal("worker-1", first.id, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });
    await store.resolveNoShowAppeal(first.id, {
      verdict: "noShowOverturned",
      operatorId: "operator-1",
      at: T_RESOLVED,
    });

    const detail = await loadOperatorJobDetail(repo, job.id, NOW, disputes);

    const overturned = detail?.events
      .filter((event) => event.kind === "noShowOverturned")
      .map((event) => ({
        kind: event.kind,
        at: event.at,
        workerId: "workerId" in event ? event.workerId : undefined,
      }));
    expect(overturned).toEqual([
      { kind: "noShowOverturned", workerId: "worker-1", at: T_RESOLVED },
    ]);
    expect(
      detail?.events.some(
        (event) =>
          event.kind === "noShowOverturned" &&
          "workerId" in event &&
          event.workerId === "worker-2",
      ),
    ).toBe(false);
    // 卡片只看最新一条（worker-2，未裁定）。
    expect(detail?.noShow).toEqual({ noShowAt: T_SECOND_NO_SHOW });
    expect(detail?.noShow).not.toHaveProperty("overturnedAt");
  });

  it("Check-in 的定位视图已算好：checkIn 事件带取整后的 exact 距离档，原始坐标不进返回值", async () => {
    const repo = new InMemoryRepository();
    const ADDRESS = { lat: -36.8485, lng: 174.7633 };
    const FIX = {
      lat: -36.8487,
      lng: 174.7636,
      accuracyM: 10,
      capturedAt: new Date("2027-01-08T19:30:00Z"),
    };
    const job = await seedJob(repo, {
      addressLat: ADDRESS.lat,
      addressLng: ADDRESS.lng,
    });
    await grabJob(repo, job.id);
    const [stored] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    await repo.transitionAssignment(
      {
        ...stored,
        status: "checkedIn",
        checkedInAt: FIX.capturedAt,
        checkInLocation: FIX,
      },
      preconditionOf("grabbed", stored!),
    );

    const detail = await loadDetail(repo, job.id);

    const checkInEvent = detail?.events.find(
      (event): event is Extract<OperatorJobEvent, { kind: "checkIn" }> =>
        event.kind === "checkIn",
    );
    expect(checkInEvent?.workerId).toBe("worker-1");
    // 期望值用 core 的 locationCheck 现算（不重写距离逻辑），取整口径同
    // locationCheckView。
    const expected = locationCheck(ADDRESS, undefined, FIX);
    expect(checkInEvent?.location).toEqual({
      kind: "exact",
      meters: Math.round(expected.kind === "exact" ? expected.meters : NaN),
      mismatch: false,
    });
    // 整个 detail（含 events）不带任何原始定位。
    expect(JSON.stringify(detail)).not.toContain('"lat"');
    expect(JSON.stringify(detail)).not.toContain('"checkInLocation"');
  });

  // #3325 第 7 项（3/4）：清理只删坐标、保留距离档（1/4 落库）。坐标
  // 没了、档位还在的事件视图是新 kind——有档位 purgedBand、unavailable
  // purged；checkedInAt / evidence 清理时不清，事件行照旧生成。
  it("Check-in 与完工定位已清理但保留了距离档：事件视图是 purgedBand / purged，坐标与米数不进返回值", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo, {
      addressLat: -36.8485,
      addressLng: 174.7633,
    });
    await grabJob(repo, job.id);
    const [stored] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    // 清理后的形状：checkedInAt / evidence 还在，两处坐标都没了，档位
    //（checkIn 有真实档位、evidence unavailable）由 1/4 清理时写入。
    await repo.transitionAssignment(
      {
        ...stored,
        status: "evidenceSubmitted",
        checkedInAt: new Date("2027-01-08T20:05:00Z"),
        checkInDistanceBand: "within500m",
        evidence: {
          photoRefs: ["done-1"],
          note: { text: "All done.", lang: "en" },
          submittedAt: new Date("2027-01-08T21:45:00Z"),
        },
        evidenceDistanceBand: "unavailable",
      },
      preconditionOf("grabbed", stored!),
    );

    const detail = await loadDetail(repo, job.id);

    const checkInEvent = detail?.events.find(
      (event): event is Extract<OperatorJobEvent, { kind: "checkIn" }> =>
        event.kind === "checkIn",
    );
    const evidenceEvent = detail?.events.find(
      (event): event is Extract<OperatorJobEvent, { kind: "evidence" }> =>
        event.kind === "evidence",
    );
    expect(checkInEvent?.location).toEqual({
      kind: "purgedBand",
      band: "within500m",
    });
    expect(evidenceEvent?.location).toEqual({ kind: "purged" });
    // 档位视图不带坐标，也没有按旧坐标算出的米数。
    expect(JSON.stringify(detail)).not.toContain('"lat"');
    expect(JSON.stringify(detail)).not.toContain('"lng"');
    expect(JSON.stringify(detail)).not.toContain('"meters"');
    expect(JSON.stringify(detail)).not.toContain('"checkInLocation"');
  });
});

// #2824：取消事件走真实命令层（不用存储直写造数）——发布（plumbing）→
// Grab → 窗口内带定位 Check-in → Requester cancelJob，loadOperatorJobDetail
// 从账本与 Assignment 推导出取消事件（谁取消、何时、退款与 Call-out 金额）。
describe("loadOperatorJobDetail 的事件记录：取消（#2824）", () => {
  const T_NOW = new Date("2026-12-08T08:00:00.000Z");
  const TIME_WINDOW = {
    start: new Date("2026-12-09T08:00:00.000Z"),
    end: new Date("2026-12-09T12:00:00.000Z"),
  };

  it("Check-in 后 Requester 取消：cancel 事件带取消时刻、退款与 Call-out 金额，时间线按时刻排序", async () => {
    const clock = new FakeClock(T_NOW);
    const repo = new InMemoryRepository();
    const marketplace = withInstantPayment(
      createMarketplace({
        clock,
        repo,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
        dueRules: [],
      }),
    );
    // plumbing 预置要求 plumber（#717）：给 worker-1 造一张有效 Credential 再 Grab。
    await repo.createWorkerCredential({
      id: "wc-plumber-for-grab-worker-1",
      workerId: "worker-1",
      typeId: "plumber",
      licenceNumber: "PL-GRAB",
      photoRef: "photo-plumber-grab",
      status: "verified",
      expiresAt: new Date(T_NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: T_NOW,
      submittedAt: T_NOW,
    });
    const job = await marketplace.publishJob({
      requesterId: "requester-1",
      title: "Fix a tap",
      description: { text: "Kitchen tap leaks", lang: "en" },
      price: 10_000,
      categoryId: "plumbing",
      timeWindow: TIME_WINDOW,
    });
    const assignment = await marketplace.grab("worker-1", job.id);
    // 窗口内带定位 Check-in：之后取消按 Grab 后取消分账（ADR 0004）。
    const checkedInAt = new Date("2026-12-09T08:15:00.000Z");
    clock.set(checkedInAt);
    await marketplace.checkIn("worker-1", assignment.id, {
      beforePhotos: [
        {
          data: new TextEncoder().encode("before-photo-bytes"),
          capturedAt: checkedInAt,
        },
      ],
      location: {
        lat: -36.848461,
        lng: 174.763331,
        accuracyM: 12.6,
        capturedAt: checkedInAt,
      },
    });
    clock.advance(60_000);
    const cancelledAt = clock.now();
    await marketplace.cancelJob("requester-1", job.id);

    const detail = await loadOperatorJobDetail(
      repo,
      job.id,
      cancelledAt,
      disputesFor(repo).disputes,
    );

    const cancel = detail?.events.find(
      (event): event is Extract<OperatorJobEvent, { kind: "cancel" }> =>
        event.kind === "cancel",
    );
    // plumbing 预置 Call-out Fee $80：退款 = 价格 − Call-out（不是全额退款）。
    // 退款状态（#3327）：网关退款尚未派发、没有回执，整笔按处理中。
    expect(cancel).toEqual({
      at: cancelledAt,
      kind: "cancel",
      by: "requester",
      refundCents: 2_000,
      callOutCents: 8_000,
      fullRefund: false,
      refundState: "processing",
      refundedCents: 0,
      failedCents: 0,
      processingCents: 2_000,
    });
    expect(detail?.events.map((event) => event.kind)).toEqual([
      "grab",
      "checkIn",
      "cancel",
    ]);
  });
});

// #3024：Dispute 事件行走真实命令层造数——存储直写推进到 disputed（记
// disputedAt），门面补写发起与裁决留痕（写法同 dispute-evidence.test.ts）。
// 相关人取 DisputeRecord 上对应动作的操作人；No-show 申诉（kind = noShow）
// 不算 Dispute 事件行。事件编排本身的规则在 job-event-timeline.test.ts。
describe("loadOperatorJobDetail 的事件记录：Dispute（#3024）", () => {
  const T_RAISE = new Date("2027-01-09T02:00:00Z");
  const T_REWORK = new Date("2027-01-09T06:00:00Z");
  const T_SUBMIT = new Date("2027-01-09T10:00:00Z");
  const T_CONFIRM = new Date("2027-01-09T12:00:00Z");

  /** 把唯一的 Assignment 从 grabbed 直写推进 disputed（记 disputedAt）。 */
  async function seedDisputed(repo: InMemoryRepository, jobId: string) {
    await grabJob(repo, jobId);
    const stored = (await repo.listAssignments()).find(
      (a) => a.jobId === jobId,
    )!;
    await repo.transitionAssignment(
      { ...stored, status: "disputed", disputedAt: T_RAISE },
      preconditionOf("grabbed", stored),
    );
    return stored;
  }

  /** 受控时钟的 Disputes 门面（内存 store），与被测函数同一个 repo。 */
  function disputesAt(repo: InMemoryRepository, clock: FakeClock) {
    return createDisputes({
      clock,
      repo,
      store: new InMemoryDisputeStore(repo),
      photos: new InMemoryPhotoStore(),
    });
  }

  /** 事件行的精简视图：actor 行带操作人，系统行带 system 标记。 */
  function summarize(events: OperatorJobEvent[]) {
    return events.map((event) => ({
      kind: event.kind,
      at: event.at,
      workerId: "workerId" in event ? event.workerId : undefined,
      actorId: "actorId" in event ? event.actorId : undefined,
      system: "system" in event ? true : undefined,
    }));
  }

  it("拒收 Dispute 加返工指令：Dispute 提交（Worker 发起）与返工指令（运营下达）按时间排，相关人取留痕操作人", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const stored = await seedDisputed(repo, job.id);
    const clock = new FakeClock(T_REWORK);
    const disputes = disputesAt(repo, clock);
    await disputes.recordRaise("worker-1", stored.id, {
      statement: { text: "I finished the hedge.", lang: "en" },
      photos: [],
    });
    await disputes.orderRework("operator-1", stored.id);

    // orderRework 把 Assignment 退回 rejected 但保留 disputedAt：记录仍按
    // 单查到，事件行不丢。
    const detail = await loadOperatorJobDetail(repo, job.id, T_REWORK, disputes);

    // 记录虽在，Assignment 已不是 disputed（#3128）：结案徽章不亮。
    expect(detail?.worker?.disputeResolved).toBe(false);

    expect(summarize(detail?.events ?? [])).toEqual([
      {
        kind: "grab",
        at: stored.grabbedAt,
        workerId: "worker-1",
        actorId: undefined,
        system: undefined,
      },
      {
        kind: "disputeRaised",
        at: T_RAISE,
        workerId: undefined,
        actorId: "worker-1",
        system: undefined,
      },
      {
        kind: "reworkOrdered",
        at: T_REWORK,
        workerId: undefined,
        actorId: "operator-1",
        system: undefined,
      },
    ]);
  });

  it("资金类裁决经财务确认：裁决提交、财务确认、裁决生效三行——相关人分别是提交运营、确认财务、确认财务（R5-19，#3366）", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const stored = await seedDisputed(repo, job.id);
    const clock = new FakeClock(T_RAISE);
    const disputes = disputesAt(repo, clock);
    await disputes.recordRaise("worker-1", stored.id, {
      statement: { text: "Wrongly rejected.", lang: "en" },
      photos: [],
    });
    clock.set(T_SUBMIT);
    await disputes.submitMoneyVerdict("op-1", stored.id, {
      kind: "refundRequester",
    });
    clock.set(T_CONFIRM);
    await disputes.confirmVerdict("fin-1", stored.id);

    const detail = await loadOperatorJobDetail(
      repo,
      job.id,
      T_CONFIRM,
      disputes,
    );

    expect(summarize(detail?.events ?? [])).toEqual([
      {
        kind: "grab",
        at: stored.grabbedAt,
        workerId: "worker-1",
        actorId: undefined,
        system: undefined,
      },
      {
        kind: "disputeRaised",
        at: T_RAISE,
        workerId: undefined,
        actorId: "worker-1",
        system: undefined,
      },
      {
        kind: "verdictSubmitted",
        at: T_SUBMIT,
        workerId: undefined,
        actorId: "op-1",
        system: undefined,
      },
      {
        kind: "verdictConfirmed",
        at: T_CONFIRM,
        workerId: undefined,
        actorId: "fin-1",
        system: undefined,
      },
      {
        kind: "disputeResolved",
        at: T_CONFIRM,
        workerId: undefined,
        actorId: "fin-1",
        system: undefined,
      },
    ]);
  });

  // #3128：结案只看 Dispute 记录的 resolvedAt（#22 决定 2A），Assignment
  // 按设计停在 disputed；徽章口径 disputeBadgeStatus 据此换 Resolved。
  it("资金类裁决经财务确认结案：worker.disputeResolved 为 true（#3128）", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const stored = await seedDisputed(repo, job.id);
    const clock = new FakeClock(T_RAISE);
    const disputes = disputesAt(repo, clock);
    await disputes.recordRaise("worker-1", stored.id, {
      statement: { text: "Wrongly rejected.", lang: "en" },
      photos: [],
    });
    clock.set(T_SUBMIT);
    await disputes.submitMoneyVerdict("op-1", stored.id, {
      kind: "refundRequester",
    });
    clock.set(T_CONFIRM);
    await disputes.confirmVerdict("fin-1", stored.id);

    const detail = await loadOperatorJobDetail(
      repo,
      job.id,
      T_CONFIRM,
      disputes,
    );

    expect(detail?.worker?.assignmentStatus).toBe("disputed");
    expect(detail?.worker?.disputeResolved).toBe(true);
    // Status 行同口径（#3654）：已结案显示 disputeResolved，不再显示
    // Job 停留的 grabbed。
    expect(detail?.status).toBe("disputeResolved");
  });

  it("资金裁决待财务确认（未 confirmVerdict）：worker.disputeResolved 为 false（#3128）", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const stored = await seedDisputed(repo, job.id);
    const clock = new FakeClock(T_RAISE);
    const disputes = disputesAt(repo, clock);
    await disputes.recordRaise("worker-1", stored.id, {
      statement: { text: "Wrongly rejected.", lang: "en" },
      photos: [],
    });
    clock.set(T_SUBMIT);
    await disputes.submitMoneyVerdict("op-1", stored.id, {
      kind: "refundRequester",
    });

    const detail = await loadOperatorJobDetail(
      repo,
      job.id,
      T_SUBMIT,
      disputes,
    );

    expect(detail?.worker?.assignmentStatus).toBe("disputed");
    expect(detail?.worker?.disputeResolved).toBe(false);
    // Status 行同口径（#3654）：未结案显示 disputed。
    expect(detail?.status).toBe("disputed");
  });

  it("No-show 申诉（kind = noShow）裁定后不生成 Dispute 事件行：事件只有 grab、noShow 与 noShowOverturned", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const stored = await seedNoShow(repo, job.id);
    const { disputes, store } = disputesFor(repo);
    await disputes.openNoShowAppeal("worker-1", stored.id, {
      text: "I was there, check-in kept failing.",
      lang: "en",
    });
    await store.resolveNoShowAppeal(stored.id, {
      verdict: "noShowOverturned",
      operatorId: "operator-1",
      at: T_RESOLVED,
    });

    const detail = await loadOperatorJobDetail(repo, job.id, NOW, disputes);
    const kinds = detail?.events.map((event) => event.kind);

    expect(kinds).toEqual(["grab", "noShow", "noShowOverturned"]);
    expect(kinds).not.toContain("verdictSubmitted");
    expect(kinds).not.toContain("disputeResolved");
  });
});

// #3539：详情页的 Assignment 读改成 listAssignmentsForJobs（只读本
// Job，任何状态都在、seq 升序）。语义等价用例证明两种历史下「当前
// Worker」区块与 No-show 区块和改前（整表读）一致；计数用例证明查库
// 次数不随全表 Assignment 数增长。
describe("loadOperatorJobDetail 读 Assignment 只按本 Job（#3539）", () => {
  const T_REGRAB = new Date("2027-01-10T09:00:00Z");

  /** 建 worker-2 用户（再 Grab 的 Worker，电话要能带进 Worker 区块）。 */
  async function seedWorker2(repo: InMemoryRepository) {
    await repo.createUser({
      id: "worker-2",
      phone: "+64210000003",
      role: "worker",
    });
  }

  it("放弃后再 Grab：Worker 区块是新 Grab 的那条（worker-2），放弃旧行不出现，No-show 区块没有", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    await grabJob(repo, job.id);
    const [first] = (await repo.listAssignments()).filter(
      (a) => a.jobId === job.id,
    );
    // 放弃照存储直写：A1 withdrawn + abandonedAt，Job 回 open（同
    // marketplace.abandon 的落库形状）。
    const T_ABANDON = new Date("2027-01-08T21:00:00Z");
    await repo.transitionAssignment(
      { ...first!, status: "withdrawn", abandonedAt: T_ABANDON },
      preconditionOf("grabbed", first!),
    );
    await repo.updateJob({ ...job, status: "open" });
    await seedWorker2(repo);
    await repo.claimJob(job.id, "worker-2", T_REGRAB);
    const second = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id && a.abandonedAt === undefined,
    )!;

    const detail = await loadDetail(repo, job.id);

    // 当前 Assignment 是新 Grab 的 A2：worker 区块取它。
    expect(detail?.status).toBe("grabbed");
    expect(detail?.worker).toMatchObject({
      userId: "worker-2",
      phone: "+64210000003",
      assignmentStatus: "grabbed",
    });
    // 放弃旧行只影响口径不进区块：A1 原样留在库里。
    const rows = await repo.listAssignmentsForJobs([job.id]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: first!.id,
      status: "withdrawn",
      abandonedAt: T_ABANDON,
    });
    expect(second.id).not.toBe(first!.id);
    // 放弃历史里没有 No-show：区块不出现。
    expect(detail?.noShow).toBeUndefined();
  });

  it("No-show 重开后再 Grab：Worker 区块是新 Grab 的那条（worker-2，无 noShowAt），No-show 区块仍是判定旧行", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const first = await seedNoShow(repo, job.id);
    // 重新放出照存储直写：Assignment 一字不动，Job 回 open（同 434 行
    // 用例与 marketplace.test.ts 的 noShowJudgedReopenedJob 夹具）。
    const judged = (await repo.listAssignments()).find(
      (a) => a.id === first.id,
    )!;
    await repo.transitionAssignmentAndJobWithEntries(
      judged,
      preconditionOf("withdrawn", judged),
      "open",
      [],
    );
    await seedWorker2(repo);
    await repo.claimJob(job.id, "worker-2", T_REGRAB);
    const second = (await repo.listAssignments()).find(
      (a) => a.jobId === job.id && a.noShowAt === undefined,
    )!;

    const detail = await loadDetail(repo, job.id);

    // 当前 Assignment 是新 Grab 的 A2（withdrawn 无 abandonedAt 的 A1 不算）。
    expect(detail?.status).toBe("grabbed");
    expect(detail?.worker).toMatchObject({
      userId: "worker-2",
      assignmentStatus: "grabbed",
    });
    // No-show 区块仍取带 noShowAt 的旧行（判定时刻最新的一条），没有
    // 申诉就没有 overturnedAt。
    expect(detail?.noShow).toEqual({ noShowAt: T_NO_SHOW });
    expect(second.id).not.toBe(first.id);
  });

  it("查库次数不随全表 Assignment 数增长（#3539）：加 100 条别的 Job 的 Assignment 前后整份 repo 调用一致；listAssignments 0 次、listAssignmentsForJobs 恰好 1 次且只传本 Job", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    await grabJob(repo, job.id);
    const counted = countingProxy(repo);
    const forJobsSpy = vi.spyOn(repo, "listAssignmentsForJobs");
    const run = async () => {
      counted.reset();
      return loadOperatorJobDetail(
        counted.proxy,
        job.id,
        NOW,
        disputesFor(repo).disputes,
      );
    };

    const first = await run();
    expect(first?.worker).toMatchObject({
      userId: "worker-1",
      assignmentStatus: "grabbed",
    });
    const few = { ...counted.calls };
    // #3539：Assignment 按 Job 读——整表 listAssignments 0 次，
    // listAssignmentsForJobs 恰好 1 次。
    expect(few.listAssignments).toBeUndefined();
    expect(few.listAssignmentsForJobs).toBe(1);

    // 100 条别的 Job 的 Assignment：别人的单被 worker-noise 直接走仓库
    // 层 Grab，slot 错开时间窗（#479 的重叠拦截按工人算）。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const offset = slot * 3 * 3_600_000;
      const noiseJob = await repo.saveJob({
        requesterId: "requester-1",
        title: `Someone else's job ${slot}`,
        description: { text: "Noise", lang: "en" },
        price: 1000,
        timeWindow: {
          start: new Date(new Date("2027-02-08T20:00:00Z").getTime() + offset),
          end: new Date(new Date("2027-02-08T22:00:00Z").getTime() + offset),
        },
        status: "open",
        publishedAt: NOW,
      });
      const claimed = await repo.claimJob(
        noiseJob.id,
        "worker-noise",
        new Date("2027-02-09T00:00:00Z"),
      );
      if (claimed === undefined) {
        throw new Error(`claimJob(第 ${slot} 张) 意外返回 undefined`);
      }
    }

    const second = await run();
    // 展示不变：整份 detail 与加噪声前一致（Worker 区块、时间线都照旧）。
    expect(second).toEqual(first);
    const many = { ...counted.calls };
    expect(many).toEqual(few);
    // 两轮各一次，传入的 jobIds 只含本 Job。
    expect(forJobsSpy).toHaveBeenCalledTimes(2);
    expect(forJobsSpy.mock.calls[0]![0]).toEqual([job.id]);
    expect(forJobsSpy.mock.calls[1]![0]).toEqual([job.id]);
  });

  it("另派返修单（#3671）：两张 Claim 时 listRepairsByClaims 恰好调 1 次、参数是全部 claim id，不随 Claim 数逐个查", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    await grabJob(repo, job.id);
    const [a] = (await repo.listAssignments()).filter(
      (x) => x.jobId === job.id,
    );
    const claims = new InMemoryWarrantyClaimStore();
    // 两张 Claim（都不挡再发起：timedOut 与 refused 已结束）。
    const timedOut = await claims.insert({
      assignmentId: a!.id,
      jobId: job.id,
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Broken hinge", lang: "en" },
      status: "timedOut",
      raisedAt: NOW,
      timedOutAt: NOW,
    });
    const refused = await claims.insert({
      assignmentId: a!.id,
      jobId: job.id,
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Still leaking", lang: "en" },
      status: "refused",
      raisedAt: NOW,
      respondedAt: NOW,
    });

    const spy = vi.spyOn(claims, "listRepairsByClaims");
    const detail = await loadOperatorJobDetail(
      repo,
      job.id,
      NOW,
      disputesFor(repo).disputes,
      claims,
    );

    // 只调一次，参数是摊平的全部 claim id（插入顺序）。
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toEqual([timedOut.id, refused.id]);
    // 两张 Claim 的事件行都进了时间线（时间线拿到的是同一批读数）。
    const kinds = detail!.events.map((event) => event.kind);
    expect(kinds.filter((kind) => kind === "warrantyRaised")).toHaveLength(2);
  });

  it("查库次数不随全表账本分录数增长（#3576）：加 100 条别的 Job 的分录前后整份 repo 调用一致、输出相同；listLedgerEntries 0 次、listLedgerEntriesForJobs 恰好 1 次且只传本 Job", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    await grabJob(repo, job.id);
    const counted = countingProxy(repo);
    const forJobsSpy = vi.spyOn(repo, "listLedgerEntriesForJobs");
    const run = async () => {
      counted.reset();
      return loadOperatorJobDetail(
        counted.proxy,
        job.id,
        NOW,
        disputesFor(repo).disputes,
      );
    };

    const first = await run();
    const few = { ...counted.calls };
    // #3576：账本按 Job 读——整表 listLedgerEntries 0 次，
    // listLedgerEntriesForJobs 恰好 1 次。
    expect(few.listLedgerEntries).toBeUndefined();
    expect(few.listLedgerEntriesForJobs).toBe(1);

    // 100 条别的 Job 的分录：直接落库（各挂一个本 Job 之外的噪声
    // jobId），详情不该把这些行读进来。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      await repo.appendLedgerEntry({
        at: new Date(NOW.getTime() + slot * 60_000),
        from: "REQUESTER:noise",
        to: `SECURED:noise-job-${slot}`,
        amount: 9000,
        jobId: `noise-job-${slot}`,
        memo: "Secured Amount",
      });
    }

    const second = await run();
    // 展示不变：整份 detail 与加噪声前一致（账本区块没有混进噪声行）。
    expect(second).toEqual(first);
    const many = { ...counted.calls };
    expect(many).toEqual(few);
    // 两轮各一次，传入的 jobIds 只含本 Job。
    expect(forJobsSpy).toHaveBeenCalledTimes(2);
    expect(forJobsSpy.mock.calls[0]![0]).toEqual([job.id]);
    expect(forJobsSpy.mock.calls[1]![0]).toEqual([job.id]);
  });
});
