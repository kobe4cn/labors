// workerCanSeeOpenJob 的逐条口径（#2267，#1492 拆 4/6）：对一张 Job
// 复刻 visibleOpenJobsForWorker 的过滤（app/auth/commands.ts）。去掉
// 任一条判断（没有资料、出 Service Area、缺 Credential、被 Block、
// 阶段 hidden、status 不是 open）都会让对应用例变红；查库次数固定、
// 不调 listOpenJobs 也各有断言。
import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES, snapshotOf } from "./category";
import { InMemoryRepository } from "./fakes";
import type { Job, NewJob } from "./ports";
import { workerCanSeeOpenJob } from "./worker-open-job-access";
import { countingProxy } from "../test/counting-proxy";
import { saveWorkerProfileFixture } from "../test/worker-routes";

const NOW = new Date("2026-12-19T08:00:00.000Z");
const REQUESTER_ID = "requester-1";
const WORKER_ID = "worker-1";

/** 在半径内（seedJobPhoto 同款地址：Mt Wellington，Ōtāhuhu 50km 覆盖）。 */
function openJobInput(overrides?: Partial<NewJob>): NewJob {
  return {
    requesterId: REQUESTER_ID,
    title: "Fridge move",
    description: { text: "Move the fridge downstairs", lang: "en" },
    price: 12000,
    timeWindow: {
      start: new Date("2027-01-08T20:00:00Z"),
      end: new Date("2027-01-08T22:00:00Z"),
    },
    status: "open",
    publishedAt: NOW,
    category: snapshotOf(PRESET_CATEGORIES[1]),
    addressSuburb: "Mt Wellington",
    addressCity: "Auckland",
    ...overrides,
  };
}

async function seedJob(
  repo: InMemoryRepository,
  overrides?: Partial<Job>,
): Promise<Job> {
  return repo.saveJob(openJobInput(overrides));
}

describe("workerCanSeeOpenJob", () => {
  it("资料、Service Area、Credential、Block、阶段都通过：可见", async () => {
    const repo = new InMemoryRepository();
    await repo.createUser({ id: REQUESTER_ID, phone: "+64219990001", role: "requester" });
    await repo.createUser({ id: WORKER_ID, phone: "+64219990002", role: "worker" });
    await saveWorkerProfileFixture(repo, WORKER_ID);
    const job = await seedJob(repo);
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(true);
    // 查库次数固定（不随数据量增长）：资料 1、标记 1、阶段 1；Job 不
    // 要求 Credential 时不查有效集合；绝不调 listOpenJobs（列表命令是
    // 全表过滤，这里只判一张）。
    expect(counting.calls).toEqual({
      getWorkerProfile: 1,
      getRequesterMark: 1,
      getJobOpenPhase: 1,
    });
  });

  it("没有 Worker 资料：不可见，只查资料一次就短路", async () => {
    const repo = new InMemoryRepository();
    const job = await seedJob(repo);
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(false);
    expect(counting.calls).toEqual({ getWorkerProfile: 1 });
  });

  it("出 Service Area（常驻 Christchurch）：不可见，只查资料一次就短路", async () => {
    const repo = new InMemoryRepository();
    await saveWorkerProfileFixture(repo, WORKER_ID, {
      suburb: "Riccarton",
      city: "Christchurch",
    });
    const job = await seedJob(repo);
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(false);
    expect(counting.calls).toEqual({ getWorkerProfile: 1 });
  });

  it("Job 要求 Credential、Worker 没有有效的：不可见，不再查标记与阶段", async () => {
    const repo = new InMemoryRepository();
    await saveWorkerProfileFixture(repo, WORKER_ID);
    // 持有的是别的类型（verified 且未过期）：缺 plumber 就是缺。
    await repo.createWorkerCredential({
      id: "wc-wrong-type",
      workerId: WORKER_ID,
      typeId: "electrician",
      licenceNumber: "LIC-electrician",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    const job = await seedJob(repo, { requiredCredentials: ["plumber"] });
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(false);
    expect(counting.calls).toEqual({
      getWorkerProfile: 1,
      listWorkerCredentials: 1,
    });
  });

  it("Job 要求 Credential、Worker 持有全部有效的：可见（有效集合只查一次）", async () => {
    const repo = new InMemoryRepository();
    await saveWorkerProfileFixture(repo, WORKER_ID);
    await repo.createWorkerCredential({
      id: "wc-plumber",
      workerId: WORKER_ID,
      typeId: "plumber",
      licenceNumber: "LIC-plumber",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    const job = await seedJob(repo, { requiredCredentials: ["plumber"] });
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(true);
    expect(counting.calls).toEqual({
      getWorkerProfile: 1,
      listWorkerCredentials: 1,
      getRequesterMark: 1,
      getJobOpenPhase: 1,
    });
  });

  it("被 Requester Block：不可见，先 Block 再阶段——不查阶段记录", async () => {
    const repo = new InMemoryRepository();
    await saveWorkerProfileFixture(repo, WORKER_ID);
    await repo.setRequesterMark(REQUESTER_ID, WORKER_ID, "block");
    const job = await seedJob(repo);
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(false);
    expect(counting.calls).toEqual({
      getWorkerProfile: 1,
      getRequesterMark: 1,
    });
  });

  it("Favorite 专属期内（favoriteUntil 在 now 之后）：Favorite 可见", async () => {
    const repo = new InMemoryRepository();
    await saveWorkerProfileFixture(repo, WORKER_ID);
    await repo.setRequesterMark(REQUESTER_ID, WORKER_ID, "favorite");
    const job = await seedJob(repo);
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date(NOW.getTime() + 30 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 90 * 60_000),
    });
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(true);
    expect(counting.calls).toEqual({
      getWorkerProfile: 1,
      getRequesterMark: 1,
      getJobOpenPhase: 1,
    });
  });

  it("Favorite 专属期内的非 Favorite（阶段 hidden）：不可见", async () => {
    const repo = new InMemoryRepository();
    await saveWorkerProfileFixture(repo, WORKER_ID);
    const job = await seedJob(repo);
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date(NOW.getTime() + 30 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 90 * 60_000),
    });
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(false);
    expect(counting.calls).toEqual({
      getWorkerProfile: 1,
      getRequesterMark: 1,
      getJobOpenPhase: 1,
    });
  });

  it("Priority Window 内的无 Tier 非 Favorite（waiting）：可见", async () => {
    const repo = new InMemoryRepository();
    await saveWorkerProfileFixture(repo, WORKER_ID);
    const job = await seedJob(repo);
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date(NOW.getTime() - 30 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 30 * 60_000),
    });
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(true);
  });

  it("status 不是 open（如 Grab 后）：不可见，一次库查都不做", async () => {
    const repo = new InMemoryRepository();
    await saveWorkerProfileFixture(repo, WORKER_ID);
    const job = await seedJob(repo, { status: "grabbed" });
    const counting = countingProxy(repo);

    await expect(
      workerCanSeeOpenJob(counting.proxy, job, WORKER_ID, NOW),
    ).resolves.toBe(false);
    expect(counting.calls).toEqual({});
  });
});
