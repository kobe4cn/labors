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
): Promise<{ idPhotoRef: string; selfieRef: string }> {
  // InMemoryPhotoStore 的 put 返回自增 ref：把返回值写进核验记录，记录
  // 里的 ref 就指向照片存储里真实存在的对象（删除前后都能查）。
  const idPhotoRef = await photos.put(`id-photo-bytes-${id}`, "image/jpeg");
  const selfieRef = await photos.put(`selfie-bytes-${id}`, "image/jpeg");
  const submitted = await store.submit({
    id,
    workerId,
    documentType: "nz_driver_licence",
    expiresOn: "2030-06-30",
    idPhotoRef,
    selfieRef,
    submittedAt: new Date(REVIEWED_AT.getTime() - 3_600_000),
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
  return { idPhotoRef, selfieRef };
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
