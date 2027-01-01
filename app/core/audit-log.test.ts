import { describe, expect, it } from "vitest";

import { auditLogContract } from "./audit-log-contract";
import type { AuditAction, AuditEntry } from "./audit-log";
import {
  AUDIT_ACTIONS,
  FINANCE_AUDIT_ACTIONS,
  findUnclassifiedAuditActions,
  InMemoryAuditLog,
  NON_FINANCE_AUDIT_ACTIONS,
} from "./audit-log";
import { FakeClock } from "./fakes/clock";
import { InMemoryRepository } from "./fakes/repository/in-memory-repository";

// InMemoryAuditLog 的合约（PG 侧在 app/db/postgres-repository.test.ts，
// 那边有守卫测试规定连 PG 的用例只能放那个文件）。
auditLogContract("InMemoryAuditLog", async () => {
  // make 每次新建实例：beforeEach 拿到的就是空存储，reset 无事可做
  const clock = new FakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const log = new InMemoryAuditLog(clock);
  return {
    log,
    reset: async () => {},
    // 造历史记录：把时钟拨回 msAgo 毫秒之前写入，再拨回现在（#3333
    // recordView 窗口去重用例）
    seedAt: async (entry, msAgo) => {
      clock.advance(-msAgo);
      await log.record([entry]);
      clock.advance(msAgo);
    },
  };
});

// exclusive 在 runAudited 里改取事务级锁（#3267）后，内存实现要与 PG 的
// 新行为一致：runAudited 开内存环境作用域（in-memory-ambient.ts），
// exclusive 在里面同 key 重入照常执行、换 key 抛与 PG 逐字相同的错误
//（一个事务只拿一把锁；#3270 落实 #3267 审核追加的要求）；作用域外
// 不受影响，锁的串行照旧由每个 key 的 promise 链保证。
describe("InMemoryAuditLog.runAudited 里调 exclusive（#3267、#3270）", () => {
  const entries = (): AuditEntry[] => [
    {
      actor: { kind: "user", userId: "operator-1" },
      action: "payoutLine.recordResult",
      subject: { type: "user", id: "worker-1" },
      object: null,
      scopeOrganizationId: null,
      reason: null,
    },
  ];

  it("runAudited 里调 exclusive：fn 执行、审计追加（与 PG 行为一致）", async () => {
    const clock = new FakeClock(new Date("2026-03-01T09:00:00.000Z"));
    const log = new InMemoryAuditLog(clock);
    const repo = new InMemoryRepository();
    const result = await log.runAudited(entries, async () =>
      repo.exclusive("payout", async () => "registered"),
    );
    expect(result).toBe("registered");
    const { rows, total } = await log.list({}, { page: 1, pageSize: 10 });
    expect(total).toBe(1);
    expect(rows[0]!.action).toBe("payoutLine.recordResult");
  });

  it("runAudited 里同 key 重入照常执行：两次都跑，不自己等自己，审计随成功的 runAudited 追加", async () => {
    const clock = new FakeClock(new Date("2026-03-01T09:00:00.000Z"));
    const log = new InMemoryAuditLog(clock);
    const repo = new InMemoryRepository();
    const ran: string[] = [];
    await log.runAudited(entries, async () => {
      await repo.exclusive("payout", async () => {
        ran.push("payout-1");
      });
      await repo.exclusive("payout", async () => {
        ran.push("payout-2");
      });
      return "done";
    });
    expect(ran).toEqual(["payout-1", "payout-2"]);
    expect((await log.list({}, { page: 1, pageSize: 10 })).total).toBe(1);
  });

  it("runAudited 里换另一个 key 抛错，文案与 PG 逐字相同；审计不追加", async () => {
    const clock = new FakeClock(new Date("2026-03-01T09:00:00.000Z"));
    const log = new InMemoryAuditLog(clock);
    const repo = new InMemoryRepository();
    const ran: string[] = [];
    await expect(
      log.runAudited(entries, async () => {
        await repo.exclusive("payout", async () => {
          ran.push("payout");
        });
        await repo.exclusive("advance", async () => {
          ran.push("advance");
        });
        return "never";
      }),
    ).rejects.toThrow(
      "同一环境事务只能拿一把 exclusive 锁：已持有 payout，又请求 advance",
    );
    // 第一把锁里的 fn 已跑的部分照旧（内存没有事务可回滚），但换 key 的
    // 调用没跑、审计不随失败的 runAudited 追加。
    expect(ran).toEqual(["payout"]);
    expect((await log.list({}, { page: 1, pageSize: 10 })).total).toBe(0);
  });

  it("runAudited 外先后拿两个 key 照常执行；作用域不漏到后面的 runAudited", async () => {
    const clock = new FakeClock(new Date("2026-03-01T09:00:00.000Z"));
    const log = new InMemoryAuditLog(clock);
    const repo = new InMemoryRepository();
    const ran: string[] = [];
    await repo.exclusive("payout", async () => {
      ran.push("payout");
    });
    await repo.exclusive("advance", async () => {
      ran.push("advance");
    });
    expect(ran).toEqual(["payout", "advance"]);
    // 上面一轮 runAudited 抛错只影响那一轮：新开一轮又能拿第一把锁
    await expect(
      log.runAudited(entries, () =>
        repo.exclusive("payout", async () => "again"),
      ),
    ).resolves.toBe("again");
    expect((await log.list({}, { page: 1, pageSize: 10 })).total).toBe(1);
  });

  it("runAudited 的 fn 抛错：审计不追加，错误原样冒出", async () => {
    const clock = new FakeClock(new Date("2026-03-01T09:00:00.000Z"));
    const log = new InMemoryAuditLog(clock);
    const repo = new InMemoryRepository();
    const ran: string[] = [];
    await expect(
      log.runAudited(entries, async () => {
        await repo.exclusive("payout", async () => {
          ran.push("boom");
        });
        throw new Error("exclusive 的 fn 失败");
      }),
    ).rejects.toThrow("exclusive 的 fn 失败");
    expect(ran).toEqual(["boom"]);
    expect((await log.list({}, { page: 1, pageSize: 10 })).total).toBe(0);
  });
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

  // #3709：企业单上标记 / 撤销 Worker 不是资金动作，归到非资金类
  //（general 运营看得到）。上面的并集用例只保证「归了类」，归错到资金类
  // 仍会全绿，所以这里逐个码锁死归属。
  it("企业单上标记 / 撤销 Worker 的两个动作码（#3709）归入非资金类，不在资金类", () => {
    expect(NON_FINANCE_AUDIT_ACTIONS).toContain("requesterMark.set");
    expect(NON_FINANCE_AUDIT_ACTIONS).toContain("requesterMark.remove");
    expect(FINANCE_AUDIT_ACTIONS).not.toContain("requesterMark.set");
    expect(FINANCE_AUDIT_ACTIONS).not.toContain("requesterMark.remove");
  });
});
