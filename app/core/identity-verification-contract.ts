import { beforeEach, describe, expect, it } from "vitest";

import type {
  IdentityVerification,
  IdentityVerificationStore,
  IdentityVerificationSubmission,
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
/** 姓名与证件号的密文示例（假密文，不是真实姓名 / 证件号）。 */
const LEGAL_NAME_ENC = "b2xlZ2FsLW5hbWUtY2lwaGVydGV4dA";
const ID_NUMBER_ENC = "b2xlLWlkLW51bWJlci1jaXBoZXJ0ZXh0";
const REJECT_REASON = "Photo is too blurry to read the licence number";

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

    it.each([
      ["legalNameEnc 缺失", { legalNameEnc: undefined, idNumberEnc: ID_NUMBER_ENC }],
      ["legalNameEnc 是空串", { legalNameEnc: "", idNumberEnc: ID_NUMBER_ENC }],
      ["legalNameEnc 只有空白", { legalNameEnc: "   ", idNumberEnc: ID_NUMBER_ENC }],
      ["idNumberEnc 缺失", { legalNameEnc: LEGAL_NAME_ENC, idNumberEnc: undefined }],
      ["idNumberEnc 是空串", { legalNameEnc: LEGAL_NAME_ENC, idNumberEnc: "" }],
    ])("通过时缺密文（%s）返回 missing-ciphertext 且记录保持 pending", async (_label, ciphertext) => {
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
  });
}
