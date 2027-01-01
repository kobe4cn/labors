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

    // ---- searchWorkersWithBan（#3805，#3736 拆 2/3：运营列表搜索）----

    /**
     * 搜索用例的账号：显式 id 让「按 id 升序」与插入顺序不同（不排序的
     * 实现会变红）；手机号在用例内唯一（每个用例前库里已清空）。
     */
    const createSearchUser = (input: {
      id: string;
      phone: string;
      role: "worker" | "requester" | "operator";
      displayName?: string;
    }) => repo.createUser(input);

    it("searchWorkersWithBan 按显示名子串匹配（大小写不同也命中）；不匹配的 Worker、非 Worker、没存显示名的都不混入；按 id 升序，Ban 状态与 listWorkersWithBan 一致", async () => {
      // 插入顺序故意不是 id 顺序。
      const aroha = await createSearchUser({ id: "worker-c", phone: "+64220001003", role: "worker", displayName: "Aroha Ngata" });
      const tangata = await createSearchUser({ id: "worker-a", phone: "+64220001001", role: "worker", displayName: "TANGATA Wiremu" });
      const hone = await createSearchUser({ id: "worker-b", phone: "+64220001002", role: "worker", displayName: "Hone Smith" });
      const unnamed = await createSearchUser({ id: "worker-d", phone: "+64220001004", role: "worker" });
      await createSearchUser({ id: "worker-e", phone: "+64220001005", role: "worker", displayName: "Aroha Black" });
      const expiresAt = new Date("2026-12-31T00:00:00.000Z");
      await expect(ban(hone.id, { operatorId: "operator-3", expiresAt })).resolves.toBe(true);
      // 下过又解除：Ban 状态是 null
      await expect(ban(aroha.id)).resolves.toBe(true);
      await expect(unban(aroha.id)).resolves.toBe(true);
      // 非 Worker：名字带同一片段、手机号后缀也相同，都不该混入
      await createSearchUser({ id: "requester-search", phone: "+64220002001", role: "requester", displayName: "Aroha Requester" });
      await createSearchUser({ id: "operator-search", phone: "+64220002002", role: "operator", displayName: "TANGATA Operator" });

      // 先确认夹具都在：7 个账号里 5 个 Worker（非 Worker 不在全列表）
      expect(await repo.listWorkersWithBan(BAN_AT)).toHaveLength(5);

      const rows = await repo.searchWorkersWithBan(BAN_AT, "aroha");
      // 按 id 升序（不是插入顺序），恰好是两个名字带 aroha 的 Worker；
      // 同名的 Requester、没存显示名的 Worker 都不混入
      expect(rows.map((r) => r.id)).toEqual([aroha.id, "worker-e"]);

      // 形状与 Ban 状态逐行等于 listWorkersWithBan 的同一行
      const listed = new Map(
        (await repo.listWorkersWithBan(BAN_AT)).map((r) => [r.id, r]),
      );
      expect(rows).toEqual([aroha.id, "worker-e"].map((id) => listed.get(id)));
      expect(listed.get("worker-e")).toEqual({ id: "worker-e", name: "Aroha Black", ban: null });
      expect(listed.get(aroha.id)).toEqual({ id: aroha.id, name: "Aroha Ngata", ban: null });

      // 大写搜小写；命中带 Ban 的 Worker 时 ban 原样带出
      const bannedRow = await repo.searchWorkersWithBan(BAN_AT, "HONE sm");
      expect(bannedRow).toEqual([
        {
          id: hone.id,
          name: "Hone Smith",
          ban: { reason: BAN_REASON, expiresAt, bannedAt: BAN_AT, operatorId: "operator-3" },
        },
      ]);
      // 读到的时刻决定「生效中」，与 listWorkersWithBan 同一判定
      expect(await repo.searchWorkersWithBan(new Date("2027-01-01T00:00:00.000Z"), "HONE sm")).toEqual([
        { id: hone.id, name: "Hone Smith", ban: null },
      ]);

      // 子串在中间 / 大小写混合
      expect((await repo.searchWorkersWithBan(BAN_AT, "gata W")).map((r) => r.id)).toEqual([tangata.id]);
      // 没存显示名的 Worker 不按名字命中（它只能靠手机号后缀找到，
      // 见下一个用例）；user id 里带 worker 也不算
      expect((await repo.searchWorkersWithBan(BAN_AT, "worker")).map((r) => r.id)).toEqual([]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "a")).map((r) => r.id)).toEqual([
        tangata.id,
        aroha.id,
        "worker-e",
      ]);
      // 返回值不带手机号
      expect(Object.keys(rows[0]).sort()).toEqual(["ban", "id", "name"]);
    });

    it("searchWorkersWithBan 按手机号后缀匹配：去掉空格后是 ≥3 位纯 ASCII 数字时按 phone 后缀命中，与显示名规则任一命中；不足 3 位只按显示名", async () => {
      const tail2 = await createSearchUser({ id: "worker-p2", phone: "+64210000002", role: "worker", displayName: "Aroha Ngata" });
      const tail3 = await createSearchUser({ id: "worker-p3", phone: "+64210000003", role: "worker", displayName: "Hone Smith" });
      // 没存显示名：只能靠手机号后缀找到
      const unnamed = await createSearchUser({ id: "worker-p5", phone: "+64210000005", role: "worker" });
      // 名字里带同样的数字：显示名规则命中
      const named42 = await createSearchUser({ id: "worker-p6", phone: "+64210000006", role: "worker", displayName: "Crew 0002" });
      await createSearchUser({ id: "requester-p4", phone: "+64210000004", role: "requester", displayName: "Aroha Requester" });

      expect((await repo.listWorkersWithBan(BAN_AT)).map((r) => r.id).sort()).toEqual(
        ["worker-p2", "worker-p3", "worker-p5", "worker-p6"],
      );

      // 后 4 位：phone 以它结尾的 Worker，加上显示名里带这串数字的 Worker
      expect((await repo.searchWorkersWithBan(BAN_AT, "0002")).map((r) => r.id)).toEqual([tail2.id, named42.id]);
      // 同一后缀的 Requester 不混入
      expect(await repo.searchWorkersWithBan(BAN_AT, "0004")).toEqual([]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "0003")).map((r) => r.id)).toEqual([tail3.id]);
      // 没存显示名的 Worker 靠手机号后缀命中
      expect((await repo.searchWorkersWithBan(BAN_AT, "0005")).map((r) => r.id)).toEqual([unnamed.id]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "0005"))).toEqual([{ id: unnamed.id, name: null, ban: null }]);
      // 带空格：去掉空格后按后缀匹配
      expect((await repo.searchWorkersWithBan(BAN_AT, "000 002")).map((r) => r.id)).toEqual([tail2.id]);
      // 两条规则任一命中：显示名带这串数字的也算（按 id 升序）
      expect((await repo.searchWorkersWithBan(BAN_AT, "002")).map((r) => r.id)).toEqual([tail2.id, named42.id]);
      // 不足 3 位不按手机号匹配，只按显示名
      expect((await repo.searchWorkersWithBan(BAN_AT, "02")).map((r) => r.id)).toEqual([named42.id]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "3")).map((r) => r.id)).toEqual([]);
      // 不是纯 ASCII 数字（带 +、连字符、全角数字）就不按手机号后缀匹配：
      // 原样粘贴完整手机号也只按显示名找（两个实现共用
      // workerSearchPhoneDigits 判定）
      expect(await repo.searchWorkersWithBan(BAN_AT, "+64210000002")).toEqual([]);
      expect(await repo.searchWorkersWithBan(BAN_AT, "000-002")).toEqual([]);
      expect(await repo.searchWorkersWithBan(BAN_AT, "０００２")).toEqual([]);
      // 更长的数字串同样按后缀命中
      expect((await repo.searchWorkersWithBan(BAN_AT, "10000003")).map((r) => r.id)).toEqual([tail3.id]);
      // 是后缀匹配、不是子串匹配：只出现在手机号中间、不在结尾的数字串搜不到
      // （这几串也不在任何显示名里，排除显示名规则碰巧命中）
      expect(await repo.searchWorkersWithBan(BAN_AT, "6421")).toEqual([]);
      expect(await repo.searchWorkersWithBan(BAN_AT, "2100")).toEqual([]);
      expect(await repo.searchWorkersWithBan(BAN_AT, "1000")).toEqual([]);
    });

    it("searchWorkersWithBan 的 %、_、\\ 按字面匹配，不当通配符", async () => {
      const percent = await createSearchUser({ id: "worker-l1", phone: "+64220003001", role: "worker", displayName: "100% Crew" });
      const underscore = await createSearchUser({ id: "worker-l2", phone: "+64220003002", role: "worker", displayName: "under_score" });
      const backslash = await createSearchUser({ id: "worker-l3", phone: "+64220003003", role: "worker", displayName: "back\\slash" });
      const plain = await createSearchUser({ id: "worker-l4", phone: "+64220003004", role: "worker", displayName: "Aroha Ngata" });
      await createSearchUser({ id: "worker-l5", phone: "+64220003005", role: "worker", displayName: "1000 Crew" });
      expect(await repo.listWorkersWithBan(BAN_AT)).toHaveLength(5);

      // 不转义时 %%% / %_% 会带出全部 5 个有显示名的 Worker
      expect((await repo.searchWorkersWithBan(BAN_AT, "%")).map((r) => r.id)).toEqual([percent.id]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "_")).map((r) => r.id)).toEqual([underscore.id]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "\\")).map((r) => r.id)).toEqual([backslash.id]);
      // 通配符与普通字符混在一起
      expect((await repo.searchWorkersWithBan(BAN_AT, "100%")).map((r) => r.id)).toEqual([percent.id]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "0% c")).map((r) => r.id)).toEqual([percent.id]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "er_sc")).map((r) => r.id)).toEqual([underscore.id]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "k\\s")).map((r) => r.id)).toEqual([backslash.id]);
      expect((await repo.searchWorkersWithBan(BAN_AT, "ck\\")).map((r) => r.id)).toEqual([backslash.id]);
      // 没有名字同时含这三种字符
      expect(await repo.searchWorkersWithBan(BAN_AT, "%_\\")).toEqual([]);
      // 普通字符照旧是子串匹配
      expect((await repo.searchWorkersWithBan(BAN_AT, "roha")).map((r) => r.id)).toEqual([plain.id]);
    });

    it("searchWorkersWithBan 的 query 不合法（非字符串、空串、只有空白、超过 50 字符、含控制字符）：抛 RangeError", async () => {
      const bad: unknown[] = [
        "",
        "   ",
        "a".repeat(51),
        "\u0000",
        "a\tb",
        "/\n/evil.com",
        "A\u007F",
        42,
        null,
        undefined,
        {},
      ];
      for (const query of bad) {
        await expect(
          repo.searchWorkersWithBan(BAN_AT, query as string),
        ).rejects.toThrow(RangeError);
      }
      // 边界：正好 50 个字符合法（本用例没建 Worker，结果是空数组）
      await expect(
        repo.searchWorkersWithBan(BAN_AT, "a".repeat(50)),
      ).resolves.toEqual([]);
      await expect(
        repo.searchWorkersWithBan(BAN_AT, "%" + "a".repeat(48) + "_"),
      ).resolves.toEqual([]);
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
