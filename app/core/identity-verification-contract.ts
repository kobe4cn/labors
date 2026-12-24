import { beforeEach, describe, expect, it } from "vitest";

import { allMaliciousStrings, emptyAndLong } from "../test/malicious-inputs";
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
/** 签证号密文示例（假密文，形状同上；#2751）。 */
export const VISA_NUMBER_ENC =
  "v1:EEEEEEEEEEEEEEEE:FFFFFFFFFFFFFFFFFFFFFF==:VmlzYU51bWJlckNpcGhlcnRleHQ=";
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
  reviewOverrides?: Partial<IdentityVerificationReview>,
): Promise<IdentityVerification> {
  const submitted = await store.submit(submissionFor(workerId, id, overrides));
  if (!submitted.ok) throw new Error("submit 应该成功");
  const reviewed = await store.review(id, {
    verified: true,
    reviewerId: "operator-1",
    at: REVIEWED_AT,
    legalNameEnc: LEGAL_NAME_ENC,
    idNumberEnc: ID_NUMBER_ENC,
    ...reviewOverrides,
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
  // 两边都是 Date 时 toBe 必然失败，按时刻比较（#2532 起 markIdPhotoDeleted
  // 会写这个字段，同一条用例要在两个实现上都比对它）。
  expect(actual?.idPhotoDeletedAt?.getTime()).toBe(expected.idPhotoDeletedAt?.getTime());
  expect(actual?.legalNameEnc).toBe(expected.legalNameEnc);
  expect(actual?.idNumberEnc).toBe(expected.idNumberEnc);
  // 工作权利字段（#2751）：可空字段不写该键，两边都按 undefined 比对。
  expect(actual?.workRightsType).toBe(expected.workRightsType);
  expect(actual?.passportCountry).toBe(expected.passportCountry);
  expect(actual?.workRightsProofRef).toBe(expected.workRightsProofRef);
  expect(actual?.workRightsProofDeletedAt?.getTime()).toBe(
    expected.workRightsProofDeletedAt?.getTime(),
  );
  expect(actual?.visaExpiresOn).toBe(expected.visaExpiresOn);
  expect(actual?.visaNumberEnc).toBe(expected.visaNumberEnc);
  expect(actual?.workRightsExpiryNotifiedAt?.getTime()).toBe(
    expected.workRightsExpiryNotifiedAt?.getTime(),
  );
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

    it("findById 按 id 取到对应记录（#2648）", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const verified = await verify(store, "worker-2", "iv-2");
      expectSameRecord(await store.findById("iv-2"), verified);
      const pending = await store.findById("iv-1");
      expect(pending?.workerId).toBe("worker-1");
      expect(pending?.status).toBe("pending");
    });

    it("findById：id 不存在返回 undefined（#2648）", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      expect(await store.findById("iv-missing")).toBeUndefined();
    });

    it.each(allMaliciousStrings.map((malicious) => [malicious.label, malicious.value] as const))(
      "findById：形状非法的 id（%s）返回 undefined、不抛错（#2648）",
      async (_label, id) => {
        await store.submit(submissionFor("worker-1", "iv-1"));
        await expect(store.findById(id)).resolves.toBeUndefined();
      },
    );

    it("latestVerifiedFor：通过后又重新提交（pending）时仍返回那条 verified 记录（#2648）", async () => {
      const verified = await verify(store, "worker-1", "iv-1");
      const resubmitted = await store.submit(submissionFor("worker-1", "iv-2"));
      if (!resubmitted.ok) throw new Error("重新 submit 应该成功");
      // 前提：latestFor 此时拿到的是没有密文的 pending 记录
      expect((await store.latestFor("worker-1"))?.id).toBe("iv-2");
      const latestVerified = await store.latestVerifiedFor("worker-1");
      expectSameRecord(latestVerified, verified);
      expect(latestVerified?.legalNameEnc).toBe(LEGAL_NAME_ENC);
    });

    it("latestVerifiedFor：多条 verified 时取 seq 最大的一条，不串到别的 Worker（#2648）", async () => {
      await verify(store, "worker-1", "iv-1");
      const newer = await verify(store, "worker-1", "iv-2", { expiresOn: "2029-01-31" });
      await verify(store, "worker-2", "iv-3");
      expectSameRecord(await store.latestVerifiedFor("worker-1"), newer);
    });

    it("latestVerifiedFor：没有 verified 记录时返回 undefined（#2648）", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      await store.review("iv-1", {
        verified: false,
        reason: REJECT_REASON,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
      });
      await store.submit(submissionFor("worker-1", "iv-2"));
      await verify(store, "worker-2", "iv-3");
      expect(await store.latestVerifiedFor("worker-1")).toBeUndefined();
      expect(await store.latestVerifiedFor("worker-never")).toBeUndefined();
    });

    it.each(allMaliciousStrings.map((malicious) => [malicious.label, malicious.value] as const))(
      "latestVerifiedFor：形状非法的 workerId（%s）返回 undefined、不抛错（#2648）",
      async (_label, workerId) => {
        await expect(store.latestVerifiedFor(workerId)).resolves.toBeUndefined();
      },
    );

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

    it("review 通过带 expiresOn：覆盖提交时的有效期（#2591 验收标准 2）", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const result = await store.review("iv-1", {
        verified: true,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
        expiresOn: "2028-06-30",
      });
      expect(result.ok).toBe(true);
      const latest = await store.latestFor("worker-1");
      expect(latest?.status).toBe("verified");
      // Operator 改的有效期落到记录上，提交时的证件到期日被覆盖。
      expect(latest?.expiresOn).toBe("2028-06-30");
    });

    it("review 通过不带 expiresOn：保留提交时的有效期", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const result = await store.review("iv-1", {
        verified: true,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        legalNameEnc: LEGAL_NAME_ENC,
        idNumberEnc: ID_NUMBER_ENC,
      });
      expect(result.ok).toBe(true);
      expect((await store.latestFor("worker-1"))?.expiresOn).toBe("2027-06-30");
    });

    it("review 驳回带 expiresOn：不改记录的有效期（#2591 验收标准 2）", async () => {
      await store.submit(submissionFor("worker-1", "iv-1"));
      const result = await store.review("iv-1", {
        verified: false,
        reason: REJECT_REASON,
        reviewerId: "operator-1",
        at: REVIEWED_AT,
        expiresOn: "2028-06-30",
      });
      expect(result.ok).toBe(true);
      const latest = await store.latestFor("worker-1");
      expect(latest?.status).toBe("rejected");
      // 驳回不通过：传入的 expiresOn 被忽略，记录还是提交时的有效期。
      expect(latest?.expiresOn).toBe("2027-06-30");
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

    // 工作权利字段（#2751，ADR 0023）：提交写类型 / 签发国 / 证明 ref，
    // 审核写 Operator 确认的类型与签证字段（到期日 + 签证号密文）。
    describe("工作权利字段：提交与审核（#2751）", () => {
      /** 证明文件 ref（UUID 形状，findByPhotoRef 用例共用）。 */
      const PROOF_REF = "11cba6a9-52de-4b30-9bb1-e0a90cc3ef55";
      /** 没有任何记录用过的合法 ref（「没命中」用例）。 */
      const UNUSED_REF = "22cba6a9-52de-4b30-9bb1-e0a90cc3ef66";

      /**
       * 提交并通过一条带工作权利的核验：护照件 + 指定类型，审核按
       * reviewOverrides 通过（默认沿用提交的类型）。
       */
      async function verifyWithRights(
        workerId: string,
        id: string,
        submission: Partial<IdentityVerificationSubmission>,
        review: Partial<IdentityVerificationReview> = {},
      ): Promise<IdentityVerification> {
        return verify(store, workerId, id, {
          documentType: "passport",
          workRightsProofRef: PROOF_REF,
          ...submission,
        }, review);
      }

      it("submit 写入工作权利类型、护照签发国与证明 ref，latestFor 读回", async () => {
        const result = await store.submit(
          submissionFor("worker-1", "iv-1", {
            documentType: "passport",
            workRightsType: "citizen",
            passportCountry: "nz",
            workRightsProofRef: PROOF_REF,
          }),
        );
        if (!result.ok) throw new Error("submit 应该成功");
        expect(result.record.workRightsType).toBe("citizen");
        expect(result.record.passportCountry).toBe("nz");
        expect(result.record.workRightsProofRef).toBe(PROOF_REF);
        expectSameRecord(await store.latestFor("worker-1"), result.record);
      });

      it("submit：驾照提交传了 passportCountry 也不存（CHECK 只允许护照件非空）", async () => {
        const result = await store.submit(
          submissionFor("worker-1", "iv-1", {
            documentType: "nz_driver_licence",
            workRightsType: "citizen",
            passportCountry: "nz",
          }),
        );
        if (!result.ok) throw new Error("submit 应该成功");
        expect(result.record.passportCountry).toBeUndefined();
        expect((await store.latestFor("worker-1"))?.passportCountry).toBeUndefined();
      });

      it("review 通过确认 open_work_visa：写确认类型、签证到期日与签证号密文（#2750 decided 第 5 条）", async () => {
        await verifyWithRights(
          "worker-1",
          "iv-1",
          { workRightsType: "citizen" },
          // Operator 改判为开放工签：确认类型 + 录入签证到期日与密文。
          {
            workRightsType: "open_work_visa",
            visaExpiresOn: "2027-09-30",
            visaNumberEnc: VISA_NUMBER_ENC,
          },
        );
        const latest = await store.latestFor("worker-1");
        expect(latest?.status).toBe("verified");
        expect(latest?.workRightsType).toBe("open_work_visa");
        expect(latest?.visaExpiresOn).toBe("2027-09-30");
        expect(latest?.visaNumberEnc).toBe(VISA_NUMBER_ENC);
      });

      it("review 通过确认 citizen：传入的签证到期日与密文一律不落库（CHECK 要求两列为空）", async () => {
        await verifyWithRights(
          "worker-1",
          "iv-1",
          { workRightsType: "open_work_visa" },
          // Operator 改判为公民：即便请求里带了签证字段也不写。
          {
            workRightsType: "citizen",
            visaExpiresOn: "2027-09-30",
            visaNumberEnc: VISA_NUMBER_ENC,
          },
        );
        const latest = await store.latestFor("worker-1");
        expect(latest?.workRightsType).toBe("citizen");
        expect(latest?.visaExpiresOn).toBeUndefined();
        expect(latest?.visaNumberEnc).toBeUndefined();
      });

      it("review 通过不给 workRightsType：保留提交时的类型（expiresOn 的 #2591 同一口径）", async () => {
        await verifyWithRights("worker-1", "iv-1", { workRightsType: "resident_visa" });
        const latest = await store.latestFor("worker-1");
        expect(latest?.workRightsType).toBe("resident_visa");
      });

      it("提交时 open_work_visa、审核不给类型且缺签证字段：missing-ciphertext 且记录保持 pending", async () => {
        const submitted = await store.submit(
          submissionFor("worker-1", "iv-1", {
            documentType: "passport",
            workRightsType: "open_work_visa",
          }),
        );
        if (!submitted.ok) throw new Error("submit 应该成功");
        // 不给 workRightsType：生效类型回落到提交时的 open_work_visa，
        // 签证字段缺失同样要挡（否则会写出撞 CHECK 的记录）。
        const result = await store.review("iv-1", {
          verified: true,
          reviewerId: "operator-1",
          at: REVIEWED_AT,
          legalNameEnc: LEGAL_NAME_ENC,
          idNumberEnc: ID_NUMBER_ENC,
        });
        expect(result).toEqual({ ok: false, error: "missing-ciphertext" });
        const latest = await store.latestFor("worker-1");
        expect(latest?.status).toBe("pending");
        expect(latest?.workRightsType).toBe("open_work_visa");
        expect(latest?.reviewedBy).toBeUndefined();
        expect(latest?.visaNumberEnc).toBeUndefined();
      });

      it.each([
        ["缺签证到期日", { visaNumberEnc: VISA_NUMBER_ENC }],
        ["到期日是空串", { visaExpiresOn: "", visaNumberEnc: VISA_NUMBER_ENC }],
        ["缺签证号密文", { visaExpiresOn: "2027-09-30" }],
        ["签证号是明文不是密文", { visaExpiresOn: "2027-09-30", visaNumberEnc: "VZ123456" }],
      ])("review 通过确认 open_work_visa 但%s：missing-ciphertext 且记录保持 pending", async (_label, fields) => {
        const submitted = await store.submit(
          submissionFor("worker-1", "iv-1", {
            documentType: "passport",
            workRightsType: "open_work_visa",
          }),
        );
        if (!submitted.ok) throw new Error("submit 应该成功");
        const result = await store.review("iv-1", {
          verified: true,
          reviewerId: "operator-1",
          at: REVIEWED_AT,
          legalNameEnc: LEGAL_NAME_ENC,
          idNumberEnc: ID_NUMBER_ENC,
          workRightsType: "open_work_visa",
          ...fields,
        });
        expect(result).toEqual({ ok: false, error: "missing-ciphertext" });
        const latest = await store.latestFor("worker-1");
        expect(latest?.status).toBe("pending");
        expect(latest?.visaExpiresOn).toBeUndefined();
        expect(latest?.visaNumberEnc).toBeUndefined();
        expect(latest?.reviewedBy).toBeUndefined();
      });

      it("review 驳回：提交时的工作权利类型与证明 ref 保留，传入的确认类型与签证字段一律不落库", async () => {
        const submitted = await store.submit(
          submissionFor("worker-1", "iv-1", {
            documentType: "passport",
            workRightsType: "open_work_visa",
            passportCountry: "au",
            workRightsProofRef: PROOF_REF,
          }),
        );
        if (!submitted.ok) throw new Error("submit 应该成功");
        const result = await store.review("iv-1", {
          verified: false,
          reason: REJECT_REASON,
          reviewerId: "operator-1",
          at: REVIEWED_AT,
          workRightsType: "citizen",
          visaExpiresOn: "2027-09-30",
          visaNumberEnc: VISA_NUMBER_ENC,
        });
        expect(result.ok).toBe(true);
        const latest = await store.latestFor("worker-1");
        expect(latest?.status).toBe("rejected");
        expect(latest?.workRightsType).toBe("open_work_visa");
        expect(latest?.passportCountry).toBe("au");
        expect(latest?.workRightsProofRef).toBe(PROOF_REF);
        expect(latest?.visaExpiresOn).toBeUndefined();
        expect(latest?.visaNumberEnc).toBeUndefined();
      });

      it("findByPhotoRef 命中工作权利证明 ref 返回 kind: id（与证件照同一访问控制）", async () => {
        const approved = await verifyWithRights("worker-1", "iv-1", {
          workRightsType: "citizen",
          passportCountry: "nz",
        });
        const found = await store.findByPhotoRef(PROOF_REF);
        expect(found?.kind).toBe("id");
        expectSameRecord(found?.record, approved);
        // 没有任何记录用过的合法 ref：null。
        expect(await store.findByPhotoRef(UNUSED_REF)).toBeNull();
      });
    });

    // currentWorkRights（#2751）：与 verifiedWorkerIds 同口径的批量查询，
    // 给抢单门槛与 Auto-Grab 的后续票用。
    describe("currentWorkRights（#2751）", () => {
      /** 通过一条开放工签核验（审核录入签证到期日与密文）。 */
      async function verifyOpenWorkVisa(
        workerId: string,
        id: string,
        visaExpiresOn: string,
        overrides?: Partial<IdentityVerificationSubmission>,
      ): Promise<IdentityVerification> {
        return verify(store, workerId, id, {
          documentType: "passport",
          workRightsType: "open_work_visa",
          ...overrides,
        }, { visaExpiresOn, visaNumberEnc: VISA_NUMBER_ENC });
      }

      it("公民返回 type 与 null 到期日；存量（列为空）与只提交身份的不返回", async () => {
        await verify(store, "worker-1", "iv-1", {
          documentType: "passport",
          workRightsType: "citizen",
          passportCountry: "nz",
        });
        await verify(store, "worker-2", "iv-2"); // 只提交身份核验（未提交工作权利）
        const rights = await store.currentWorkRights(
          ["worker-1", "worker-2", "worker-3"],
          TODAY,
        );
        expect(rights.get("worker-1")).toEqual({ type: "citizen", visaExpiresOn: null });
        expect(rights.has("worker-2")).toBe(false);
        expect(rights.has("worker-3")).toBe(false);
      });

      it("开放工签到期日等于 today 仍返回，早于 today 不返回（新西兰当地日口径）", async () => {
        await verifyOpenWorkVisa("worker-1", "iv-1", EXPIRES_TODAY);
        await verifyOpenWorkVisa("worker-2", "iv-2", EXPIRES_YESTERDAY);
        const rights = await store.currentWorkRights(["worker-1", "worker-2"], TODAY);
        expect(rights.get("worker-1")).toEqual({
          type: "open_work_visa",
          visaExpiresOn: EXPIRES_TODAY,
        });
        expect(rights.has("worker-2")).toBe(false);
      });

      it("证件过期（expiresOn 早于 today）不返回：verifiedWorkerIds 同口径", async () => {
        await verify(store, "worker-1", "iv-1", {
          documentType: "passport",
          workRightsType: "citizen",
          expiresOn: EXPIRES_YESTERDAY,
        });
        await verify(store, "worker-2", "iv-2", {
          documentType: "passport",
          workRightsType: "citizen",
          expiresOn: EXPIRES_TODAY,
        });
        const rights = await store.currentWorkRights(["worker-1", "worker-2"], TODAY);
        expect(rights.has("worker-1")).toBe(false);
        expect(rights.get("worker-2")).toEqual({ type: "citizen", visaExpiresOn: null });
      });

      it("以最新一条 verified 为准：重新提交待审核仍返回旧通过；新通过取代旧通过", async () => {
        await verifyOpenWorkVisa("worker-1", "iv-1", "2027-03-01");
        await store.submit(submissionFor("worker-1", "iv-2", {
          documentType: "passport",
          workRightsType: "open_work_visa",
        }));
        // 待审核期间旧通过仍有效（签证也没过期）。
        let rights = await store.currentWorkRights(["worker-1"], TODAY);
        expect(rights.get("worker-1")).toEqual({
          type: "open_work_visa",
          visaExpiresOn: "2027-03-01",
        });
        // 新通过取代旧通过：Operator 把重交的记录确认为公民（改判）。
        const reviewed = await store.review("iv-2", {
          verified: true,
          reviewerId: "operator-1",
          at: REVIEWED_AT,
          legalNameEnc: LEGAL_NAME_ENC,
          idNumberEnc: ID_NUMBER_ENC,
          workRightsType: "citizen",
        });
        expect(reviewed.ok).toBe(true);
        rights = await store.currentWorkRights(["worker-1"], TODAY);
        expect(rights.get("worker-1")).toEqual({ type: "citizen", visaExpiresOn: null });
      });

      it("多个 Worker 一次查回各自的；空数组返回空 Map；形状不合格的 id 按没有处理", async () => {
        await verify(store, "worker-1", "iv-1", {
          documentType: "passport",
          workRightsType: "resident_visa",
        });
        await verifyOpenWorkVisa("worker-2", "iv-2", "2028-01-01");
        const rights = await store.currentWorkRights(["worker-1", "worker-2"], TODAY);
        expect(rights.get("worker-1")).toEqual({
          type: "resident_visa",
          visaExpiresOn: null,
        });
        expect(rights.get("worker-2")).toEqual({
          type: "open_work_visa",
          visaExpiresOn: "2028-01-01",
        });
        expect(await store.currentWorkRights([], TODAY)).toEqual(new Map());
        const mixed = await store.currentWorkRights(
          ["../worker-1", "worker-1\u0000", "worker-1"],
          TODAY,
        );
        expect([...mixed.keys()]).toEqual(["worker-1"]);
      });
    });

    async function reject(
      workerId: string,
      id: string,
      reason: string,
      at: Date,
    ): Promise<void> {
      const submitted = await store.submit(submissionFor(workerId, id));
      if (!submitted.ok) throw new Error(`submit ${id} 应该成功`);
      const rejected = await store.review(id, {
        verified: false,
        reason,
        reviewerId: "operator-1",
        at,
      });
      if (!rejected.ok) throw new Error(`驳回 ${id} 应该成功`);
    }

    it("latestRejectedFor：两次驳回取 seq 较大的那条，只返回理由与审核时刻（#2664）", async () => {
      const LATER = new Date("2026-12-12T09:00:00.000Z");
      await reject("worker-1", "iv-1", "first reason", REVIEWED_AT);
      await reject("worker-1", "iv-2", REJECT_REASON, LATER);
      await store.submit(submissionFor("worker-1", "iv-3"));
      const result = await store.latestRejectedFor(["worker-1"]);
      expect([...result.keys()]).toEqual(["worker-1"]);
      // 值对象只有这两个键：不带密文、照片 ref 等别的字段。
      expect(result.get("worker-1")).toEqual({ rejectReason: REJECT_REASON, reviewedAt: LATER });
    });

    it("latestRejectedFor：驳回后又通过仍返回那条驳回；没被驳回过的 Worker 不在 Map 里（#2664）", async () => {
      await reject("worker-1", "iv-1", REJECT_REASON, REVIEWED_AT);
      await verify(store, "worker-1", "iv-2");
      await verify(store, "worker-2", "iv-3");
      await store.submit(submissionFor("worker-3", "iv-4"));
      const result = await store.latestRejectedFor(["worker-1", "worker-2", "worker-3"]);
      expect([...result.keys()]).toEqual(["worker-1"]);
      expect(result.get("worker-1")?.rejectReason).toBe(REJECT_REASON);
    });

    it("latestRejectedFor：证件照已删的驳回记录也返回理由；只查传入的 Worker（#2664）", async () => {
      await reject("worker-1", "iv-1", REJECT_REASON, REVIEWED_AT);
      await reject("worker-2", "iv-2", "other worker", REVIEWED_AT);
      await store.markIdPhotoDeleted("iv-1", new Date("2026-12-13T00:00:00.000Z"));
      const result = await store.latestRejectedFor(["worker-1"]);
      expect([...result.keys()]).toEqual(["worker-1"]);
      expect(result.get("worker-1")?.rejectReason).toBe(REJECT_REASON);
    });

    it("latestRejectedFor：空数组返回空 Map；形状不合格的 id 按没有处理（#2664）", async () => {
      await reject("worker-1", "iv-1", REJECT_REASON, REVIEWED_AT);
      expect(await store.latestRejectedFor([])).toEqual(new Map());
      expect(await store.latestRejectedFor(["../worker-1", "worker-1\u0000"])).toEqual(new Map());
      const mixed = await store.latestRejectedFor(["../worker-1", "worker-1"]);
      expect([...mixed.keys()]).toEqual(["worker-1"]);
    });

    // 证件照待删查询与「调查中，暂停删除」标记（#2532）：给 #2524 的删除
    // 调度与 #2527 的页面用，本票只做存储，不做调度与页面。
    describe("证件照待删查询与暂停删除标记（#2532）", () => {
      const DELETED_AT = new Date("2027-12-11T10:00:00.000Z");
      const LATER_AT = new Date("2027-12-11T11:00:00.000Z");
      const HOLD_AT = new Date("2026-12-20T08:00:00.000Z");
      const HOLD_AT_2 = new Date("2026-12-21T09:00:00.000Z");

      it("listWorkersWithUndeletedIdPhotos：未删证件照的 Worker 去重、按 workerId 升序、遵守 limit", async () => {
        await verify(store, "worker-1", "iv-1");
        await store.submit(submissionFor("worker-1", "iv-2")); // 同一 Worker 两条未删记录
        await verify(store, "worker-2", "iv-3");
        await verify(store, "worker-3", "iv-4");
        expect(await store.listWorkersWithUndeletedIdPhotos(10)).toEqual([
          "worker-1",
          "worker-2",
          "worker-3",
        ]);
        expect(await store.listWorkersWithUndeletedIdPhotos(2)).toEqual([
          "worker-1",
          "worker-2",
        ]);
      });

      it("listWorkersWithUndeletedIdPhotos：证件照全删的 Worker 不出现", async () => {
        await verify(store, "worker-1", "iv-1");
        await store.submit(submissionFor("worker-1", "iv-2"));
        await verify(store, "worker-2", "iv-3");
        await store.markIdPhotoDeleted("iv-1", DELETED_AT);
        await store.markIdPhotoDeleted("iv-2", DELETED_AT);
        expect(await store.listWorkersWithUndeletedIdPhotos(10)).toEqual(["worker-2"]);
      });

      it("undeletedIdPhotosFor：返回该 Worker 全部未删证件照的 {id, idPhotoRef}，按 seq 升序", async () => {
        await verify(store, "worker-1", "iv-1");
        await store.submit(submissionFor("worker-1", "iv-2"));
        await verify(store, "worker-2", "iv-3");
        expect(await store.undeletedIdPhotosFor("worker-1")).toEqual([
          { id: "iv-1", idPhotoRef: "identity/id-photo-iv-1.jpg" },
          { id: "iv-2", idPhotoRef: "identity/id-photo-iv-2.jpg" },
        ]);
      });

      it("undeletedIdPhotosFor：没有记录 / 形状不合格的 workerId 返回空数组", async () => {
        await verify(store, "worker-1", "iv-1");
        expect(await store.undeletedIdPhotosFor("worker-2")).toEqual([]);
        expect(await store.undeletedIdPhotosFor("../worker-1")).toEqual([]);
      });

      it("markIdPhotoDeleted：写 id_photo_deleted_at，这条记录不再出现在两个待删查询里，自拍 ref 与其余字段不变", async () => {
        const approved = await verify(store, "worker-1", "iv-1");
        await store.markIdPhotoDeleted("iv-1", DELETED_AT);
        const after = await store.latestFor("worker-1");
        expect(after?.idPhotoDeletedAt?.getTime()).toBe(DELETED_AT.getTime());
        // 只写删除时刻：idPhotoRef / selfieRef / 状态 / 密文等其余字段不变
        // （ADR 0021：删除后核验结果与审核记录都保留）。
        expectSameRecord(after, { ...approved, idPhotoDeletedAt: DELETED_AT });
        expect(await store.listWorkersWithUndeletedIdPhotos(10)).toEqual([]);
        expect(await store.undeletedIdPhotosFor("worker-1")).toEqual([]);
      });

      it("markIdPhotoDeleted：对已删记录不覆盖第一次的删除时间；对不存在的 id 静默返回", async () => {
        await verify(store, "worker-1", "iv-1");
        await store.markIdPhotoDeleted("iv-1", DELETED_AT);
        await store.markIdPhotoDeleted("iv-1", LATER_AT);
        expect((await store.latestFor("worker-1"))?.idPhotoDeletedAt?.getTime()).toBe(
          DELETED_AT.getTime(),
        );
        await expect(
          store.markIdPhotoDeleted("no-such-id", DELETED_AT),
        ).resolves.toBeUndefined();
      });

      it("setRetentionHold：之后 retentionHoldFor 返回 reason / by / at；再次 set 覆盖为新值", async () => {
        await store.setRetentionHold("worker-1", {
          reason: "Dispute under investigation",
          by: "operator-1",
          at: HOLD_AT,
        });
        expect(await store.retentionHoldFor("worker-1")).toEqual({
          reason: "Dispute under investigation",
          by: "operator-1",
          at: HOLD_AT,
        });
        await store.setRetentionHold("worker-1", {
          reason: "Updated: police request",
          by: "operator-2",
          at: HOLD_AT_2,
        });
        expect(await store.retentionHoldFor("worker-1")).toEqual({
          reason: "Updated: police request",
          by: "operator-2",
          at: HOLD_AT_2,
        });
      });

      it("retentionHoldFor：没有标记 / 形状不合格的 workerId 返回 null；读出的 Date 改动不影响存储", async () => {
        expect(await store.retentionHoldFor("worker-1")).toBeNull();
        expect(await store.retentionHoldFor("../worker-1")).toBeNull();
        await store.setRetentionHold("worker-1", {
          reason: "Dispute under investigation",
          by: "operator-1",
          at: HOLD_AT,
        });
        const hold = await store.retentionHoldFor("worker-1");
        if (hold === null) throw new Error("hold 应该存在");
        hold.at.setTime(0);
        expect((await store.retentionHoldFor("worker-1"))?.at.getTime()).toBe(
          HOLD_AT.getTime(),
        );
      });

      it("clearRetentionHold：之后返回 null；对没有标记的 Worker clear 不报错", async () => {
        await store.setRetentionHold("worker-1", {
          reason: "Dispute under investigation",
          by: "operator-1",
          at: HOLD_AT,
        });
        await store.clearRetentionHold("worker-1");
        expect(await store.retentionHoldFor("worker-1")).toBeNull();
        await expect(store.clearRetentionHold("worker-2")).resolves.toBeUndefined();
      });
    });

    // 工作权利证明文件的待删查询与删除标记（#2755，ADR 0023）：语义照
    // 上面证件照的两个方法，删除规则由 identityPhotoPurgeRule 一并处理。
    describe("工作权利证明文件待删查询与删除标记（#2755）", () => {
      const DELETED_AT = new Date("2027-12-11T10:00:00.000Z");
      const LATER_AT = new Date("2027-12-11T11:00:00.000Z");
      const PROOF_A = "11cba6a9-52de-4b30-9bb1-e0a90cc3ef55";
      const PROOF_B = "33cba6a9-52de-4b30-9bb1-e0a90cc3ef77";

      /** 提交并通过一条带证明文件的核验（护照件）。 */
      async function verifyWithProof(
        workerId: string,
        id: string,
        proofRef: string,
      ): Promise<IdentityVerification> {
        return verify(store, workerId, id, {
          documentType: "passport",
          workRightsType: "citizen",
          workRightsProofRef: proofRef,
        });
      }

      it("undeletedWorkRightsProofsFor：返回该 Worker 全部未删证明的 {id, workRightsProofRef}，按 seq 升序", async () => {
        await verifyWithProof("worker-1", "iv-1", PROOF_A);
        await verifyWithProof("worker-1", "iv-2", PROOF_B); // 同一 Worker 两条未删记录
        await verifyWithProof("worker-2", "iv-3", PROOF_A);
        expect(await store.undeletedWorkRightsProofsFor("worker-1")).toEqual([
          { id: "iv-1", workRightsProofRef: PROOF_A },
          { id: "iv-2", workRightsProofRef: PROOF_B },
        ]);
        expect(await store.undeletedWorkRightsProofsFor("worker-2")).toEqual([
          { id: "iv-3", workRightsProofRef: PROOF_A },
        ]);
      });

      it("undeletedWorkRightsProofsFor：没有记录 / 没有证明 ref 的记录 / 形状不合格的 workerId 返回空数组", async () => {
        await verify(store, "worker-1", "iv-1"); // 只提交身份核验：没有证明 ref
        await verifyWithProof("worker-2", "iv-2", PROOF_A);
        expect(await store.undeletedWorkRightsProofsFor("worker-1")).toEqual([]);
        expect(await store.undeletedWorkRightsProofsFor("worker-3")).toEqual([]);
        expect(await store.undeletedWorkRightsProofsFor("../worker-2")).toEqual([]);
      });

      it("undeletedWorkRightsProofsFor：证明已删的记录不再出现", async () => {
        await verifyWithProof("worker-1", "iv-1", PROOF_A);
        await verifyWithProof("worker-1", "iv-2", PROOF_B);
        await store.markWorkRightsProofDeleted("iv-1", DELETED_AT);
        expect(await store.undeletedWorkRightsProofsFor("worker-1")).toEqual([
          { id: "iv-2", workRightsProofRef: PROOF_B },
        ]);
      });

      it("markWorkRightsProofDeleted：写 work_rights_proof_deleted_at，这条记录不再出现在待删查询里，ref 与其余字段不变", async () => {
        const approved = await verifyWithProof("worker-1", "iv-1", PROOF_A);
        await store.markWorkRightsProofDeleted("iv-1", DELETED_AT);
        const after = await store.latestFor("worker-1");
        expect(after?.workRightsProofDeletedAt?.getTime()).toBe(DELETED_AT.getTime());
        // 只写删除时刻：workRightsProofRef / idPhotoRef / 状态 / 密文等
        // 其余字段不变（ADR 0023 同 ADR 0021 的口径）。
        expectSameRecord(after, {
          ...approved,
          workRightsProofDeletedAt: DELETED_AT,
        });
        expect(await store.undeletedWorkRightsProofsFor("worker-1")).toEqual([]);
      });

      it("markWorkRightsProofDeleted：对已删记录不覆盖第一次的删除时间；对不存在的 id 静默返回", async () => {
        await verifyWithProof("worker-1", "iv-1", PROOF_A);
        await store.markWorkRightsProofDeleted("iv-1", DELETED_AT);
        await store.markWorkRightsProofDeleted("iv-1", LATER_AT);
        expect(
          (await store.latestFor("worker-1"))?.workRightsProofDeletedAt?.getTime(),
        ).toBe(DELETED_AT.getTime());
        await expect(
          store.markWorkRightsProofDeleted("no-such-id", DELETED_AT),
        ).resolves.toBeUndefined();
      });
    });

    // 签证到期通知的候选查询与已通知标记（#2759，ADR 0023）：查询口径
    // 与 currentWorkRights 相同（每个 Worker 取 seq 最大的一条 verified
    // 记录，类型 / 到期 / 已通知的过滤放在取完之后），通知规则由
    // workRightsExpiryRule 处理。
    describe("签证到期通知候选与已通知标记（#2759）", () => {
      const NOTIFIED_AT = new Date("2027-01-01T00:00:00.000Z");
      const LATER_AT = new Date("2027-01-01T01:00:00.000Z");
      const TODAY = "2027-01-01";
      const EXPIRED_ON = "2026-12-31";
      const VALID_UNTIL = "2090-01-01";

      /** 提交并通过一条开放工签记录（签证到期日由审核录入）。 */
      async function verifyOpenWorkVisa(
        workerId: string,
        id: string,
        visaExpiresOn: string,
      ): Promise<IdentityVerification> {
        return verify(
          store,
          workerId,
          id,
          { workRightsType: "open_work_visa" },
          { visaExpiresOn, visaNumberEnc: VISA_NUMBER_ENC },
        );
      }

      it("expiredWorkRightsToNotify：当前记录签证早于 today 的 Worker 进候选，按 workerId 升序返回 {id, workerId, visaExpiresOn}", async () => {
        await verifyOpenWorkVisa("worker-2", "iv-2", EXPIRED_ON);
        await verifyOpenWorkVisa("worker-1", "iv-1", EXPIRED_ON);
        expect(await store.expiredWorkRightsToNotify(TODAY)).toEqual([
          { id: "iv-1", workerId: "worker-1", visaExpiresOn: EXPIRED_ON },
          { id: "iv-2", workerId: "worker-2", visaExpiresOn: EXPIRED_ON },
        ]);
      });

      it("当前记录是公民 / 居民签证或未提交（存量）的 Worker 不进候选", async () => {
        await verify(store, "worker-1", "iv-1", { workRightsType: "citizen" });
        await verify(store, "worker-2", "iv-2", { workRightsType: "resident_visa" });
        await verify(store, "worker-3", "iv-3"); // 只提交身份核验：工作权利未提交
        expect(await store.expiredWorkRightsToNotify(TODAY)).toEqual([]);
      });

      it("只取每个 Worker 当前（seq 最大）的 verified 记录：旧记录过期但当前记录签证有效或未提交时不取", async () => {
        await verifyOpenWorkVisa("worker-1", "iv-1", EXPIRED_ON);
        await verifyOpenWorkVisa("worker-1", "iv-2", VALID_UNTIL); // 当前记录签证有效
        await verifyOpenWorkVisa("worker-2", "iv-3", EXPIRED_ON);
        await verify(store, "worker-2", "iv-4"); // 当前记录：只提交身份核验，未提交
        await verifyOpenWorkVisa("worker-3", "iv-5", EXPIRED_ON);
        expect(await store.expiredWorkRightsToNotify(TODAY)).toEqual([
          { id: "iv-5", workerId: "worker-3", visaExpiresOn: EXPIRED_ON },
        ]);
      });

      it("到期当天的记录不取（与 currentWorkRights 同口径）；重新提交待审核不影响：最新 verified 记录过期仍取", async () => {
        await verifyOpenWorkVisa("worker-1", "iv-1", TODAY);
        await verifyOpenWorkVisa("worker-2", "iv-2", EXPIRED_ON);
        // worker-2 重新提交待审核：pending 记录不影响「最新 verified」
        // 的口径（写法同 submissionFor，但带开放工签类型）。
        const submitted = await store.submit({
          id: "iv-3",
          workerId: "worker-2",
          documentType: "passport",
          expiresOn: VALID_UNTIL,
          idPhotoRef: "identity/id-photo-iv-3.jpg",
          selfieRef: "identity/selfie-iv-3.jpg",
          submittedAt: SUBMITTED_AT,
          workRightsType: "open_work_visa",
        });
        expect(submitted.ok).toBe(true);
        expect(await store.expiredWorkRightsToNotify(TODAY)).toEqual([
          { id: "iv-2", workerId: "worker-2", visaExpiresOn: EXPIRED_ON },
        ]);
      });

      it("markWorkRightsExpiryNotified：写标记后这条记录不再进候选；第二次返回 false、不覆盖第一次的时刻；不存在或形状不合格的 id 返回 false", async () => {
        await verifyOpenWorkVisa("worker-1", "iv-1", EXPIRED_ON);
        await expect(
          store.markWorkRightsExpiryNotified("iv-1", NOTIFIED_AT),
        ).resolves.toBe(true);
        expect(await store.expiredWorkRightsToNotify(TODAY)).toEqual([]);
        expect(
          (await store.latestFor("worker-1"))?.workRightsExpiryNotifiedAt?.getTime(),
        ).toBe(NOTIFIED_AT.getTime());
        await expect(
          store.markWorkRightsExpiryNotified("iv-1", LATER_AT),
        ).resolves.toBe(false);
        expect(
          (await store.latestFor("worker-1"))?.workRightsExpiryNotifiedAt?.getTime(),
        ).toBe(NOTIFIED_AT.getTime());
        await expect(
          store.markWorkRightsExpiryNotified("no-such-id", NOTIFIED_AT),
        ).resolves.toBe(false);
        await expect(
          store.markWorkRightsExpiryNotified("../../iv-1", NOTIFIED_AT),
        ).resolves.toBe(false);
      });
    });

    // 证件照保留规则的到期候选查询（#2524）：只涉及核验与标记两块数据
    // （最后一次活动这里只看审核时间、案件排除只看待审核），跨表口径
    // （Assignment / Dispute / Warranty）在 PG 专属用例里覆盖。
    describe("证件照删除到期 Worker 查询（#2524）", () => {
      // verify 用的审核时间是 REVIEWED_AT（2026-12-11T09:00Z）：满 12
      // 个月的 cutoff 就取它（恰好相等也算到期，≤ 即删）；「差一天」取
      // 一天前的同刻。
      const DUE_CUTOFF = new Date(REVIEWED_AT.getTime());
      const ONE_DAY_SHORT = new Date(REVIEWED_AT.getTime() - 86_400_000);

      it("满 12 个月（最后一次活动 ≤ cutoff）的 Worker 进候选，按 workerId 升序、遵守 limit", async () => {
        await verify(store, "worker-2", "iv-2");
        await verify(store, "worker-1", "iv-1");
        await verify(store, "worker-3", "iv-3");
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([
          "worker-1",
          "worker-2",
          "worker-3",
        ]);
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 2)).toEqual([
          "worker-1",
          "worker-2",
        ]);
      });

      it("差一天不满 12 个月（最后一次活动 > cutoff）的不动", async () => {
        await verify(store, "worker-1", "iv-1");
        expect(await store.idPhotoPurgeDueWorkerIds(ONE_DAY_SHORT, 10)).toEqual(
          [],
        );
      });

      it("有「调查中」标记的不动；clearRetentionHold 后下一轮进候选", async () => {
        await verify(store, "worker-1", "iv-1");
        await store.setRetentionHold("worker-1", {
          reason: "Dispute under investigation",
          by: "operator-1",
          at: new Date("2026-12-20T08:00:00.000Z"),
        });
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([]);
        await store.clearRetentionHold("worker-1");
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([
          "worker-1",
        ]);
      });

      it("有待审核核验的不动：没审过的和通过后重新提交待审核的都算", async () => {
        await verify(store, "worker-1", "iv-1");
        // 通过后重新提交（新 pending 记录）：同样不删。
        await store.submit(submissionFor("worker-1", "iv-2"));
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([]);
        // 只有 pending（reviewedAt 全空）的 Worker：同样不在候选里。
        await store.submit(submissionFor("worker-2", "iv-3"));
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([]);
      });

      it("证件照已删过的不动；同一 Worker 还有未删记录时仍是候选", async () => {
        await verify(store, "worker-1", "iv-1");
        await store.markIdPhotoDeleted("iv-1", new Date("2027-12-11T10:00:00.000Z"));
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([]);
        // 重新提交并通过的第二条记录还没删：Worker 仍是候选。
        await verify(store, "worker-1", "iv-2");
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([
          "worker-1",
        ]);
      });

      it("证件照已删但工作权利证明未删的 Worker 仍是候选（#2755）；证明也删后不再是候选", async () => {
        await verify(store, "worker-1", "iv-1", {
          documentType: "passport",
          workRightsType: "citizen",
          workRightsProofRef: "11cba6a9-52de-4b30-9bb1-e0a90cc3ef55",
        });
        // 只删了证件照、证明还在：放宽后的候选查询仍选中（#2755）
        await store.markIdPhotoDeleted("iv-1", new Date("2027-12-11T10:00:00.000Z"));
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([
          "worker-1",
        ]);
        // 证明也删了：不再是候选
        await store.markWorkRightsProofDeleted(
          "iv-1",
          new Date("2027-12-11T11:00:00.000Z"),
        );
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([]);
      });

      it("证件照已删、没有证明 ref 的 Worker 不是候选（#2755：存量记录 ref 全为 NULL，不能因放宽变成候选）", async () => {
        await verify(store, "worker-1", "iv-1"); // 没有证明 ref
        await store.markIdPhotoDeleted("iv-1", new Date("2027-12-11T10:00:00.000Z"));
        expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, 10)).toEqual([]);
      });

      it("limit 不是正整数（0、负数、小数、非有限数）返回空数组", async () => {
        await verify(store, "worker-1", "iv-1");
        for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          expect(await store.idPhotoPurgeDueWorkerIds(DUE_CUTOFF, limit)).toEqual(
            [],
          );
        }
      });
    });
  });
}
