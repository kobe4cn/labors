// paymentRecipientsFor 的单测（#3428）：付款 / 退款类通知的收件人——
// 个人单只发本人；企业单发发布 Member + 该企业全部管理员（去重，先
// 发布人、后管理员）。发送点的行为（confirmJobPayment / failJobPayment）
// 在 marketplace.test.ts。

import { describe, expect, it } from "vitest";

import { InMemoryRepository } from "../fakes";
import { paymentRecipientsFor } from "./shared";

const NOW = new Date("2026-12-29T08:00:00.000Z");

/**
 * 与 orgWithMembers（marketplace.test.ts）同构的最小夹具：creator 建组织
 * 并任 admin，admin2 是第二个管理员，m1 是普通 Member。
 */
async function setup() {
  const repo = new InMemoryRepository();
  const org = await repo.createOrganizationWithAdmin(
    { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
    "creator",
  );
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: "admin2",
    role: "admin",
  });
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: "m1",
    role: "member",
  });
  return { repo, org };
}

/** Organization 名下由 m1 发布的 Job（paymentRecipientsFor 只看 publishedBy）。 */
async function saveOrgJob(
  repo: InMemoryRepository,
  orgId: string,
  publishedBy?: string,
) {
  return repo.saveJob({
    requesterId: orgId,
    title: "Fix a leaky tap",
    description: { text: "Kitchen tap drips.", lang: "en" },
    price: 10_000,
    timeWindow: {
      start: new Date("2026-12-30T08:00:00.000Z"),
      end: new Date("2026-12-30T12:00:00.000Z"),
    },
    status: "pendingPayment",
    publishedAt: NOW,
    ...(publishedBy === undefined ? {} : { publishedBy }),
  });
}

describe("paymentRecipientsFor（#3428）", () => {
  it("企业单：发布 Member + 全部管理员，先发布人、后管理员（按加入顺序）", async () => {
    const { repo, org } = await setup();
    const job = await saveOrgJob(repo, org.id, "m1");

    await expect(
      paymentRecipientsFor({ repo }, org.id, job.id),
    ).resolves.toEqual(["m1", "creator", "admin2"]);
  });

  it("个人单：只发本人，条数不变", async () => {
    const { repo } = await setup();
    const job = await saveOrgJob(repo, "r1");

    await expect(paymentRecipientsFor({ repo }, "r1", job.id)).resolves.toEqual(
      ["r1"],
    );
  });

  it("发布人本人是管理员：去重后只发一条，先发布人、后其他管理员", async () => {
    const { repo, org } = await setup();
    const job = await saveOrgJob(repo, org.id, "admin2");

    await expect(
      paymentRecipientsFor({ repo }, org.id, job.id),
    ).resolves.toEqual(["admin2", "creator"]);
  });

  it("发布人已被移出企业：全部管理员各一条，不重复", async () => {
    const { repo, org } = await setup();
    const job = await saveOrgJob(repo, org.id, "m1");
    expect(await repo.removeOrganizationMember(org.id, "m1")).toBe("removed");

    await expect(
      paymentRecipientsFor({ repo }, org.id, job.id),
    ).resolves.toEqual(["creator", "admin2"]);
  });
});
