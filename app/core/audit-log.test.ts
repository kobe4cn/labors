import { describe, expect, it } from "vitest";

import { auditLogContract } from "./audit-log-contract";
import type { AuditAction } from "./audit-log";
import {
  AUDIT_ACTIONS,
  FINANCE_AUDIT_ACTIONS,
  findUnclassifiedAuditActions,
  InMemoryAuditLog,
  NON_FINANCE_AUDIT_ACTIONS,
} from "./audit-log";
import { FakeClock } from "./fakes/clock";

// InMemoryAuditLog 的合约（PG 侧在 app/db/postgres-repository.test.ts，
// 那边有守卫测试规定连 PG 的用例只能放那个文件）。
auditLogContract("InMemoryAuditLog", async () => {
  // make 每次新建实例：beforeEach 拿到的就是空存储，reset 无事可做
  const clock = new FakeClock(new Date("2026-01-01T00:00:00.000Z"));
  return { log: new InMemoryAuditLog(clock), reset: async () => {} };
});

// 时钟注入是内存实现特有的（PG 用 now()），在合约之外单独锁
describe("InMemoryAuditLog 时钟注入", () => {
  const entry = (action: AuditAction) => ({
    actor: { kind: "user", userId: "u1" } as const,
    action,
    subject: null,
    object: null,
    scopeOrganizationId: null,
    reason: null,
  });

  it("occurredAt 取注入时钟的 now()：两次 record 之间拨动时钟，列表按时刻倒序", async () => {
    const clock = new FakeClock(new Date("2026-03-01T09:00:00.000Z"));
    const log = new InMemoryAuditLog(clock);
    await log.record([entry("worker.ban")]);
    clock.advance(1000);
    const secondAt = clock.now();
    clock.advance(1000);
    await log.record([entry("worker.unban")]);

    const { rows } = await log.list({}, { page: 1, pageSize: 10 });
    expect(rows.map((r) => r.action)).toEqual(["worker.unban", "worker.ban"]);
    // 时刻逐条对上注入时钟
    expect(rows[1]!.occurredAt).toEqual(new Date("2026-03-01T09:00:00.000Z"));
    expect(rows[0]!.occurredAt).toEqual(new Date(secondAt.getTime() + 1000));
  });

  it("时钟不动时多次 record 共用同一时刻：列表按 id 倒序（全序稳定）", async () => {
    const log = new InMemoryAuditLog(
      new FakeClock(new Date("2026-03-01T09:00:00.000Z")),
    );
    for (let i = 0; i < 3; i++) {
      await log.record([entry("worker.ban")]);
    }
    const { rows } = await log.list({}, { page: 1, pageSize: 10 });
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.occurredAt.getTime())).size).toBe(1);
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1]!.id > rows[i]!.id).toBe(true);
    }
  });

  it("list 返回副本：改返回值的 occurredAt 不影响存储", async () => {
    const log = new InMemoryAuditLog(
      new FakeClock(new Date("2026-03-01T09:00:00.000Z")),
    );
    await log.record([entry("worker.ban")]);
    const { rows } = await log.list({}, { page: 1, pageSize: 10 });
    rows[0]!.occurredAt.setTime(0);
    const again = await log.list({}, { page: 1, pageSize: 10 });
    expect(again.rows[0]!.occurredAt.getTime()).not.toBe(0);
  });
});

// 资金类动作集合（#3176，#3107「已决定」节）：审计记录页对 general 运营
// 按这组码排除，集合内容错了会漏藏或错藏资金记录，逐个码锁死。
describe("FINANCE_AUDIT_ACTIONS", () => {
  it("集合内容与数量：清单「资金」节全部 10 个，加 feeRate.schedule、feeRate.revoke、bankAccount.view、payoutFile.export，共 14 个", () => {
    expect(FINANCE_AUDIT_ACTIONS).toHaveLength(14);
    expect([...FINANCE_AUDIT_ACTIONS].sort()).toEqual(
      [
        "payout.run",
        "additionalBonus.grant",
        "payoutLine.recordResult",
        "payoutBatch.recordResult",
        "recovery.markCollecting",
        "recovery.collect",
        "recovery.writeOff",
        "gatewayRefund.void",
        "externalRefund.register",
        "guaranteeOfflineTransfer.register",
        "feeRate.schedule",
        "feeRate.revoke",
        "bankAccount.view",
        "payoutFile.export",
      ].sort(),
    );
  });

  it("每个码都在 AUDIT_ACTIONS 清单里，且没有重复", () => {
    for (const action of FINANCE_AUDIT_ACTIONS) {
      expect(AUDIT_ACTIONS).toContain(action);
    }
    expect(new Set(FINANCE_AUDIT_ACTIONS).size).toBe(
      FINANCE_AUDIT_ACTIONS.length,
    );
  });
});

// 非资金类动作集合（#3229）：每个动作码必须显式归入资金类或非资金类之一，
// 新增动作码忘了归类时下面用例变红，而不是默认对 general 可见。
describe("NON_FINANCE_AUDIT_ACTIONS", () => {
  it("与 FINANCE_AUDIT_ACTIONS 不相交，并集恰好等于 AUDIT_ACTIONS，自身没有重复", () => {
    const { unclassified, overlap, unknown } = findUnclassifiedAuditActions(
      AUDIT_ACTIONS,
      FINANCE_AUDIT_ACTIONS,
      NON_FINANCE_AUDIT_ACTIONS,
    );
    expect(unclassified).toEqual([]);
    expect(overlap).toEqual([]);
    expect(unknown).toEqual([]);
    expect(
      NON_FINANCE_AUDIT_ACTIONS.length + FINANCE_AUDIT_ACTIONS.length,
    ).toBe(AUDIT_ACTIONS.length);
    expect(new Set(NON_FINANCE_AUDIT_ACTIONS).size).toBe(
      NON_FINANCE_AUDIT_ACTIONS.length,
    );
  });

  it("反向验证：往 AUDIT_ACTIONS 加一个假码而不归类时，unclassified 恰好报出它", () => {
    const { unclassified } = findUnclassifiedAuditActions(
      [...AUDIT_ACTIONS, "fake.action"],
      FINANCE_AUDIT_ACTIONS,
      NON_FINANCE_AUDIT_ACTIONS,
    );
    expect(unclassified).toEqual(["fake.action"]);
  });

  it("反向验证：同一个码归入两边时报进 overlap，清单外的码报进 unknown", () => {
    const { overlap, unknown } = findUnclassifiedAuditActions(
      AUDIT_ACTIONS,
      FINANCE_AUDIT_ACTIONS,
      [...NON_FINANCE_AUDIT_ACTIONS, "payout.run", "ghost.code"],
    );
    expect(overlap).toEqual(["payout.run"]);
    expect(unknown).toEqual(["ghost.code"]);
  });
});
