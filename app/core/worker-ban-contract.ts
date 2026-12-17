import { beforeEach, describe, expect, it } from "vitest";

import type { UserRepository } from "./ports";
import type { WorkerBanEvent } from "./worker-ban-state";

/**
 * Worker Ban 的契约用例（#1937）：同一套用例分别跑 InMemoryRepository
 * （app/core/fakes.test.ts）和 PostgresRepository
 * （app/db/postgres-repository.test.ts，PG 用例只能放那个文件，见 #129），
 * 证明两个实现行为一致；「生效中」的判定两边都要与 activeBanFromEvents
 * 一致（app/core/worker-ban-state.ts）。本文件不是测试文件（名字不带
 * .test.），由各实现的测试文件调用（照 disputeStoreContract 的先例）。
 */
export interface WorkerBanHandle {
  repo: UserRepository;
  reset: () => Promise<void>;
}

const BAN_AT = new Date("2026-12-10T09:00:00.000Z");
const UNBAN_AT = new Date("2026-12-11T09:00:00.000Z");
const AFTER_UNBAN = new Date("2026-12-12T09:00:00.000Z");
const BAN_REASON = "Repeated no-shows after acceptance";
const UNBAN_REASON = "Worker appealed; records were wrong";

/** 用例各自造用户：手机号模块级递增，库里清空也不会撞唯一约束。 */
let userSeq = 0;

export function workerBanContract(
  name: string,
  make: () => Promise<WorkerBanHandle>,
): void {
  describe(name, () => {
    let repo: UserRepository;

    beforeEach(async () => {
      const handle = await make();
      repo = handle.repo;
      await handle.reset();
    });

    const createWorker = async (displayName?: string) =>
      repo.createUser({
        phone: `+642100000${String(++userSeq).padStart(3, "0")}`,
        role: "worker",
        ...(displayName === undefined ? {} : { displayName }),
      });

    const ban = (
      workerId: string,
      overrides?: Partial<Parameters<UserRepository["banWorker"]>[0]>,
    ) =>
      repo.banWorker({
        workerId,
        operatorId: "operator-1",
        reason: BAN_REASON,
        expiresAt: null,
        at: BAN_AT,
        ...overrides,
      });

    const unban = (
      workerId: string,
      overrides?: Partial<Parameters<UserRepository["unbanWorker"]>[0]>,
    ) =>
      repo.unbanWorker({
        workerId,
        operatorId: "operator-2",
        reason: UNBAN_REASON,
        at: UNBAN_AT,
        ...overrides,
      });

    it("banWorker 落一条 ban 事件；activeBanFor 返回理由、操作人与下 Ban 时刻，无到期时 expiresAt 为 null", async () => {
      const worker = await createWorker();
      await expect(ban(worker.id)).resolves.toBe(true);

      expect(await repo.activeBanFor(worker.id, BAN_AT)).toEqual({
        reason: BAN_REASON,
        expiresAt: null,
        bannedAt: BAN_AT,
        operatorId: "operator-1",
      });
      const events = await repo.listWorkerBanEvents(worker.id);
      expect(events).toEqual([
        {
          seq: expect.any(Number),
          workerId: worker.id,
          action: "ban",
          operatorId: "operator-1",
          reason: BAN_REASON,
          expiresAt: null,
          at: BAN_AT,
        },
      ]);
    });

    it("带到期日的 ban：到期前生效中并返回到期日，到期时刻起（≤ now）返回未 Ban", async () => {
      const worker = await createWorker();
      const expiresAt = new Date("2026-12-20T00:00:00.000Z");
      await expect(ban(worker.id, { expiresAt })).resolves.toBe(true);

      const before = new Date("2026-12-19T23:59:59.999Z");
      expect(await repo.activeBanFor(worker.id, before)).toEqual({
        reason: BAN_REASON,
        expiresAt,
        bannedAt: BAN_AT,
        operatorId: "operator-1",
      });
      // 到期时间 ≤ 传入的当前时间：未 Ban，同一个 Worker 换个 now 再查
      expect(await repo.activeBanFor(worker.id, expiresAt)).toBeNull();
      const after = new Date("2026-12-21T00:00:00.000Z");
      expect(await repo.activeBanFor(worker.id, after)).toBeNull();
      // 到期不写解除事件：表里还是那一条 ban（到期靠读取时判断）
      expect(await repo.listWorkerBanEvents(worker.id)).toHaveLength(1);
    });

    it("ban → unban → 再 ban：解除后返回未 Ban，之后可以再次 Ban（AC1）", async () => {
      const worker = await createWorker();
      await expect(ban(worker.id)).resolves.toBe(true);
      await expect(unban(worker.id)).resolves.toBe(true);
      expect(await repo.activeBanFor(worker.id, AFTER_UNBAN)).toBeNull();

      const rebanAt = new Date("2026-12-13T09:00:00.000Z");
      await expect(
        ban(worker.id, {
          operatorId: "operator-3",
          reason: "Same pattern resumed",
          at: rebanAt,
        }),
      ).resolves.toBe(true);
      expect(await repo.activeBanFor(worker.id, rebanAt)).toEqual({
        reason: "Same pattern resumed",
        expiresAt: null,
        bannedAt: rebanAt,
        operatorId: "operator-3",
      });
    });

    it("当前已被 Ban 时再下 Ban 被拒：返回 false、不写事件（AC2）", async () => {
      const worker = await createWorker();
      await expect(ban(worker.id)).resolves.toBe(true);

      await expect(
        ban(worker.id, {
          operatorId: "operator-2",
          reason: "Second ban while active",
        }),
      ).resolves.toBe(false);
      // 仍然只有第一条 ban 事件
      expect(await repo.listWorkerBanEvents(worker.id)).toEqual([
        expect.objectContaining({ action: "ban", operatorId: "operator-1" }),
      ]);
    });

    it("当前没被 Ban 时解除被拒：从未 Ban、已解除过、已到期各返回 false、不写事件（AC2）", async () => {
      const worker = await createWorker();
      // 从未 Ban
      await expect(unban(worker.id)).resolves.toBe(false);
      expect(await repo.listWorkerBanEvents(worker.id)).toEqual([]);

      // 已解除过：再解除返回 false
      await expect(ban(worker.id)).resolves.toBe(true);
      await expect(unban(worker.id)).resolves.toBe(true);
      await expect(unban(worker.id)).resolves.toBe(false);
      expect(
        (await repo.listWorkerBanEvents(worker.id)).map((e) => e.action),
      ).toEqual(["ban", "unban"]);

      // 已到期：按入参 at 判断已到期后解除同样被拒
      const expiresAt = new Date("2026-12-20T00:00:00.000Z");
      await expect(ban(worker.id, { expiresAt })).resolves.toBe(true);
      const afterExpiry = new Date("2026-12-21T00:00:00.000Z");
      await expect(unban(worker.id, { at: afterExpiry })).resolves.toBe(false);
      expect(
        (await repo.listWorkerBanEvents(worker.id)).map((e) => e.action),
      ).toEqual(["ban", "unban", "ban"]);
    });

    it("并发两次下 Ban：恰好一次成功，只有一条 ban 事件（AC2）", async () => {
      const worker = await createWorker();
      const results = await Promise.all([
        ban(worker.id, { operatorId: "operator-2" }),
        ban(worker.id, { operatorId: "operator-3" }),
      ]);
      expect(results.filter((ok) => ok)).toHaveLength(1);

      const events = await repo.listWorkerBanEvents(worker.id);
      expect(events).toHaveLength(1);
      expect(events[0]!.action).toBe("ban");
      // 留下的是成功那一次的操作人
      expect(["operator-2", "operator-3"]).toContain(events[0]!.operatorId);
      expect(await repo.activeBanFor(worker.id, BAN_AT)).not.toBeNull();
    });

    it("listWorkerBanEvents 按发生顺序升序返回全部事件（ban 与 unban 交错），别的 Worker 的不混入（AC3）", async () => {
      const worker = await createWorker();
      const other = await createWorker();
      const rebanAt = new Date("2026-12-13T09:00:00.000Z");

      await expect(ban(worker.id)).resolves.toBe(true);
      await expect(ban(other.id, { operatorId: "operator-4" })).resolves.toBe(true);
      await expect(unban(worker.id)).resolves.toBe(true);
      await expect(
        ban(worker.id, {
          operatorId: "operator-3",
          reason: "Same pattern resumed",
          expiresAt: new Date("2026-12-31T00:00:00.000Z"),
          at: rebanAt,
        }),
      ).resolves.toBe(true);

      const events = await repo.listWorkerBanEvents(worker.id);
      expect(events.map((e) => [e.action, e.operatorId])).toEqual([
        ["ban", "operator-1"],
        ["unban", "operator-2"],
        ["ban", "operator-3"],
      ]);
      // 顺序与 seq 一致，理由、时刻、到期日逐条对上（AC3 的审计字段）
      expect(events[0]!.seq).toBeLessThan(events[1]!.seq);
      expect(events[1]!.seq).toBeLessThan(events[2]!.seq);
      expect(events.map((e) => e.reason)).toEqual([
        BAN_REASON,
        UNBAN_REASON,
        "Same pattern resumed",
      ]);
      expect(events.map((e) => e.at)).toEqual([BAN_AT, UNBAN_AT, rebanAt]);
      expect(
        events.map((e) => e.expiresAt),
      ).toEqual([null, null, new Date("2026-12-31T00:00:00.000Z")]);
      expect(events.every((e) => e.workerId === worker.id)).toBe(true);

      // other 自己只有那一条，worker 的事件不混入
      expect(await repo.listWorkerBanEvents(other.id)).toEqual([
        expect.objectContaining({ action: "ban", operatorId: "operator-4" }),
      ]);
    });

    it("listWorkersWithBan 列出全部 Worker（没存资料的也算）及当前 Ban 状态，非 Worker 不混入", async () => {
      const named = await createWorker("Worker One");
      const unnamed = await createWorker();
      const banned = await createWorker("Worker Three");
      const expiresAt = new Date("2026-12-31T00:00:00.000Z");
      await expect(
        ban(banned.id, { operatorId: "operator-2", expiresAt }),
      ).resolves.toBe(true);
      // 非 Worker：requester / operator 都不进列表
      const requester = await repo.createUser({
        phone: `+642100000${String(++userSeq).padStart(3, "0")}`,
        role: "requester",
      });
      await repo.createUser({
        phone: `+642100000${String(++userSeq).padStart(3, "0")}`,
        role: "operator",
      });

      const rows = await repo.listWorkersWithBan(BAN_AT);
      expect(rows.map((r) => r.id).sort()).toEqual(
        [named.id, unnamed.id, banned.id].sort(),
      );
      expect(rows.map((r) => r.id)).not.toContain(requester.id);

      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(named.id)).toEqual({
        id: named.id,
        name: "Worker One",
        ban: null,
      });
      // 没存资料的 Worker：name 是 null、ban 是 null
      expect(byId.get(unnamed.id)).toEqual({
        id: unnamed.id,
        name: null,
        ban: null,
      });
      expect(byId.get(banned.id)).toEqual({
        id: banned.id,
        name: "Worker Three",
        ban: {
          reason: BAN_REASON,
          expiresAt,
          bannedAt: BAN_AT,
          operatorId: "operator-2",
        },
      });
    });

    it("workerId 形状不合法（含控制字符、斜杠、超长、非字符串相邻类别）：读按空处理、写返回 false，不碰存储", async () => {
      const bad = ["a\0b", "../x", "x".repeat(500), ""] as const;
      for (const workerId of bad) {
        await expect(ban(workerId)).resolves.toBe(false);
        await expect(unban(workerId)).resolves.toBe(false);
        expect(await repo.activeBanFor(workerId, BAN_AT)).toBeNull();
        expect(await repo.listWorkerBanEvents(workerId)).toEqual([]);
      }
      // 存储没被碰：列表查询照常工作
      expect(await repo.listWorkersWithBan(BAN_AT)).toEqual([]);
    });

    it("workerId 形状合法但用户不存在：写入抛错（信息只带 id），读按空处理", async () => {
      const missing = "ghost-worker";
      await expect(ban(missing)).rejects.toThrow(/not found/);
      await expect(unban(missing)).rejects.toThrow(/not found/);
      expect(await repo.activeBanFor(missing, BAN_AT)).toBeNull();
      expect(await repo.listWorkerBanEvents(missing)).toEqual([]);
    });
  });
}
