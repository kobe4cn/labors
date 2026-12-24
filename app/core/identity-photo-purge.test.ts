import { afterEach, describe, expect, it, vi } from "vitest";

import { InMemoryPhotoStore } from "./fakes/photo-store";
import {
  idPhotoPurgeCutoff,
  identityPhotoPurgeRule,
} from "./identity-photo-purge";
import {
  InMemoryIdentityVerificationStore,
  type IdentityVerification,
} from "./identity-verification";
import { ID_NUMBER_ENC, LEGAL_NAME_ENC } from "./identity-verification-contract";

/**
 * 证件照保留规则的规则单测（#2524）：InMemory 存储与内存照片存储。
 * 跨表口径（Assignment / Dispute / Warranty 的活动时间与未结案件）在
 * PG 专属用例（postgres-repository.test.ts）覆盖；这里锁规则流程本身：
 * 删除顺序（先删照片、后写标记）、失败隔离、日志口径与 cutoff 边界。
 */

const REVIEWED_AT = new Date("2026-12-11T09:00:00.000Z");

/** 提交并通过一条核验，把两张照片放进内存照片存储，返回两个 ref。 */
async function verifiedWorkerWithPhotos(
  store: InMemoryIdentityVerificationStore,
  photos: InMemoryPhotoStore,
  workerId: string,
  id: string,
  proofRef?: string,
): Promise<{ idPhotoRef: string; selfieRef: string; workRightsProofRef?: string }> {
  // InMemoryPhotoStore 的 put 返回自增 ref：把返回值写进核验记录，记录
  // 里的 ref 就指向照片存储里真实存在的对象（删除前后都能查）。
  const idPhotoRef = await photos.put(`id-photo-bytes-${id}`, "image/jpeg");
  const selfieRef = await photos.put(`selfie-bytes-${id}`, "image/jpeg");
  const submitted = await store.submit({
    id,
    workerId,
    documentType: proofRef === undefined ? "nz_driver_licence" : "passport",
    expiresOn: "2030-06-30",
    idPhotoRef,
    selfieRef,
    submittedAt: new Date(REVIEWED_AT.getTime() - 3_600_000),
    // 证明文件与证件照同一保留规则（#2755）：带 proofRef 的提交是护照件
    // + citizen（证明 ref 在 Store 层不校验形状，这里用真实存在的对象）。
    ...(proofRef === undefined
      ? {}
      : { workRightsType: "citizen" as const, workRightsProofRef: proofRef }),
  });
  if (!submitted.ok) throw new Error("submit 应该成功");
  const reviewed = await store.review(id, {
    verified: true,
    reviewerId: "operator-1",
    at: REVIEWED_AT,
    legalNameEnc: LEGAL_NAME_ENC,
    idNumberEnc: ID_NUMBER_ENC,
  });
  if (!reviewed.ok) throw new Error("review 应该成功");
  return proofRef === undefined
    ? { idPhotoRef, selfieRef }
    : { idPhotoRef, selfieRef, workRightsProofRef: proofRef };
}

describe("identityPhotoPurgeRule", () => {
  /** 满 12 个月的「现在」：cutoff 恰好等于审核时间的下一刻起算成批。 */
  const NOW_DUE = new Date("2027-12-12T00:00:00.000Z");
  /** 差一天的「现在」：cutoff 比审核时间早一天的同刻。 */
  const NOW_ONE_DAY_SHORT = new Date("2027-12-10T09:00:00.000Z");

  it("满 12 个月的 Worker：证件照从 PhotoStore 删除、写 id_photo_deleted_at；核验结果、证件类型、有效期、密文、审核记录不变，自拍仍在", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const { idPhotoRef, selfieRef } = await verifiedWorkerWithPhotos(
      store,
      photos,
      "worker-1",
      "iv-1",
    );

    await identityPhotoPurgeRule({ store, photos })(NOW_DUE);

    // 证件照对象已删，自拍（头像）仍在
    expect(await photos.get(idPhotoRef)).toBeUndefined();
    expect(await photos.get(selfieRef)).toBeDefined();
    // 删除时刻写成规则的 now；id_photo_ref / selfie_ref 列不清（ADR 0021）
    const after: IdentityVerification | undefined = await store.latestFor("worker-1");
    expect(after?.idPhotoDeletedAt?.getTime()).toBe(NOW_DUE.getTime());
    expect(after?.idPhotoRef).toBe(idPhotoRef);
    expect(after?.selfieRef).toBe(selfieRef);
    // 其余字段全部不变
    expect(after?.status).toBe("verified");
    expect(after?.documentType).toBe("nz_driver_licence");
    expect(after?.expiresOn).toBe("2030-06-30");
    expect(after?.legalNameEnc).toBe(LEGAL_NAME_ENC);
    expect(after?.idNumberEnc).toBe(ID_NUMBER_ENC);
    expect(after?.reviewedBy).toBe("operator-1");
    expect(after?.reviewedAt?.getTime()).toBe(REVIEWED_AT.getTime());
  });

  it("差一天不满 12 个月的不动：照片还在、不写删除时刻", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const { idPhotoRef } = await verifiedWorkerWithPhotos(
      store,
      photos,
      "worker-1",
      "iv-1",
    );

    await identityPhotoPurgeRule({ store, photos })(NOW_ONE_DAY_SHORT);

    expect(await photos.get(idPhotoRef)).toBeDefined();
    expect((await store.latestFor("worker-1"))?.idPhotoDeletedAt).toBeUndefined();
  });

  // 工作权利证明与证件照同一保留规则（#2755，ADR 0023）：满 12 个月
  // 一起删、差一天都不动、暂停标记同样挡住证明的删除。
  it("满 12 个月的 Worker：工作权利证明从 PhotoStore 删除、写 work_rights_proof_deleted_at；自拍、核验结果、工作权利类型、到期日、密文、审核记录不变", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const proofRef = await photos.put(`proof-bytes-iv-1`, "image/jpeg");
    const { idPhotoRef, selfieRef } = await verifiedWorkerWithPhotos(
      store,
      photos,
      "worker-1",
      "iv-1",
      proofRef,
    );

    await identityPhotoPurgeRule({ store, photos })(NOW_DUE);

    // 证明文件与证件照对象都已删，自拍（头像）仍在
    expect(await photos.get(proofRef)).toBeUndefined();
    expect(await photos.get(idPhotoRef)).toBeUndefined();
    expect(await photos.get(selfieRef)).toBeDefined();
    // 删除时刻写成规则的 now；work_rights_proof_ref 列不清（ADR 0023）
    const after: IdentityVerification | undefined = await store.latestFor("worker-1");
    expect(after?.workRightsProofDeletedAt?.getTime()).toBe(NOW_DUE.getTime());
    expect(after?.workRightsProofRef).toBe(proofRef);
    // 其余字段全部不变
    expect(after?.status).toBe("verified");
    expect(after?.documentType).toBe("passport");
    expect(after?.workRightsType).toBe("citizen");
    expect(after?.expiresOn).toBe("2030-06-30");
    expect(after?.legalNameEnc).toBe(LEGAL_NAME_ENC);
    expect(after?.idNumberEnc).toBe(ID_NUMBER_ENC);
    expect(after?.reviewedBy).toBe("operator-1");
    expect(after?.reviewedAt?.getTime()).toBe(REVIEWED_AT.getTime());
  });

  it("证明版本：差一天不满 12 个月的不动——证明对象还在、不写 work_rights_proof_deleted_at", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const proofRef = await photos.put(`proof-bytes-iv-1`, "image/jpeg");
    await verifiedWorkerWithPhotos(store, photos, "worker-1", "iv-1", proofRef);

    await identityPhotoPurgeRule({ store, photos })(NOW_ONE_DAY_SHORT);

    expect(await photos.get(proofRef)).toBeDefined();
    expect(
      (await store.latestFor("worker-1"))?.workRightsProofDeletedAt,
    ).toBeUndefined();
    expect((await store.latestFor("worker-1"))?.idPhotoDeletedAt).toBeUndefined();
  });

  it("证明版本：有「调查中」标记的不删证明；取消标记后下一轮删除", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const proofRef = await photos.put(`proof-bytes-iv-1`, "image/jpeg");
    await verifiedWorkerWithPhotos(store, photos, "worker-1", "iv-1", proofRef);
    await store.setRetentionHold("worker-1", {
      reason: "Police request under investigation",
      by: "operator-1",
      at: new Date("2027-01-01T00:00:00.000Z"),
    });

    await identityPhotoPurgeRule({ store, photos })(NOW_DUE);
    expect(await photos.get(proofRef)).toBeDefined();
    expect(
      (await store.latestFor("worker-1"))?.workRightsProofDeletedAt,
    ).toBeUndefined();

    await store.clearRetentionHold("worker-1");
    await identityPhotoPurgeRule({ store, photos })(NOW_DUE);
    expect(await photos.get(proofRef)).toBeUndefined();
    expect(
      (await store.latestFor("worker-1"))?.workRightsProofDeletedAt?.getTime(),
    ).toBe(NOW_DUE.getTime());
  });

  it("证件照已删、证明未删的 Worker 仍是候选：下一轮只删证明", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const proofRef = await photos.put(`proof-bytes-iv-1`, "image/jpeg");
    const { idPhotoRef } = await verifiedWorkerWithPhotos(
      store,
      photos,
      "worker-1",
      "iv-1",
      proofRef,
    );
    // 上一轮（或旧逻辑）已删证件照、写了 id_photo_deleted_at，证明还没删
    await store.markIdPhotoDeleted("iv-1", new Date("2027-12-01T00:00:00.000Z"));
    expect(await photos.get(idPhotoRef)).toBeDefined();

    await identityPhotoPurgeRule({ store, photos })(NOW_DUE);

    expect(await photos.get(proofRef)).toBeUndefined();
    expect(
      (await store.latestFor("worker-1"))?.workRightsProofDeletedAt?.getTime(),
    ).toBe(NOW_DUE.getTime());
    // 已删的证件照不动：不覆盖第一次的删除时间
    expect(
      (await store.latestFor("worker-1"))?.idPhotoDeletedAt?.getTime(),
    ).toBe(new Date("2027-12-01T00:00:00.000Z").getTime());
  });

  it("没有证明文件的记录不报错：delete 只按证件照调用，次数与参数都对", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const { idPhotoRef, selfieRef } = await verifiedWorkerWithPhotos(
      store,
      photos,
      "worker-1",
      "iv-1",
    );
    const deleteSpy = vi.spyOn(photos, "delete");
    await expect(
      identityPhotoPurgeRule({ store, photos })(NOW_DUE),
    ).resolves.toBeUndefined();

    // 恰好一次、只删证件照：自拍与不存在证明的记录都不会触发多余 delete
    //（断言要在 mockRestore 之前：restore 会清调用记录）
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith(idPhotoRef);
    deleteSpy.mockRestore();
    expect(await photos.get(idPhotoRef)).toBeUndefined();
    expect(await photos.get(selfieRef)).toBeDefined();
    expect((await store.latestFor("worker-1"))?.idPhotoDeletedAt?.getTime()).toBe(
      NOW_DUE.getTime(),
    );
  });

  it("有「调查中」标记的不动；取消标记后下一轮删除", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const { idPhotoRef } = await verifiedWorkerWithPhotos(
      store,
      photos,
      "worker-1",
      "iv-1",
    );
    await store.setRetentionHold("worker-1", {
      reason: "Police request under investigation",
      by: "operator-1",
      at: new Date("2027-01-01T00:00:00.000Z"),
    });

    await identityPhotoPurgeRule({ store, photos })(NOW_DUE);
    expect(await photos.get(idPhotoRef)).toBeDefined();
    expect((await store.latestFor("worker-1"))?.idPhotoDeletedAt).toBeUndefined();

    await store.clearRetentionHold("worker-1");
    await identityPhotoPurgeRule({ store, photos })(NOW_DUE);
    expect(await photos.get(idPhotoRef)).toBeUndefined();
    expect((await store.latestFor("worker-1"))?.idPhotoDeletedAt?.getTime()).toBe(
      NOW_DUE.getTime(),
    );
  });

  it("一个 Worker 的照片删除失败不影响其他 Worker：失败者不写删除时刻、下一轮重试成功；日志只写 workerId 和错误类型、不含 ref", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const first = await verifiedWorkerWithPhotos(store, photos, "worker-1", "iv-1");
    const second = await verifiedWorkerWithPhotos(store, photos, "worker-2", "iv-2");
    const third = await verifiedWorkerWithPhotos(store, photos, "worker-3", "iv-3");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const realDelete = photos.delete.bind(photos);
    const deleteSpy = vi
      .spyOn(photos, "delete")
      .mockImplementation(async (ref: string) => {
        if (ref === first.idPhotoRef) throw new TypeError("boom");
        await realDelete(ref);
      });

    try {
      await identityPhotoPurgeRule({ store, photos })(NOW_DUE);
    } finally {
      deleteSpy.mockRestore();
    }

    // 其他两个 Worker 照删
    expect((await store.latestFor("worker-2"))?.idPhotoDeletedAt?.getTime()).toBe(
      NOW_DUE.getTime(),
    );
    expect(await photos.get(second.idPhotoRef)).toBeUndefined();
    expect((await store.latestFor("worker-3"))?.idPhotoDeletedAt?.getTime()).toBe(
      NOW_DUE.getTime(),
    );
    expect(await photos.get(third.idPhotoRef)).toBeUndefined();
    // 失败的 Worker：照片还在、没有删除时刻（先删照片后写标记——标记
    // 不会先落）
    expect(await photos.get(first.idPhotoRef)).toBeDefined();
    expect((await store.latestFor("worker-1"))?.idPhotoDeletedAt).toBeUndefined();

    // 日志：恰好一次，完整文案只有 workerId 与错误类型，没有 ref 和 message
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "identity photo purge failed for worker worker-1: TypeError",
    );
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(first.idPhotoRef);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("boom");

    // 下一轮重试成功
    errorSpy.mockClear();
    await identityPhotoPurgeRule({ store, photos })(NOW_DUE);
    expect(await photos.get(first.idPhotoRef)).toBeUndefined();
    expect((await store.latestFor("worker-1"))?.idPhotoDeletedAt?.getTime()).toBe(
      NOW_DUE.getTime(),
    );
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("候选查询抛错：记日志后整轮返回，不删任何照片、不写任何标记", async () => {
    const store = new InMemoryIdentityVerificationStore();
    const photos = new InMemoryPhotoStore();
    const { idPhotoRef } = await verifiedWorkerWithPhotos(
      store,
      photos,
      "worker-1",
      "iv-1",
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const querySpy = vi
      .spyOn(store, "idPhotoPurgeDueWorkerIds")
      .mockRejectedValue(new TypeError("boom"));

    try {
      // 不抛出规则（会中断同一轮里排在后面的规则）
      await expect(
        identityPhotoPurgeRule({ store, photos })(NOW_DUE),
      ).resolves.toBeUndefined();
    } finally {
      querySpy.mockRestore();
    }

    expect(await photos.get(idPhotoRef)).toBeDefined();
    expect((await store.latestFor("worker-1"))?.idPhotoDeletedAt).toBeUndefined();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "identity photo purge candidate query failed: TypeError",
    );
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(idPhotoRef);
    errorSpy.mockRestore();
  });
});

describe("idPhotoPurgeCutoff", () => {
  it.each([
    [
      "普通日期：now 往前 12 个 UTC 日历月",
      "2027-12-12T00:00:00.000Z",
      "2026-12-12T00:00:00.000Z",
    ],
    [
      "保留月内时分秒毫秒",
      "2027-06-15T10:30:45.123Z",
      "2026-06-15T10:30:45.123Z",
    ],
    [
      "2 月 28 日回退落在闰日",
      "2025-02-28T12:00:00.000Z",
      "2024-02-28T12:00:00.000Z",
    ],
    [
      "闰日（2 月 29 日）回退一年退到 2 月 28 日：不溢出到 3 月 1 日（否则会早删一天）",
      "2024-02-29T12:00:00.000Z",
      "2023-02-28T12:00:00.000Z",
    ],
  ])("%s", (_label, now, expected) => {
    const input = new Date(now);
    const cutoff = idPhotoPurgeCutoff(input);
    expect(cutoff.toISOString()).toBe(new Date(expected).toISOString());
    // 纯函数：不改传入的 now
    expect(input.toISOString()).toBe(now);
  });
});
