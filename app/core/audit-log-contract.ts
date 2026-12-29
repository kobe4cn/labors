import { beforeEach, describe, expect, it } from "vitest";

import {
  AuditEntryInvalidError,
  type AuditAction,
  type AuditActor,
  type AuditEntry,
  type AuditLog,
  type AuditSubject,
} from "./audit-log";

/**
 * Audit Log 的合约用例（#3098）：同一套用例分别跑 InMemoryAuditLog
 * （app/core/audit-log.test.ts）和 PostgresAuditLog
 * （app/db/postgres-repository.test.ts，PG 用例只能放那个文件，见 #129），
 * 证明两个实现行为一致：字段读回、排序（occurred_at 倒序、同刻按 id）、
 * 筛选、分页与 total、越界空页、动作码清单外整批拒绝。本文件不是测试
 * 文件（名字不带 .test.），由各实现的测试文件调用（照 workerBanContract
 * 的先例）。
 *
 * 两个实现的时刻来源不同（PG now()、内存注入时钟），所以断言只依赖
 * 排序规则本身（同刻全等时由 id 定序），不依赖墙钟值；时刻的具体取值
 * 由各实现的测试自己锁。
 */
export interface AuditLogHandle {
  log: AuditLog;
  reset: () => Promise<void>;
  /**
   * 造一条发生在 msAgo 毫秒之前的历史记录（#3333 recordView 窗口去重
   * 用例）。InMemory 侧把注入时钟拨回去再 record；PG 侧原生 SQL 在插入
   * 时指定 occurred_at（audit_log 只追加，UPDATE / DELETE 被触发器拒绝，
   * 写完改不了时间）。
   */
  seedAt: (entry: AuditEntry, msAgo: number) => Promise<void>;
}

export function auditLogContract(
  name: string,
  make: () => Promise<AuditLogHandle>,
): void {
  describe(name, () => {
    let log: AuditLog;
    let seedAt: AuditLogHandle["seedAt"];

    beforeEach(async () => {
      const handle = await make();
      log = handle.log;
      seedAt = handle.seedAt;
      await handle.reset();
    });

    /** 操作人 id 由用例显式给：两边每次 beforeEach 都重置存储，可重复。 */
    const entry = (
      userId: string,
      overrides: Partial<AuditEntry> = {},
    ): AuditEntry => ({
      actor: { kind: "user", userId },
      action: "identity.approve",
      subject: null,
      object: null,
      scopeOrganizationId: null,
      reason: null,
      ...overrides,
    });

    const systemEntry = (overrides: Partial<AuditEntry> = {}): AuditEntry =>
      entry("system", { actor: { kind: "system" }, ...overrides });

    const listAll = () => log.list({}, { page: 1, pageSize: 100 });

    it("record 落一条带全字段的记录：list 原样读回，id 与 occurredAt 由存储分配", async () => {
      await log.record([
        entry("operator-1", {
          action: "worker.ban",
          subject: { type: "user", id: "worker-1" },
          object: { type: "assignment", id: "assignment-9" },
          scopeOrganizationId: "org-7",
          reason: "Repeated no-shows",
        }),
      ]);

      const { rows, total } = await listAll();
      expect(total).toBe(1);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.actor).toEqual({ kind: "user", userId: "operator-1" });
      expect(row.action).toBe("worker.ban");
      expect(row.subject).toEqual({ type: "user", id: "worker-1" });
      expect(row.object).toEqual({ type: "assignment", id: "assignment-9" });
      expect(row.scopeOrganizationId).toBe("org-7");
      expect(row.reason).toBe("Repeated no-shows");
      expect(typeof row.id).toBe("string");
      expect(row.occurredAt).toBeInstanceOf(Date);
    });

    it("可空字段读回是 null 不是 undefined；subject 为组织时 type 原样读回", async () => {
      await log.record([
        entry("operator-1", { subject: { type: "organization", id: "org-7" } }),
        entry("operator-2"),
      ]);
      const { rows } = await listAll();
      expect(rows).toHaveLength(2);
      // 两条一有 subject 一没有，按 subject 找，不依赖写入顺序
      const orgRow = rows.find((r) => r.subject !== null)!;
      expect(orgRow.subject).toEqual({ type: "organization", id: "org-7" });
      expect(orgRow.object).toBeNull();
      expect(orgRow.scopeOrganizationId).toBeNull();
      expect(orgRow.reason).toBeNull();
      const plainRow = rows.find((r) => r.subject === null)!;
      expect(plainRow.subject).toBeNull();
      expect(plainRow.object).toBeNull();
    });

    it("system 操作人不带 userId：照常写入，按操作人筛不到它、按动作筛得到", async () => {
      await log.record([
        systemEntry({ action: "payout.run" }),
        entry("worker-1", { action: "payout.run" }),
      ]);
      const { rows } = await listAll();
      const systemRow = rows.find((r) => r.actor.kind === "system");
      expect(systemRow).toEqual(
        expect.objectContaining({ action: "payout.run" }),
      );
      // system 行的 actor 全等 { kind: "system" }，不带 userId
      expect(systemRow!.actor).toEqual({ kind: "system" });

      // 按操作人筛：只有 user 行
      const byActor = await log.list(
        { actorUserId: "worker-1" },
        { page: 1, pageSize: 10 },
      );
      expect(byActor.total).toBe(1);
      expect(byActor.rows[0]!.actor).toEqual({
        kind: "user",
        userId: "worker-1",
      });
    });

    it("record 一次写多条：全部落库，列表按 occurred_at 倒序（同刻按 id 倒序）", async () => {
      await log.record([
        entry("worker-1", { action: "identity.approve" }),
        entry("worker-1", { action: "identity.reject" }),
        entry("worker-2", { action: "credential.approve" }),
      ]);
      await log.record([entry("worker-3", { action: "worker.ban" })]);

      const { rows, total } = await listAll();
      expect(total).toBe(4);
      expect(rows.map((r) => r.action).sort()).toEqual([
        "credential.approve",
        "identity.approve",
        "identity.reject",
        "worker.ban",
      ]);
      // 排序规则逐对核对：时刻在毫秒分辨率下不升。同刻由 id 定序，但
      // 两边时刻分辨率不同（PG 微秒、JS Date 毫秒）：跨 record 的两刻
      // 可能只差不到一毫秒，PG 按微秒排、JS 看是同刻，所以跨批的先后
      // 只核对时刻不升，不核对 id；真正的同刻（同批、同一时刻）才按
      // id 倒序——在下面同批三条上核对（InMemory 冻结时钟的全序同刻
      // 用例在 audit-log.test.ts）
      for (let i = 1; i < rows.length; i++) {
        expect(
          rows[i - 1]!.occurredAt.getTime() >= rows[i]!.occurredAt.getTime(),
          "应按 occurred_at 倒序（毫秒分辨率下不升）",
        ).toBe(true);
      }
      // 同批三条共享同一时刻（同一条 INSERT / 同一次 clock.now()），
      // 它们在列表里的相对顺序必须按 id 倒序（真同刻的 id 定序）；
      // 按动作找，不假设谁排在前（后写那条时刻更新，可能排最前）
      const batchRows = rows.filter((r) => r.action !== "worker.ban");
      const singleRow = rows.find((r) => r.action === "worker.ban")!;
      expect(batchRows).toHaveLength(3);
      expect(new Set(batchRows.map((r) => r.occurredAt.getTime())).size).toBe(1);
      const batchIds = batchRows.map((r) => r.id);
      for (let i = 1; i < batchIds.length; i++) {
        expect(
          batchIds[i - 1]! > batchIds[i]!,
          `同批同刻应按 id 倒序：${batchIds[i - 1]} > ${batchIds[i]}`,
        ).toBe(true);
      }
      // 后写那条的时刻不早于同批（PG 同批是 now()、后写在下一事务）
      expect(singleRow.occurredAt.getTime()).toBeGreaterThanOrEqual(
        batchRows[0]!.occurredAt.getTime(),
      );
    });

    it("筛选：按操作人、数据主体 id、动作各筛各的，多条件取交集", async () => {
      await log.record([
        entry("operator-1", {
          action: "identity.approve",
          subject: { type: "user", id: "subject-1" },
        }),
        entry("operator-1", {
          action: "identity.reject",
          subject: { type: "user", id: "subject-1" },
        }),
        entry("operator-2", {
          action: "worker.ban",
          subject: { type: "user", id: "subject-2" },
        }),
        systemEntry({
          action: "payout.run",
          subject: { type: "organization", id: "org-1" },
        }),
      ]);

      const byActor = await log.list(
        { actorUserId: "operator-1" },
        { page: 1, pageSize: 10 },
      );
      expect(byActor.total).toBe(2);
      expect(byActor.rows.map((r) => r.action).sort()).toEqual([
        "identity.approve",
        "identity.reject",
      ]);

      const bySubject = await log.list(
        { subjectId: "subject-1" },
        { page: 1, pageSize: 10 },
      );
      expect(bySubject.total).toBe(2);
      expect(bySubject.rows.map((r) => r.action).sort()).toEqual([
        "identity.approve",
        "identity.reject",
      ]);

      const byAction = await log.list(
        { action: "worker.ban" },
        { page: 1, pageSize: 10 },
      );
      expect(byAction.total).toBe(1);
      expect(byAction.rows[0]!.subject).toEqual({
        type: "user",
        id: "subject-2",
      });

      const intersection = await log.list(
        { actorUserId: "operator-1", action: "identity.approve" },
        { page: 1, pageSize: 10 },
      );
      expect(intersection.total).toBe(1);
      expect(intersection.rows[0]!.actor).toEqual({
        kind: "user",
        userId: "operator-1",
      });

      // 没有匹配：空页、total 0；数据主体为 null 的行不串进 subjectId 筛选
      const none = await log.list(
        { subjectId: "no-such-subject" },
        { page: 1, pageSize: 10 },
      );
      expect(none).toEqual({ rows: [], total: 0 });
    });

    it("excludeActions：存储层排除动作码、total 是排除后的总数；空数组不排除；与 action 交集为空时返回空页", async () => {
      await log.record([
        entry("operator-1", { action: "identity.approve" }),
        entry("operator-2", { action: "payout.run" }),
        systemEntry({ action: "recovery.collect" }),
        entry("operator-1", { action: "worker.ban" }),
      ]);

      // 排除生效：被排除的码不出现，total 是排除后的总数
      const excluding = await log.list(
        { excludeActions: ["payout.run", "recovery.collect"] },
        { page: 1, pageSize: 10 },
      );
      expect(excluding.total).toBe(2);
      expect(excluding.rows.map((r) => r.action).sort()).toEqual([
        "identity.approve",
        "worker.ban",
      ]);

      // total 按排除后计数：跨页的第二页仍有 total，不因本页为空变 0
      const secondPage = await log.list(
        { excludeActions: ["payout.run", "recovery.collect"] },
        { page: 2, pageSize: 1 },
      );
      expect(secondPage.total).toBe(2);
      expect(secondPage.rows).toHaveLength(1);

      // 空数组等于不排除
      const noExclusion = await log.list(
        { excludeActions: [] },
        { page: 1, pageSize: 10 },
      );
      expect(noExclusion.total).toBe(4);

      // 与 action 同给且 action 在排除集里：空页、total 0
      const excludedAction = await log.list(
        { action: "payout.run", excludeActions: ["payout.run", "recovery.collect"] },
        { page: 1, pageSize: 10 },
      );
      expect(excludedAction).toEqual({ rows: [], total: 0 });

      // 与 action 同给但 action 不在排除集里：照常返回
      const disjoint = await log.list(
        { action: "worker.ban", excludeActions: ["payout.run"] },
        { page: 1, pageSize: 10 },
      );
      expect(disjoint.total).toBe(1);
      expect(disjoint.rows[0]!.action).toBe("worker.ban");
    });

    it("时间区间 [from, to)：含下界、不含上界，方向反了测试会红", async () => {
      await log.record([entry("worker-1", { action: "identity.approve" })]);
      await log.record([entry("worker-2", { action: "identity.reject" })]);

      const all = await listAll();
      expect(all.total).toBe(2);
      const newest = all.rows[0]!;

      // from 含下界：发生时刻恰好等于 from 的那条也在结果里
      const fromInclusive = await log.list(
        { from: newest.occurredAt },
        { page: 1, pageSize: 10 },
      );
      expect(fromInclusive.rows.map((r) => r.id)).toContain(newest.id);

      // to 不含上界：恰好等于 to 的那条不在结果里（另一条时刻 ≤ to 仍在，
      // 同刻全等时两条都不在，两种实现都成立）
      const toExclusive = await log.list(
        { to: newest.occurredAt },
        { page: 1, pageSize: 10 },
      );
      expect(toExclusive.rows.map((r) => r.id)).not.toContain(newest.id);
      expect(toExclusive.total).toBeLessThan(2);

      // [x, x) 是空区间
      const emptyInterval = await log.list(
        { from: newest.occurredAt, to: newest.occurredAt },
        { page: 1, pageSize: 10 },
      );
      expect(emptyInterval).toEqual({ rows: [], total: 0 });

      // 方向核对：from 在未来筛空、to 在过去筛空（gte/lt 写反时这里变红）
      const day = 86_400_000;
      const futureFrom = await log.list(
        { from: new Date(newest.occurredAt.getTime() + day) },
        { page: 1, pageSize: 10 },
      );
      expect(futureFrom).toEqual({ rows: [], total: 0 });
      const pastTo = await log.list(
        { to: new Date(newest.occurredAt.getTime() - day) },
        { page: 1, pageSize: 10 },
      );
      expect(pastTo).toEqual({ rows: [], total: 0 });
    });

    it("分页与 total：5 条 pageSize 2 → 2/2/1，页码越界返回空页 total 不变，page<1 或 pageSize<1 同样空页", async () => {
      const actions = [
        "identity.approve",
        "identity.reject",
        "credential.approve",
        "worker.ban",
        "payout.run",
      ] as const;
      await log.record(
        actions.map((action, i) => entry(`worker-${i + 1}`, { action })),
      );

      const page1 = await log.list({}, { page: 1, pageSize: 2 });
      const page2 = await log.list({}, { page: 2, pageSize: 2 });
      const page3 = await log.list({}, { page: 3, pageSize: 2 });
      expect([page1, page2, page3].map((p) => p.rows.length)).toEqual([2, 2, 1]);
      expect([page1, page2, page3].map((p) => p.total)).toEqual([5, 5, 5]);

      // 三页拼起来恰好全部 5 条，不重不漏
      const ids = [page1, page2, page3].flatMap((p) => p.rows.map((r) => r.id));
      expect(new Set(ids).size).toBe(5);
      expect(ids).toHaveLength(5);

      // 越界空页：total 照常
      const beyond = await log.list({}, { page: 4, pageSize: 2 });
      expect(beyond).toEqual({ rows: [], total: 5 });
      // page / pageSize 不合法：同样空页，不抛错
      const zeroPage = await log.list({}, { page: 0, pageSize: 2 });
      expect(zeroPage).toEqual({ rows: [], total: 5 });
      const zeroSize = await log.list({}, { page: 1, pageSize: 0 });
      expect(zeroSize).toEqual({ rows: [], total: 5 });
    });

    it("动作码不在 AUDIT_ACTIONS：整批拒绝（含混在合法条目里的情况），一条不落", async () => {
      await log.record([entry("operator-1")]);

      const unknown = entry("operator-2", {
        action: "no.such.action" as unknown as AuditAction,
      });
      await expect(log.record([unknown])).rejects.toThrow(
        AuditEntryInvalidError,
      );
      // 混批：合法那条也不能落（先整批校验再写）；差一个尾随空格也不在清单
      await expect(
        log.record([
          entry("operator-2", { action: "worker.ban" }),
          entry("operator-3", {
            action: "identity.approve " as unknown as AuditAction,
          }),
        ]),
      ).rejects.toThrow(AuditEntryInvalidError);

      const { total } = await listAll();
      expect(total).toBe(1);
    });

    it("actor / subject 缺半边：整批拒绝，一条不落（与 PG 的 CHECK 同一面）", async () => {
      const badEntries: readonly AuditEntry[] = [
        // system 带 userId
        entry("unused", {
          actor: { kind: "system", userId: "u1" } as unknown as AuditActor,
        }),
        // user 缺 userId（空串）
        entry("", {}),
        // subject 只带 type 不带 id
        entry("operator-1", { subject: { type: "user", id: "" } }),
        // subject 类型不在清单
        entry("operator-1", {
          subject: { type: "job", id: "job-1" } as unknown as AuditSubject,
        }),
        // object 缺 type / 缺 id
        entry("operator-1", { object: { type: "", id: "x1" } }),
        entry("operator-1", { object: { type: "assignment", id: "" } }),
      ];
      for (const bad of badEntries) {
        await expect(log.record([bad])).rejects.toThrow(AuditEntryInvalidError);
        // 每次拒绝后存储都还是空的：拒绝的条目一条不落
        const { total } = await listAll();
        expect(total).toBe(0);
      }
      // 合法的 system 行在拒绝之后照常可写
      await log.record([systemEntry()]);
      expect((await listAll()).total).toBe(1);
    });

    it("record 空批：不写也不炸", async () => {
      await expect(log.record([])).resolves.toBeUndefined();
      expect((await listAll()).total).toBe(0);
    });

    // recordView（#3333）：查看类审计按 10 分钟窗口去重，两个实现同一
    // 口径。窗口边界断言同一个标准：距今严格小于 10 分钟算窗口内，恰好
    // 10 分钟不算。两边时刻来源不同（PG now() 微秒精度、读回毫秒；内存
    // 注入时钟毫秒），且 PG 的 seedAt 与查询之间隔着真实耗时，所以只数
    // 条数、不比对时刻：窗口内用 9 分钟留足余量，窗口边界用 10 分钟整。
    describe("recordView", () => {
      /** 查看类条目：identityPhoto.view，主体 worker、对象核验记录。 */
      const viewEntry = (
        userId: string,
        overrides: Partial<AuditEntry> = {},
      ): AuditEntry =>
        entry(userId, {
          action: "identityPhoto.view",
          subject: { type: "user", id: "worker-1" },
          object: { type: "identityVerification", id: "iv-1" },
          ...overrides,
        });

      it("首次写入照常落库：list 原样读回动作、主体、对象", async () => {
        await log.recordView([viewEntry("operator-1")]);
        const { rows, total } = await listAll();
        expect(total).toBe(1);
        expect(rows[0]).toMatchObject({
          actor: { kind: "user", userId: "operator-1" },
          action: "identityPhoto.view",
          subject: { type: "user", id: "worker-1" },
          object: { type: "identityVerification", id: "iv-1" },
        });
      });

      it("空批：不写也不炸", async () => {
        await expect(log.recordView([])).resolves.toBeUndefined();
        expect((await listAll()).total).toBe(0);
      });

      it("同一批内重复只写一条：同键条目跳过，其余照写", async () => {
        await log.recordView([
          viewEntry("operator-1"),
          viewEntry("operator-1"),
          viewEntry("operator-2"),
        ]);
        const { rows, total } = await listAll();
        expect(total).toBe(2);
        expect(
          rows.filter(
            (r) => r.actor.kind === "user" && r.actor.userId === "operator-1",
          ),
        ).toHaveLength(1);
        expect(
          rows.filter(
            (r) => r.actor.kind === "user" && r.actor.userId === "operator-2",
          ),
        ).toHaveLength(1);
      });

      it("窗口内（9 分钟前）已有同键记录：跳过不写", async () => {
        const seeded = viewEntry("operator-1");
        await seedAt(seeded, 9 * 60_000);
        await log.recordView([viewEntry("operator-1")]);
        expect((await listAll()).total).toBe(1);
      });

      it("恰好 10 分钟前的同键记录：已出窗，新记一条（距今严格小于 10 分钟才去重）", async () => {
        await seedAt(viewEntry("operator-1"), 10 * 60_000);
        await log.recordView([viewEntry("operator-1")]);
        expect((await listAll()).total).toBe(2);
      });

      it("11 分钟前的同键记录：新记一条", async () => {
        await seedAt(viewEntry("operator-1"), 11 * 60_000);
        await log.recordView([viewEntry("operator-1")]);
        expect((await listAll()).total).toBe(2);
      });

      it("不同操作人 / 不同主体 / 不同对象 / 不同动作互不去重", async () => {
        await seedAt(viewEntry("operator-1"), 60_000);
        await log.recordView([
          // 换操作人
          viewEntry("operator-2"),
          // 换主体
          viewEntry("operator-1", { subject: { type: "user", id: "worker-2" } }),
          // 换对象
          viewEntry("operator-1", {
            object: { type: "identityVerification", id: "iv-2" },
          }),
          // 换动作
          viewEntry("operator-1", {
            action: "credentialPhoto.view",
            object: { type: "credential", id: "wc-1" },
          }),
        ]);
        expect((await listAll()).total).toBe(5);
      });

      it("主体或对象为 null：null 与 null 同键去重，一边变有值就不同键", async () => {
        await seedAt(
          viewEntry("operator-1", { subject: null, object: null }),
          60_000,
        );
        // 同键（两边都是 null）：跳过
        await log.recordView([
          viewEntry("operator-1", { subject: null, object: null }),
        ]);
        expect((await listAll()).total).toBe(1);
        // 只主体变有值：不同键，照写
        await log.recordView([
          {
            ...viewEntry("operator-1", { subject: null, object: null }),
            subject: { type: "user", id: "worker-9" },
          },
        ]);
        expect((await listAll()).total).toBe(2);
        // 只对象变有值：不同键，照写
        await log.recordView([
          {
            ...viewEntry("operator-1", { subject: null, object: null }),
            object: { type: "identityVerification", id: "iv-9" },
          },
        ]);
        expect((await listAll()).total).toBe(3);
      });

      it("非查看类动作与 system 操作人：整批拒绝（含混在合法条目里的情况），一条不落", async () => {
        await log.recordView([viewEntry("operator-1")]);

        // payoutFile.export 不是查看类（下载付款文件每次都记，走 record）
        await expect(
          log.recordView([
            viewEntry("operator-2", {
              action: "payoutFile.export",
              object: { type: "payout", id: "p-1" },
            }),
          ]),
        ).rejects.toThrow(AuditEntryInvalidError);
        // 混批：合法那条也不能落（先整批校验再查再写）
        await expect(
          log.recordView([
            viewEntry("operator-2"),
            entry("operator-3", { action: "identity.approve" }),
          ]),
        ).rejects.toThrow(AuditEntryInvalidError);
        // system 操作人：没有 userId，进不了去重键（sandcastle:decided：
        // 整批拒绝，不是跳过或当 null 键）
        await expect(
          log.recordView([systemEntry({ action: "identityPhoto.view" })]),
        ).rejects.toThrow(AuditEntryInvalidError);

        expect((await listAll()).total).toBe(1);
        // 拒绝之后合法的查看类写入照常
        await log.recordView([viewEntry("operator-2")]);
        expect((await listAll()).total).toBe(2);
      });

      it("record 仍逐次记录：同键重复写两条；record 写下的窗口内记录同样让 recordView 去重", async () => {
        await log.record([viewEntry("operator-1")]);
        await log.record([viewEntry("operator-1")]);
        await log.recordView([viewEntry("operator-1")]);
        const { rows } = await listAll();
        expect(rows).toHaveLength(2);
      });
    });

    // runAudited（#3173）：业务回调先跑，成功后追加审计行；fn 抛错原样
    // 冒出且一条不落；回调返回 [] 时不写审计。同事务回滚与嵌套拒绝是
    // PG 实现特有的，由 postgres-repository.test.ts 锁。
    describe("runAudited", () => {
      it("成功：fn 先执行，回调算出的条目追加，结果原样返回", async () => {
        let fnRan = false;
        const result = await log.runAudited(
          [
            entry("operator-1", {
              action: "worker.ban",
              subject: { type: "user", id: "worker-9" },
            }),
          ],
          async () => {
            fnRan = true;
            return { workerId: "worker-9" };
          },
        );
        expect(fnRan).toBe(true);
        expect(result).toEqual({ workerId: "worker-9" });
        const { rows } = await listAll();
        expect(rows.map((r) => r.action)).toEqual(["worker.ban"]);
        expect(rows[0]!.subject).toEqual({ type: "user", id: "worker-9" });
      });

      it("fn 抛错：错误原样抛出、一条不落", async () => {
        const boom = new Error("audit fn boom");
        let fnRan = false;
        await expect(
          log.runAudited(
            (userId) => [entry(userId)],
            async () => {
              fnRan = true;
              throw boom;
            },
          ),
        ).rejects.toBe(boom);
        // 错误是 fn 自己的，不是校验错：证明 fn 先于条目求值执行
        expect(fnRan).toBe(true);
        expect((await listAll()).total).toBe(0);
      });

      it("回调返回 []：不写审计，结果照常返回", async () => {
        const result = await log.runAudited(() => [], async () => "saved");
        expect(result).toBe("saved");
        expect((await listAll()).total).toBe(0);
      });

      it("entries 校验发生在 fn 之后：fn 已执行才报校验错，一条不落", async () => {
        let fnRan = false;
        await expect(
          log.runAudited(
            [entry("operator-1", { action: "not.an.action" as AuditAction })],
            async () => {
              fnRan = true;
              return null;
            },
          ),
        ).rejects.toThrow(AuditEntryInvalidError);
        expect(fnRan).toBe(true);
        expect((await listAll()).total).toBe(0);
      });
    });
  });
}
