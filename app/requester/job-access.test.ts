// loadRequesterJobAccess（#767 拆 2）的归属门规则：本人放行；Organization
// 名下的单实时查成员关系，admin / member 都放行并带 onBehalfOf；非成员、
// 被移出的 Member、别人的个人单（requesterId 不是合法 orgId）、不存在的
// id 一律 undefined（调用方据此抛与「不存在」同一个 404，ADR 0007）。
import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryRepository } from "../core/fakes";
import { loadRequesterJobAccess } from "./job-access";

const TIME_WINDOW = {
  start: new Date("2027-01-08T20:00:00Z"),
  end: new Date("2027-01-08T22:00:00Z"),
};

let repo: InMemoryRepository;
let orgId: string;

beforeEach(async () => {
  repo = new InMemoryRepository();
  await repo.createUser({
    id: "requester-1",
    phone: "+64210000001",
    role: "requester",
  });
  await repo.createUser({
    id: "requester-2",
    phone: "+64210000009",
    role: "requester",
  });
  const org = await repo.createOrganizationWithAdmin(
    {
      name: "Acme Ltd",
      nzbn: "1234567890123",
      createdAt: new Date("2027-01-01T00:00:00Z"),
    },
    "requester-1",
  );
  orgId = org.id;
});

/** requester-1 的个人单（12000 分）与 Organization 名下的单（8000 分）。 */
async function seedJobs() {
  const mine = await repo.saveJob({
    requesterId: "requester-1",
    title: "My personal job",
    description: { text: "Mine", lang: "en" },
    price: 12000,
    timeWindow: TIME_WINDOW,
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
  const orgJob = await repo.saveJob({
    requesterId: orgId,
    title: "Org-owned job",
    description: { text: "For members", lang: "en" },
    price: 8000,
    timeWindow: TIME_WINDOW,
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
  return { mine, orgJob };
}

/** 别的 Requester 的个人单：requesterId 是 user id，不是合法 orgId。 */
async function seedOthersPersonalJob() {
  return repo.saveJob({
    requesterId: "requester-2",
    title: "Someone else's job",
    description: { text: "Not yours", lang: "en" },
    price: 9000,
    timeWindow: TIME_WINDOW,
    status: "open",
    publishedAt: new Date("2027-01-01T00:00:00Z"),
  });
}

describe("loadRequesterJobAccess", () => {
  it("本人的单：放行，onBehalfOf 为 undefined，行按本人取", async () => {
    const { mine } = await seedJobs();

    const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, mine.id);

    expect(access).toBeDefined();
    expect(access!.job.id).toBe(mine.id);
    expect(access!.onBehalfOf).toBeUndefined();
    expect(access!.row.title).toBe("My personal job");
    expect(access!.row.jobPriceCents).toBe(12000);
  });

  it("admin：Organization 的单放行，onBehalfOf 是 orgId，行按 Organization 取", async () => {
    const { orgJob } = await seedJobs();

    const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, orgJob.id);

    expect(access).toBeDefined();
    expect(access!.onBehalfOf).toBe(orgId);
    expect(access!.row.title).toBe("Org-owned job");
    expect(access!.row.jobPriceCents).toBe(8000);
  });

  it("普通 member：同样放行并带 onBehalfOf", async () => {
    const { orgJob } = await seedJobs();
    await repo.addOrganizationMember({
      orgId,
      userId: "requester-2",
      role: "member",
    });

    const access = await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id);

    expect(access).toBeDefined();
    expect(access!.onBehalfOf).toBe(orgId);
    expect(access!.row.id).toBe(orgJob.id);
  });

  it("非成员：undefined（响应可与其余 404 同一处理）", async () => {
    const { orgJob } = await seedJobs();

    const access = await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id);

    expect(access).toBeUndefined();
  });

  it("被移出 Organization 的成员：undefined（成员关系实时查，不缓存）", async () => {
    const { orgJob } = await seedJobs();
    await repo.addOrganizationMember({
      orgId,
      userId: "requester-2",
      role: "member",
    });
    expect(
      await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id),
    ).toBeDefined();

    await repo.removeOrganizationMember(orgId, "requester-2");

    expect(
      await loadRequesterJobAccess(repo, { id: "requester-2" }, orgJob.id),
    ).toBeUndefined();
  });

  it("requesterId 是别人的 user id（不是合法 orgId）：undefined", async () => {
    const theirs = await seedOthersPersonalJob();

    const access = await loadRequesterJobAccess(repo, { id: "requester-1" }, theirs.id);

    expect(access).toBeUndefined();
  });

  it("不存在的 jobId：undefined", async () => {
    await seedJobs();

    expect(
      await loadRequesterJobAccess(repo, { id: "requester-1" }, "nonexistent"),
    ).toBeUndefined();
  });
});
