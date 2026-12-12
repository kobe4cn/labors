// credentialAttention 的过期忽略规则（#761，Credential 11b/11）：
// 「我的」页的提醒标记只看两件事——有没有记录在提醒期（expiringSoon），
// 以及有没有真正过期的记录：同一 typeId 下已有 valid / expiringSoon /
// pending 的新记录时，旧记录的过期不算数（Worker 续期后不再打扰）；
// rejected 不算「新记录」（还是该提醒）。判定复用 credentialState，
// 这里只组合 per-type 的结论。
import { describe, expect, it } from "vitest";

import { credentialAttention } from "./credential-attention";
import { CREDENTIAL_REMINDER_DAYS } from "./credential";
import type { WorkerCredential } from "./ports/worker-profile";

const T0 = new Date("2027-01-10T08:00:00Z");
const DAY_MS = 24 * 3600_000;

/** 造一条记录：默认 verified、指定到期日与类型，其余字段填占位值。 */
function credential(overrides: {
  typeId?: string;
  status?: WorkerCredential["status"];
  expiresAt?: Date;
}): WorkerCredential {
  return {
    id: crypto.randomUUID(),
    workerId: "worker-1",
    typeId: overrides.typeId ?? "electrician",
    licenceNumber: "EW 123456",
    photoRef: "photo-ref",
    status: overrides.status ?? "verified",
    // pending / rejected 记录没有审核时间，这里跟仓库里的真实形状一致。
    expiresAt:
      overrides.status === "pending" || overrides.status === "rejected"
        ? undefined
        : (overrides.expiresAt ?? new Date(T0.getTime() + 365 * DAY_MS)),
    submittedAt: T0,
  };
}

/** 距 now 还剩 n 天的到期时刻（毫秒取整到天，避免时区/时刻差干扰边界）。 */
function inDays(days: number): Date {
  return new Date(T0.getTime() + days * DAY_MS);
}

describe("credentialAttention：提醒标记（#761）", () => {
  it("没有任何记录：false", () => {
    expect(credentialAttention([], T0)).toBe(false);
  });

  it("verified 剩 31 天（窗口外）：false；剩 30 天（提醒期）：true", () => {
    expect(
      credentialAttention([credential({ expiresAt: inDays(31) })], T0),
    ).toBe(false);
    expect(
      credentialAttention([credential({ expiresAt: inDays(30) })], T0),
    ).toBe(true);
  });

  it("已过期且同类型没有新记录：true", () => {
    expect(
      credentialAttention([credential({ expiresAt: inDays(-1) })], T0),
    ).toBe(true);
  });

  it("已过期但同类型另有 valid 记录：false（续期后旧记录不再打扰）", () => {
    const credentials = [
      credential({ expiresAt: inDays(-1) }),
      credential({ expiresAt: inDays(90) }),
    ];
    expect(credentialAttention(credentials, T0)).toBe(false);
  });

  it("已过期但同类型另有 expiringSoon 记录：true（提醒期本身要提醒）", () => {
    const credentials = [
      credential({ expiresAt: inDays(-1) }),
      credential({ expiresAt: inDays(CREDENTIAL_REMINDER_DAYS) }),
    ];
    expect(credentialAttention(credentials, T0)).toBe(true);
  });

  it("已过期但同类型只有 pending 记录：false（等审核，先不提醒）", () => {
    const credentials = [
      credential({ expiresAt: inDays(-1) }),
      credential({ status: "pending" }),
    ];
    expect(credentialAttention(credentials, T0)).toBe(false);
  });

  it("已过期且同类型只有 rejected 记录：true（驳回不是新记录）", () => {
    const credentials = [
      credential({ expiresAt: inDays(-1) }),
      credential({ status: "rejected" }),
    ];
    expect(credentialAttention(credentials, T0)).toBe(true);
  });

  it("不同 typeId 的 valid 记录抵消不了另一个类型的过期：true", () => {
    const credentials = [
      credential({ typeId: "electrician", expiresAt: inDays(-1) }),
      credential({ typeId: "plumber", expiresAt: inDays(90) }),
    ];
    expect(credentialAttention(credentials, T0)).toBe(true);
  });

  it("只有 pending / rejected 记录（没有 verified）：false", () => {
    expect(
      credentialAttention([credential({ status: "pending" })], T0),
    ).toBe(false);
    expect(
      credentialAttention([credential({ status: "rejected" })], T0),
    ).toBe(false);
  });
});
