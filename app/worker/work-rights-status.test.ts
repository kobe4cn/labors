// workRightsStatusFrom（#2753，ADR 0023）：五种状态各一例，存量已通过
// 记录（不带 workRightsType）读出「未提交」；到期日边界——等于 today 算
// 已通过、早一天算已过期。写法照 identityStatusFromLatest 的用例组。
import { describe, expect, it } from "vitest";

import type { IdentityVerification } from "../core/identity-verification";
import { workRightsStatusFrom } from "./work-rights-status";

const TODAY = "2026-12-11";

function record(overrides: Partial<IdentityVerification>): IdentityVerification {
  return {
    id: "iv-1",
    workerId: "worker-1",
    documentType: "passport",
    expiresOn: "2099-01-01",
    idPhotoRef: "identity/id.jpg",
    selfieRef: "identity/selfie.jpg",
    status: "verified",
    submittedAt: new Date("2026-12-01T00:00:00Z"),
    seq: 1,
    ...overrides,
  };
}

describe("workRightsStatusFrom", () => {
  it("没有记录：none", () => {
    expect(workRightsStatusFrom(undefined, undefined, TODAY)).toEqual({
      status: "none",
      type: null,
      visaExpiresOn: null,
    });
  });

  it("最新一条 pending 且带类型：pending", () => {
    const latest = record({ status: "pending", workRightsType: "citizen" });
    expect(workRightsStatusFrom(latest, undefined, TODAY)).toEqual({
      status: "pending",
      type: "citizen",
      visaExpiresOn: null,
    });
  });

  it("最新一条 rejected 且带类型：rejected", () => {
    const latest = record({
      status: "rejected",
      rejectReason: "Proof unreadable",
      workRightsType: "open_work_visa",
    });
    expect(workRightsStatusFrom(latest, undefined, TODAY)).toEqual({
      status: "rejected",
      type: "open_work_visa",
      visaExpiresOn: null,
    });
  });

  it("已通过的开放工签未到期：verified，带签证到期日", () => {
    const latest = record({
      status: "verified",
      workRightsType: "open_work_visa",
      visaExpiresOn: "2027-03-31",
    });
    expect(workRightsStatusFrom(latest, latest, TODAY)).toEqual({
      status: "verified",
      type: "open_work_visa",
      visaExpiresOn: "2027-03-31",
    });
  });

  it("已通过的公民（无到期日）：verified，不带到期日", () => {
    const latest = record({ status: "verified", workRightsType: "citizen" });
    expect(workRightsStatusFrom(latest, latest, TODAY)).toEqual({
      status: "verified",
      type: "citizen",
      visaExpiresOn: null,
    });
  });

  it("到期日等于 today：verified（当天仍算有效）", () => {
    const latest = record({
      status: "verified",
      workRightsType: "open_work_visa",
      visaExpiresOn: "2026-12-11",
    });
    expect(workRightsStatusFrom(latest, latest, TODAY).status).toBe("verified");
  });

  it("到期日早于今天：expired，仍显示到期日", () => {
    const latest = record({
      status: "verified",
      workRightsType: "open_work_visa",
      visaExpiresOn: "2026-12-10",
    });
    expect(workRightsStatusFrom(latest, latest, TODAY)).toEqual({
      status: "expired",
      type: "open_work_visa",
      visaExpiresOn: "2026-12-10",
    });
  });

  it("存量记录：已通过但不带类型，读出 none（可重新提交）", () => {
    const latest = record({ status: "verified" });
    expect(workRightsStatusFrom(latest, latest, TODAY)).toEqual({
      status: "none",
      type: null,
      visaExpiresOn: null,
    });
  });

  it("存量已通过（不带类型）加一条新的 pending（带类型）：pending", () => {
    const legacy = record({ seq: 1, status: "verified" });
    const pending = record({
      seq: 2,
      status: "pending",
      workRightsType: "resident_visa",
    });
    expect(workRightsStatusFrom(pending, legacy, TODAY)).toEqual({
      status: "pending",
      type: "resident_visa",
      visaExpiresOn: null,
    });
  });

  it("存量 pending（不带类型）：落到已通过记录的口径，无已通过记录时 none", () => {
    const latest = record({ status: "pending" });
    expect(workRightsStatusFrom(latest, undefined, TODAY)).toEqual({
      status: "none",
      type: null,
      visaExpiresOn: null,
    });
  });

  it("最新一条 rejected 不带类型（存量被驳回）、有更早的已通过：按已通过记录推", () => {
    const verified = record({ seq: 1, status: "verified", workRightsType: "citizen" });
    const rejected = record({
      seq: 2,
      status: "rejected",
      rejectReason: "Proof unreadable",
    });
    expect(workRightsStatusFrom(rejected, verified, TODAY)).toEqual({
      status: "verified",
      type: "citizen",
      visaExpiresOn: null,
    });
  });
});
