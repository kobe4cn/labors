// 身份核验记录的测试造数（#2519）：命令层与 Worker 路由测试共用，按
// 正式端口写入（先 submit 再 review），不直接改记录。只给测试用。
import { randomUUID } from "node:crypto";

import type {
  IdentityVerificationStore,
  WorkRightsType,
} from "../core/identity-verification";
import {
  ID_NUMBER_ENC,
  LEGAL_NAME_ENC,
  VISA_NUMBER_ENC,
} from "../core/identity-verification-contract";

/** 远期有效期与早已过去的有效期：门槛用真实时钟取「今天」，FakeClock 拨不动。 */
export const IDENTITY_VALID_UNTIL = "2099-12-31";
export const IDENTITY_EXPIRED_ON = "2000-01-01";

const AT = new Date("2026-12-11T08:00:00.000Z");

/**
 * 工作权利造数（#2756）：缺省为公民（verified 记录默认带工作权利，否则
 * 会被 #2756 的抢单门槛拦下）；显式传 null 造存量空列（工作权利未提交）。
 * 开放工签必须带 visaExpiresOn（由 Operator 审核录入，Store 校验完整性）。
 */
export type SeedWorkRights =
  | { type: Exclude<WorkRightsType, "open_work_visa"> }
  | { type: "open_work_visa"; visaExpiresOn: string }
  | null;

/**
 * 给 Worker 写一条核验记录：outcome 为 pending 时只提交不审核，否则提交后
 * 按 verified / rejected 审核。workRights 缺省为公民，显式传 null 造存量
 * 空列。写入失败（如已有 pending）直接抛错。
 */
export async function seedIdentityRecord(
  store: IdentityVerificationStore,
  workerId: string,
  outcome: "pending" | "verified" | "rejected",
  expiresOn: string = IDENTITY_VALID_UNTIL,
  workRights: SeedWorkRights = { type: "citizen" },
): Promise<void> {
  const id = `iv-${randomUUID()}`;
  const submitted = await store.submit({
    id,
    workerId,
    documentType: "passport",
    expiresOn,
    idPhotoRef: randomUUID(),
    selfieRef: randomUUID(),
    submittedAt: AT,
    // 工作权利类型在提交时选定（#2753），签证到期日由审核录入（#2754）。
    ...(workRights === null ? {} : { workRightsType: workRights.type }),
  });
  if (!submitted.ok) {
    throw new Error(`seedIdentityRecord submit failed: ${submitted.error}`);
  }
  if (outcome === "pending") return;
  const reviewed = await store.review(
    id,
    outcome === "verified"
      ? {
          verified: true,
          reviewerId: "operator-1",
          at: AT,
          legalNameEnc: LEGAL_NAME_ENC,
          idNumberEnc: ID_NUMBER_ENC,
          // 生效类型保留提交时的值；开放工签的到期日与签证号密文由审核
          // 录入（缺了 Store 返回 missing-ciphertext）。
          ...(workRights?.type === "open_work_visa"
            ? {
                visaExpiresOn: workRights.visaExpiresOn,
                visaNumberEnc: VISA_NUMBER_ENC,
              }
            : {}),
        }
      : {
          verified: false,
          reason: "Photo is too blurry",
          reviewerId: "operator-1",
          at: AT,
        },
  );
  if (!reviewed.ok) {
    throw new Error(`seedIdentityRecord review failed: ${reviewed.error}`);
  }
}
