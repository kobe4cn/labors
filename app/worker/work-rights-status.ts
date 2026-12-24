// Worker 核验页的工作权利状态推导（#2753，工作权利核验 3/10，ADR 0023）：
// 只凭最新一条记录（latestFor）与最新一条已通过记录（latestVerifiedFor）
// 推出五种状态。不放 app/core/identity-verification.ts——core 的实现文件
// 引用面已经稳定，本口径只有 Worker 核验页一个调用方。存量口径：#2751
// 之前的已通过记录不带 workRightsType，读出为「未提交」（none），可以
// 重新提交；日期比较用 YYYY-MM-DD 字符串直比（新西兰当地日，同
// identityStatusOf 的 expiresOn 口径）。
import type {
  IdentityVerification,
  WorkRightsType,
} from "../core/identity-verification";

/** 五种状态与 identity.status 的色调映射（IDENTITY_STATUS_TONE）同值集。 */
export type WorkRightsStatusName =
  | "none"
  | "pending"
  | "verified"
  | "rejected"
  | "expired";

export interface WorkRightsStatus {
  status: WorkRightsStatusName;
  /** 声明的工作权利类型；「未提交」时为 null。 */
  type: WorkRightsType | null;
  /** 签证到期日 YYYY-MM-DD；只有已通过的 open_work_visa 记录带，其余 null。 */
  visaExpiresOn: string | null;
}

/**
 * 最新一条 pending / rejected 且带类型 → pending / rejected（审核中的
 * 提交或被驳回的提交）；否则看最新一条已通过记录：带类型且（无到期日
 * 或到期日不早于 today）→ verified，到期日早于 today → expired；已通过
 * 记录不带类型（存量）或没有任何记录 → none。
 */
export function workRightsStatusFrom(
  latest: IdentityVerification | undefined,
  latestVerified: IdentityVerification | undefined,
  today: string,
): WorkRightsStatus {
  const of = (
    status: WorkRightsStatusName,
    record: IdentityVerification,
  ): WorkRightsStatus => ({
    status,
    type: record.workRightsType ?? null,
    visaExpiresOn: record.visaExpiresOn ?? null,
  });
  if (latest?.status === "pending" || latest?.status === "rejected") {
    if (latest.workRightsType !== undefined) return of(latest.status, latest);
  }
  const verified = latestVerified;
  if (verified === undefined || verified.workRightsType === undefined) {
    return { status: "none", type: null, visaExpiresOn: null };
  }
  if (verified.visaExpiresOn !== undefined && verified.visaExpiresOn < today) {
    return of("expired", verified);
  }
  return of("verified", verified);
}
