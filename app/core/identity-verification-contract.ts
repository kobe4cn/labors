import { beforeEach, describe, expect, it } from "vitest";

import { emptyAndLong } from "../test/malicious-inputs";
import {
  identityStatusOf,
  type IdentityVerification,
  type IdentityVerificationReview,
  type IdentityVerificationStore,
  type IdentityVerificationSubmission,
} from "./identity-verification";

/**
 * IdentityVerificationStore 契约用例：同一套用例分别跑
 * InMemoryIdentityVerificationStore（app/core/identity-verification.test.ts）
 * 和 PostgresIdentityVerificationStore
 * （app/db/postgres-repository.test.ts，#129 守卫只允许该文件连测试库），证明两个实现
 * 行为一致（本票验收标准，照 disputeStoreContract 的先例）。本文件不是
 * 测试文件（名字不带 .test.），由各实现的测试文件调用。
 */

export interface IdentityVerificationStoreHandle {
  store: IdentityVerificationStore;
  /** 清掉上一条用例留下的记录（内存实现换新实例，PG TRUNCATE）。 */
  reset: () => Promise<void>;
}

const SUBMITTED_AT = new Date("2026-12-11T08:00:00.000Z");
const REVIEWED_AT = new Date("2026-12-11T09:00:00.000Z");
/**
 * 姓名与证件号的密文示例（假密文，不是真实姓名 / 证件号）。形状对齐
 * bank-account-crypto 的 `v<版本>:<iv>:<tag>:<data>`：missingCiphertextOf
 * 现在带密文格式守卫（#2531），不符合形状的通过审核会被拒，这里的假
 * 密文必须合格，否则所有通过用例都会变 missing-ciphertext。PG 专属用例
 * （postgres-repository.test.ts）造数据时也用这两个常量。
 */
export const LEGAL_NAME_ENC =
  "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:TGVnYWxOYW1lQ2lwaGVydGV4dA==";
export const ID_NUMBER_ENC =
  "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:SWROdW1iZXJDaXBoZXJ0ZXh0";
const REJECT_REASON = "Photo is too blurry to read the licence number";
/** 命中 findByPhotoRef 用的合法 photo ref（randomUUID 的小写 36 位 UUID 形状）。 */
const ID_PHOTO_REF = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
const SELFIE_REF = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
const NEW_SELFIE_REF = "c0a80101-0000-4000-8000-000000000001";
/** 写死的「今天」：配合 expiresOn 覆盖测试过期边界（昨天 / 当天）。 */
const TODAY = "2027-01-15";
const EXPIRES_YESTERDAY = "2027-01-14";
const EXPIRES_TODAY = "2027-01-15";

/** 提交并通过一条核验（写两项假密文），返回通过的记录；多个用例共用。 */
async function verify(
  store: IdentityVerificationStore,
  workerId: string,
  id: string,
  overrides?: Partial<IdentityVerificationSubmission>,
): Promise<IdentityVerification> {
  const submitted = await store.submit(submissionFor(workerId, id, overrides));
  if (!submitted.ok) throw new Error("submit 应该成功");
  const reviewed = await store.review(id, {
    verified: true,
    reviewerId: "operator-1",
    at: REVIEWED_AT,
    legalNameEnc: LEGAL_NAME_ENC,
    idNumberEnc: ID_NUMBER_ENC,
  });
  if (!reviewed.ok) throw new Error("review 应该成功");
  return reviewed.record;
}

function submissionFor(
  workerId: string,
  id: string,
  overrides?: Partial<IdentityVerificationSubmission>,
): IdentityVerificationSubmission {
  return {
    id,
    workerId,
    documentType: "nz_driver_licence",
    expiresOn: "2027-06-30",
    idPhotoRef: `identity/id-photo-${id}.jpg`,
    selfieRef: `identity/selfie-${id}.jpg`,
    submittedAt: SUBMITTED_AT,
    ...overrides,
  };
}

/** 记录的可空字段不写该键（对齐 PG 适配器），逐字段比对便于定位差异。 */
function expectSameRecord(
  actual: IdentityVerification | undefined,
  expected: IdentityVerification,
): void {
  expect(actual).toBeDefined();
  expect(actual?.id).toBe(expected.id);
  expect(actual?.workerId).toBe(expected.workerId);
  expect(actual?.documentType).toBe(expected.documentType);
  expect(actual?.expiresOn).toBe(expected.expiresOn);
  expect(actual?.idPhotoRef).toBe(expected.idPhotoRef);
  expect(actual?.selfieRef).toBe(expected.selfieRef);
  expect(actual?.status).toBe(expected.status);
  expect(actual?.rejectReason).toBe(expected.rejectReason);
  expect(actual?.reviewedBy).toBe(expected.reviewedBy);
  expect(actual?.reviewedAt?.getTime()).toBe(expected.reviewedAt?.getTime());
  expect(actual?.submittedAt.getTime()).toBe(expected.submittedAt.getTime());
  expect(actual?.idPhotoDeletedAt).toBe(expected.idPhotoDeletedAt);
  expect(actual?.legalNameEnc).toBe(expected.legalNameEnc);
  expect(actual?.idNumberEnc).toBe(expected.idNumberEnc);
}

export function identityVerificationStoreContract(
  name: string,
  make: () => Promise<IdentityVerificationStoreHandle>,
): void {
  describe(name, () => {
    let store: IdentityVerificationStore;
    let reset: () => Promise<void>;

    beforeEach(async () => {
      const handle = await make();
      store = handle.store;
      reset = handle.reset;
      await reset();
    });

    it("submit 写下 pending 记录，latestFor 取到它", async () => {
      const result = await store.submit(submissionFor("worker-1", "iv-1"));
      if (!result.ok) throw new Error("submit 应该成功");
      expect(result.record).toEqual({
        id: "iv-1",
        workerId: "worker-1",
        documentType: "nz_driver_licence",
        expiresOn: "2027-06-30",
        idPhotoRef: "identity/id-photo-iv-1.jpg",
        selfieRef: "identity/selfie-iv-1.jpg",
        status: "pending",
        submittedAt: SUBMITTED_AT,
        seq: expect.any(Number),
      });
      expectSameRecord(await store.latestFor("worker-1"), result.record);
    });

    it("latestFor 取 seq 最大的一条：驳回后重新提交取到新记录", async () => {
      const first = await store.submit(submissionFor("worker-1", "iv-1"));
      if (!first.ok) throw new Error("第一次 submit 应该成功");
      const rejected = await store.review("iv-1", {
        verified: false,
        reason: REJECT_REASON,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
      });
      expect(rejected.ok).toBe(true);
      const second = await store.submit(submissionFor("worker-1", "iv-2"));
      if (!second.ok) throw new Error("重新 submit 应该成功");
      const latest = await store.latestFor("worker-1");
      expect(latest?.id).toBe("iv-2");
      expect(latest?.status).toBe("pending");
      // 旧记录还在，seq 更小
      expect(latest?.seq).toBeGreaterThan(first.record.seq);
    });

    it("listPending 列出全部待审核记录，按提交顺序", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      await store.submit(submissionFor("worker-2", "iv-2"));
      const pending = await store.listPending();
      expect(pending.map((record) => record.id)).toEqual(["iv-1", "iv-2"]);
      // 审核通过一条后只剩另一条
      await store.review("iv-1", {
        verified: true,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
      });
      expect((await store.listPending()).map((record) => record.id)).toEqual([
        "iv-2",
      ]);
    });

    it("review 通过：写下两项密文、审核人和时刻", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const result = await store.review("iv-1", {
        verified: true,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
      });
      expect(result.ok).toBe(true);
      const latest = await store.latestFor("worker-1");
      expect(latest?.status).toBe("verified");
      expect(latest?.legalNameEnc).toBe(LEGAL_NAME_ENC);
      expect(latest?.idNumberEnc).toBe(ID_NUMBER_ENC);
      expect(latest?.reviewedBy).toBe("operator-1");
      expect(latest?.reviewedAt?.getTime()).toBe(REVIEWED_AT.getTime());
      expect(latest?.rejectReason).toBeUndefined();
    });

    it("review 驳回：写下理由，两项密文仍为空", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const result = await store.review("iv-1", {
        verified: false,
        reason: REJECT_REASON,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
      });
      expect(result.ok).toBe(true);
      const latest = await store.latestFor("worker-1");
      expect(latest?.status).toBe("rejected");
      expect(latest?.rejectReason).toBe(REJECT_REASON);
      expect(latest?.legalNameEnc).toBeUndefined();
      expect(latest?.idNumberEnc).toBeUndefined();
      expect(latest?.reviewedBy).toBe("operator-1");
      expect(latest?.reviewedAt?.getTime()).toBe(REVIEWED_AT.getTime());
    });

    it("review 驳回时传入的密文一律不落库：latestFor 读回两项仍为 undefined", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const result = await store.review("iv-1", {
        verified: false,
        reason: REJECT_REASON,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
      });
      expect(result.ok).toBe(true);
      const latest = await store.latestFor("worker-1");
      expect(latest?.status).toBe("rejected");
      expect(latest?.legalNameEnc).toBeUndefined();
      expect(latest?.idNumberEnc).toBeUndefined();
    });

    it.each([
      ["legalNameEnc 缺失", { legalNameEnc: undefined, idNumberEnc: ID_NUMBER_ENC }],
      ["legalNameEnc 是明文姓名不是密文", { legalNameEnc: "Jane Doe", idNumberEnc: ID_NUMBER_ENC }],
      ["idNumberEnc 缺失", { legalNameEnc: LEGAL_NAME_ENC, idNumberEnc: undefined }],
      // 空值 / 纯空白 / 超长串取共用恶意输入用例集的 emptyAndLong 类别
      // （app/test/malicious-inputs.ts）：密文格式守卫必须把明文挡在 Store 之外。
      ...emptyAndLong.flatMap(
        (malicious): [string, Partial<IdentityVerificationReview>][] => [
          [`legalNameEnc ${malicious.label}`, { legalNameEnc: malicious.value, idNumberEnc: ID_NUMBER_ENC }],
          [`idNumberEnc ${malicious.label}`, { legalNameEnc: LEGAL_NAME_ENC, idNumberEnc: malicious.value }],
        ],
      ),
    ])("通过时缺密文 / 密文格式不对（%s）返回 missing-ciphertext 且记录保持 pending", async (_label, ciphertext) => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const result = await store.review("iv-1", {
        verified: true,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        ...ciphertext,
      });
      expect(result).toEqual({ ok: false, error: "missing-ciphertext" });
      const latest = await store.latestFor("worker-1");
      expect(latest?.status).toBe("pending");
      expect(latest?.legalNameEnc).toBeUndefined();
      expect(latest?.idNumberEnc).toBeUndefined();
      expect(latest?.reviewedBy).toBeUndefined();
      expect(latest?.reviewedAt).toBeUndefined();
    });

    it("对已通过的记录再 review 返回 not-pending 且记录不变", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const approved = await store.review("iv-1", {
        verified: true,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
      });
      expect(approved.ok).toBe(true);
      const again = await store.review("iv-1", {
        verified: false,
        reason: REJECT_REASON,
        reviewerId: "operator-2",
        at: new Date("2026-12-11T10:00:00.000Z"),
      });
      expect(again).toEqual({ ok: false, error: "not-pending" });
      if (approved.ok) {
        expectSameRecord(await store.latestFor("worker-1"), approved.record);
      }
    });

    it("对已驳回的记录再 review 同样返回 not-pending", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const rejected = await store.review("iv-1", {
        verified: false,
        reason: REJECT_REASON,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
      });
      expect(rejected.ok).toBe(true);
      const again = await store.review("iv-1", {
        verified: true,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
      });
      expect(again).toEqual({ ok: false, error: "not-pending" });
      if (rejected.ok) {
        expectSameRecord(await store.latestFor("worker-1"), rejected.record);
      }
    });

    it("缺密文的通过先于查库校验：对已驳回的记录返回 missing-ciphertext 且记录不变", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const rejected = await store.review("iv-1", {
        verified: false,
        reason: REJECT_REASON,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
      });
      expect(rejected.ok).toBe(true);
      const again = await store.review("iv-1", {
        verified: true,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        legalNameEnc: LEGAL_NAME_ENC,
      });
      expect(again).toEqual({ ok: false, error: "missing-ciphertext" });
      if (rejected.ok) {
        expectSameRecord(await store.latestFor("worker-1"), rejected.record);
      }
    });

    it("review 不存在的记录返回 not-found", async () => {
      expect(await store.review("iv-missing", {
        verified: true,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
      })).toEqual({ ok: false, error: "not-found" });
    });

    it("同一 Worker 已有 pending 时再次 submit 返回 already-pending，且不写新记录", async () => {
      const first = await store.submit(submissionFor("worker-1", "iv-1"));
      expect(first.ok).toBe(true);
      const second = await store.submit(submissionFor("worker-1", "iv-2"));
      expect(second).toEqual({ ok: false, error: "already-pending" });
      const pending = await store.listPending();
      expect(pending.map((record) => record.id)).toEqual(["iv-1"]);
      if (first.ok) {
        expectSameRecord(await store.latestFor("worker-1"), first.record);
      }
    });

    it("另一个 Worker 提交不受已有 pending 影响；护照件同样收", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const other = await store.submit(
        submissionFor("worker-2", "iv-2", { documentType: "passport" }),
      );
      expect(other.ok).toBe(true);
      expect((await store.listPending()).map((record) => record.id)).toEqual([
        "iv-1",
        "iv-2",
      ]);
    });

    it("findByPhotoRef 命中证件照 ref 返回记录与 kind: id", async () => {
      const approved = await verify(store, "worker-1", "iv-1", {
        idPhotoRef: ID_PHOTO_REF,
        selfieRef: SELFIE_REF,
      });
      const found = await store.findByPhotoRef(ID_PHOTO_REF);
      expect(found?.kind).toBe("id");
      expectSameRecord(found?.record, approved);
    });

    it("findByPhotoRef 命中自拍 ref 返回记录与 kind: selfie", async () => {
      const approved = await verify(store, "worker-1", "iv-1", {
        idPhotoRef: ID_PHOTO_REF,
        selfieRef: SELFIE_REF,
      });
      const found = await store.findByPhotoRef(SELFIE_REF);
      expect(found?.kind).toBe("selfie");
      expectSameRecord(found?.record, approved);
    });

    it("findByPhotoRef 没命中返回 null：不存在的合法 ref 与形状不合格的 ref 都不查记录", async () => {
      await verify(store, "worker-1", "iv-1", {
        idPhotoRef: ID_PHOTO_REF,
        selfieRef: SELFIE_REF,
      });
      // 合法 UUID 形状但没有任何记录用过：null。
      expect(await store.findByPhotoRef(NEW_SELFIE_REF)).toBeNull();
      // 形状不合格（非 UUID）直接判没有——即使是已存记录的 ref
      //（submit 不校验 ref，形状守卫在读取这一侧）。
      const withPlainRefs = await store.submit(submissionFor("worker-2", "iv-2"));
      expect(withPlainRefs.ok).toBe(true);
      expect(await store.findByPhotoRef("identity/id-photo-iv-2.jpg")).toBeNull();
      expect(await store.findByPhotoRef("../../etc/passwd")).toBeNull();
      expect(await store.findByPhotoRef("")).toBeNull();
    });

    it("同一 ref 出现在多条记录时取 seq 最大的一条", async () => {
      // 重新提交复用同一张证件照上传 ref：读回的应是新记录。
      await verify(store, "worker-1", "iv-1", {
        idPhotoRef: ID_PHOTO_REF,
        selfieRef: SELFIE_REF,
      });
      const second = await store.submit(
        submissionFor("worker-1", "iv-2", { idPhotoRef: ID_PHOTO_REF, selfieRef: SELFIE_REF }),
      );
      if (!second.ok) throw new Error("重新 submit 应该成功");
      const found = await store.findByPhotoRef(ID_PHOTO_REF);
      expect(found?.kind).toBe("id");
      expectSameRecord(found?.record, second.record);
    });

    it("currentAvatarRef 与 identityStatusOf 的 avatarRef 一致：重新提交待审核仍用旧自拍", async () => {
      const approved = await verify(store, "worker-1", "iv-1", {
        idPhotoRef: ID_PHOTO_REF,
        selfieRef: SELFIE_REF,
      });
      expect(await store.currentAvatarRef("worker-1")).toBe(SELFIE_REF);
      // 重新提交（新自拍）待审核：头像继续用旧自拍（#2510 已拍板的细则）。
      const resubmitted = await store.submit(
        submissionFor("worker-1", "iv-2", { idPhotoRef: ID_PHOTO_REF, selfieRef: NEW_SELFIE_REF }),
      );
      if (!resubmitted.ok) throw new Error("重新 submit 应该成功");
      const summary = identityStatusOf([approved, resubmitted.record], TODAY);
      expect(summary.status).toBe("verified");
      expect(summary.pendingResubmission).toBe(true);
      expect(summary.avatarRef).toBe(SELFIE_REF);
      expect(await store.currentAvatarRef("worker-1")).toBe(summary.avatarRef ?? null);
      // 没有提交过的 Worker：null。
      expect(await store.currentAvatarRef("worker-3")).toBeNull();
      // id 形状不合格：按没有处理。
      expect(await store.currentAvatarRef("../../evil")).toBeNull();
    });

    it("verifiedWorkerIds：重新提交待审核仍算通过，待审核 / 未提交的 Worker 不在集合里", async () => {
      const approved = await verify(store, "worker-1", "iv-1");
      await store.submit(submissionFor("worker-1", "iv-2"));
      await store.submit(submissionFor("worker-2", "iv-3"));
      const verified = await store.verifiedWorkerIds(
        ["worker-1", "worker-2", "worker-3"],
        TODAY,
      );
      expect(verified).toEqual(new Set(["worker-1"]));
      // 结论与对 worker-1 的记录调 identityStatusOf 一致。
      const pending = (await store.listPending()).filter(
        (record) => record.workerId === "worker-1",
      );
      expect(identityStatusOf([approved, ...pending], TODAY).status).toBe("verified");
    });

    it("verifiedWorkerIds：重新提交被驳回仍保留旧的通过", async () => {
      await verify(store, "worker-1", "iv-1");
      const second = await store.submit(submissionFor("worker-1", "iv-2"));
      if (!second.ok) throw new Error("重新 submit 应该成功");
      const rejected = await store.review("iv-2", {
        verified: false,
        reason: REJECT_REASON,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
      });
      expect(rejected.ok).toBe(true);
      expect(await store.verifiedWorkerIds(["worker-1"], TODAY)).toEqual(
        new Set(["worker-1"]),
      );
    });

    it("verifiedWorkerIds：证件过期（expiresOn 是今天之前）不算通过，有效期当天仍算", async () => {
      await verify(store, "worker-1", "iv-1", { expiresOn: EXPIRES_YESTERDAY });
      await verify(store, "worker-2", "iv-2", { expiresOn: EXPIRES_TODAY });
      expect(await store.verifiedWorkerIds(["worker-1", "worker-2"], TODAY)).toEqual(
        new Set(["worker-2"]),
      );
    });

    it("verifiedWorkerIds：以最新一条 verified 为准，旧证件有效期更长也不算（PR #2540 审查）", async () => {
      await verify(store, "worker-1", "iv-1", { expiresOn: "2030-01-01" });
      await verify(store, "worker-1", "iv-2", { expiresOn: EXPIRES_YESTERDAY });
      // 反过来：旧证件已过期、新证件有效 → 通过。
      await verify(store, "worker-2", "iv-3", { expiresOn: EXPIRES_YESTERDAY });
      await verify(store, "worker-2", "iv-4", { expiresOn: "2030-01-01" });
      expect(await store.verifiedWorkerIds(["worker-1", "worker-2"], TODAY)).toEqual(
        new Set(["worker-2"]),
      );
    });

    it("verifiedWorkerIds：空数组返回空集；形状不合格的 id 按没有处理", async () => {
      await verify(store, "worker-1", "iv-1");
      expect(await store.verifiedWorkerIds([], TODAY)).toEqual(new Set());
      expect(await store.verifiedWorkerIds(["../worker-1", "worker-1"], TODAY)).toEqual(
        new Set(["worker-1"]),
      );
    });
  });
}
