import { describe, expect, it } from "vitest";

import {
  identityStatusFromLatest,
  identityStatusOf,
  InMemoryIdentityVerificationStore,
  loadIdentityStatus,
  type IdentityVerification,
} from "./identity-verification";
import { countingProxy } from "../test/counting-proxy";
import {
  ID_NUMBER_ENC,
  identityVerificationStoreContract,
  LEGAL_NAME_ENC,
} from "./identity-verification-contract";

// 每条用例 make() 一个全新实例：内存状态互不串（PG 侧由 reset 清表）。
identityVerificationStoreContract("InMemoryIdentityVerificationStore", async () => {
  const store = new InMemoryIdentityVerificationStore();
  return { store, reset: async () => {} };
});

/** 状态推导纯函数（#2531）：直接构造记录数组，seq 决定记录新旧。 */
describe("identityStatusOf", () => {
  // 写死的「今天」：过期判定是 expiresOn < today（字符串比较，YYYY-MM-DD）。
  const TODAY = "2027-01-15";

  /** 推导用记录：只填推导需要的字段，其余字段不影响结论。 */
  function recordFor(
    overrides: Partial<IdentityVerification> & { seq: number },
  ): IdentityVerification {
    return {
      id: `iv-${overrides.seq}`,
      workerId: "worker-1",
      documentType: "nz_driver_licence",
      expiresOn: "2027-06-30",
      idPhotoRef: `identity/id-photo-${overrides.seq}.jpg`,
      selfieRef: `identity/selfie-${overrides.seq}.jpg`,
      status: "pending",
      submittedAt: new Date("2026-12-11T08:00:00.000Z"),
      ...overrides,
    };
  }

  it("没有记录：none，不带头像", () => {
    expect(identityStatusOf([], TODAY)).toEqual({ status: "none" });
  });

  it("待审核：最新一条 pending", () => {
    expect(identityStatusOf([recordFor({ seq: 1 })], TODAY)).toEqual({
      status: "pending",
    });
  });

  it("已通过：verified 且未过期，头像取这条记录的自拍", () => {
    expect(identityStatusOf([recordFor({ seq: 1, status: "verified" })], TODAY)).toEqual({
      status: "verified",
      avatarRef: "identity/selfie-1.jpg",
    });
  });

  it("已驳回：最新一条 rejected 且没有通过记录，不带头像", () => {
    expect(identityStatusOf([recordFor({ seq: 1, status: "rejected" })], TODAY)).toEqual({
      status: "rejected",
    });
  });

  it("已过期：最新一条 verified 但有效期是昨天（expiresOn < today）", () => {
    const summary = identityStatusOf(
      [recordFor({ seq: 1, status: "verified", expiresOn: "2027-01-14" })],
      TODAY,
    );
    expect(summary.status).toBe("expired");
    // 头像只要有一条 verified 记录（含已过期的）就带。
    expect(summary.avatarRef).toBe("identity/selfie-1.jpg");
  });

  it("有效期当天仍算通过（expiresOn === today）", () => {
    expect(
      identityStatusOf(
        [recordFor({ seq: 1, status: "verified", expiresOn: "2027-01-15" })],
        TODAY,
      ),
    ).toEqual({ status: "verified", avatarRef: "identity/selfie-1.jpg" });
  });

  it("通过后重新提交待审核仍算通过，并带 pendingResubmission", () => {
    const summary = identityStatusOf(
      [
        recordFor({ seq: 1, status: "verified" }),
        recordFor({ seq: 2, status: "pending" }),
      ],
      TODAY,
    );
    expect(summary).toEqual({
      status: "verified",
      avatarRef: "identity/selfie-1.jpg",
      pendingResubmission: true,
    });
  });

  it("重新提交被驳回仍保留旧的通过（不带 pendingResubmission）", () => {
    const summary = identityStatusOf(
      [
        recordFor({ seq: 1, status: "verified" }),
        recordFor({ seq: 2, status: "rejected" }),
      ],
      TODAY,
    );
    expect(summary).toEqual({
      status: "verified",
      avatarRef: "identity/selfie-1.jpg",
    });
  });

  it("当前头像取最新一条 verified 记录的 selfieRef（多条 verified）", () => {
    const summary = identityStatusOf(
      [
        recordFor({ seq: 1, status: "verified", expiresOn: "2027-01-14" }),
        recordFor({ seq: 2, status: "verified" }),
      ],
      TODAY,
    );
    expect(summary).toEqual({ status: "verified", avatarRef: "identity/selfie-2.jpg" });
  });

  it("记录不按 seq 排序也能推导：数组顺序不影响结论", () => {
    const summary = identityStatusOf(
      [
        recordFor({ seq: 2, status: "pending" }),
        recordFor({ seq: 1, status: "verified" }),
      ],
      TODAY,
    );
    expect(summary).toEqual({
      status: "verified",
      avatarRef: "identity/selfie-1.jpg",
      pendingResubmission: true,
    });
  });

  it("旧的通过已过期、重新提交待审核：状态回到 pending，头像仍是旧自拍", () => {
    const summary = identityStatusOf(
      [
        recordFor({ seq: 1, status: "verified", expiresOn: "2027-01-14" }),
        recordFor({ seq: 2 }),
      ],
      TODAY,
    );
    expect(summary).toEqual({ status: "pending", avatarRef: "identity/selfie-1.jpg" });
  });

  it("拒绝记录在有效通过之后不影响头像：头像仍取最新 verified", () => {
    const summary = identityStatusOf(
      [
        recordFor({ seq: 1, status: "verified" }),
        recordFor({ seq: 2, status: "rejected" }),
        recordFor({ seq: 3, status: "verified" }),
      ],
      TODAY,
    );
    expect(summary).toEqual({ status: "verified", avatarRef: "identity/selfie-3.jpg" });
  });
});

/** 只凭最新一条与 verifiedWorkerIds 推导（#2541 Worker 核验页）。 */
describe("identityStatusFromLatest", () => {
  it("没有记录且不在已通过集合：none", () => {
    expect(identityStatusFromLatest(undefined, false)).toEqual({ status: "none" });
  });

  it("最新一条 pending、未通过过：pending", () => {
    expect(identityStatusFromLatest({ status: "pending" }, false)).toEqual({
      status: "pending",
    });
  });

  it("最新一条 rejected、未通过：rejected", () => {
    expect(identityStatusFromLatest({ status: "rejected" }, false)).toEqual({
      status: "rejected",
    });
  });

  it("最新一条 verified 但不在已通过集合（已过期）：expired", () => {
    expect(identityStatusFromLatest({ status: "verified" }, false)).toEqual({
      status: "expired",
    });
  });

  it("在已通过集合、最新一条 verified：verified，不带 pendingResubmission", () => {
    expect(identityStatusFromLatest({ status: "verified" }, true)).toEqual({
      status: "verified",
    });
  });

  it("在已通过集合、最新一条 pending（重新提交）：verified 且 pendingResubmission", () => {
    expect(identityStatusFromLatest({ status: "pending" }, true)).toEqual({
      status: "verified",
      pendingResubmission: true,
    });
  });

  it("在已通过集合、最新一条 rejected（重新提交被驳回）：仍是 verified", () => {
    expect(identityStatusFromLatest({ status: "rejected" }, true)).toEqual({
      status: "verified",
    });
  });
});

/** 按 Worker 查当前状态（#2520）：两次并行查询，today 决定是否过期。 */
describe("loadIdentityStatus", () => {
  const TODAY = "2027-01-15";

  async function submitFor(
    store: InMemoryIdentityVerificationStore,
    id: string,
    expiresOn = "2027-06-30",
  ) {
    const result = await store.submit({
      id,
      workerId: "worker-1",
      documentType: "nz_driver_licence",
      expiresOn,
      idPhotoRef: `identity/${id}-id.jpg`,
      selfieRef: `identity/${id}-selfie.jpg`,
      submittedAt: new Date("2027-01-01T00:00:00Z"),
    });
    if (!result.ok) throw new Error("submit 应该成功");
  }

  async function reviewOf(store: InMemoryIdentityVerificationStore, id: string, verified: boolean) {
    const result = await store.review(id, {
      verified,
      reviewerId: "op-1",
      at: new Date("2027-01-02T00:00:00Z"),
      ...(verified ? { legalNameEnc: LEGAL_NAME_ENC, idNumberEnc: ID_NUMBER_ENC } : { reason: "模糊" }),
    });
    if (!result.ok) throw new Error("review 应该成功");
  }

  it("没有记录：none", async () => {
    const store = new InMemoryIdentityVerificationStore();
    expect(await loadIdentityStatus(store, "worker-1", TODAY)).toEqual({ status: "none" });
  });

  it("已提交待审核：pending", async () => {
    const store = new InMemoryIdentityVerificationStore();
    await submitFor(store, "iv-1");
    expect(await loadIdentityStatus(store, "worker-1", TODAY)).toEqual({ status: "pending" });
  });

  it("被驳回：rejected", async () => {
    const store = new InMemoryIdentityVerificationStore();
    await submitFor(store, "iv-1");
    await reviewOf(store, "iv-1", false);
    expect(await loadIdentityStatus(store, "worker-1", TODAY)).toEqual({ status: "rejected" });
  });

  it("通过且未过期：verified", async () => {
    const store = new InMemoryIdentityVerificationStore();
    await submitFor(store, "iv-1");
    await reviewOf(store, "iv-1", true);
    expect(await loadIdentityStatus(store, "worker-1", TODAY)).toEqual({ status: "verified" });
  });

  it("通过但证件有效期早于 today：expired；有效期就是 today 仍算 verified", async () => {
    const store = new InMemoryIdentityVerificationStore();
    await submitFor(store, "iv-1", TODAY);
    await reviewOf(store, "iv-1", true);
    expect(await loadIdentityStatus(store, "worker-1", TODAY)).toEqual({ status: "verified" });
    expect(await loadIdentityStatus(store, "worker-1", "2027-01-16")).toEqual({
      status: "expired",
    });
  });

  it("已通过后重新提交待审核：verified 且 pendingResubmission", async () => {
    const store = new InMemoryIdentityVerificationStore();
    await submitFor(store, "iv-1");
    await reviewOf(store, "iv-1", true);
    await submitFor(store, "iv-2");
    expect(await loadIdentityStatus(store, "worker-1", TODAY)).toEqual({
      status: "verified",
      pendingResubmission: true,
    });
  });

  it("只查 latestFor、verifiedWorkerIds 各一次，且只查这个 Worker", async () => {
    const counting = countingProxy(new InMemoryIdentityVerificationStore());
    await loadIdentityStatus(counting.proxy, "worker-1", TODAY);
    expect(counting.calls).toEqual({ latestFor: 1, verifiedWorkerIds: 1 });
  });
});
