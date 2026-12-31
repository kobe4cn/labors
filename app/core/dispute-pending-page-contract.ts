import { beforeEach, describe, expect, it } from "vitest";

import {
  MAX_PENDING_DISPUTES_PAGE_LIMIT,
  type DisputeRecord,
  type DisputeStore,
} from "./dispute";
import type { Assignment, Repository } from "./ports";

/**
 * listPendingAcceptancePage 的契约用例（#3626）：同一套用例分别跑
 * InMemoryDisputeStore（app/core/dispute.test.ts）和 PostgresDisputeStore
 * （app/db/postgres-repository.test.ts，PG 用例只能放这个文件，见 #129），
 * 证明两个实现的待处理口径、seq 排序与分页行为一致。与
 * dispute-contract.ts 分开：那个文件不建 Assignment 行，本端口要按
 * Assignment 过滤与排序，需要能建 Job / Assignment 的仓库。
 * 本文件不是测试文件（名字不带 .test.），由各实现的测试文件调用。
 */

/** 契约要用的仓库面：建 Job、Grab 成 Assignment、整体推进状态。 */
export type PendingPageRepository = Pick<
  Repository,
  "saveJob" | "claimJob" | "transitionAssignment"
>;

export interface DisputePendingPageHandle {
  store: DisputeStore;
  repo: PendingPageRepository;
  /** 清掉上一条用例留下的数据（PG truncate，内存实现新建后是空）。 */
  reset: () => Promise<void>;
}

export function disputePendingPageContract(
  name: string,
  make: () => Promise<DisputePendingPageHandle>,
): void {
  describe(name, () => {
    let handle: DisputePendingPageHandle;

    beforeEach(async () => {
      handle = await make();
      await handle.reset();
    });

    /**
     * 建一条 Job 并 Grab 成 Assignment，再按 overrides 整体推进状态
     * （grabbed → 任意状态只过前置条件，不经过 marketplace 的命令）。
     * 时间窗按序号错开，避开同 Worker 重叠拦截（#479）；每个样本一张
     * 自己的 Job，避开「一张 Job 一条在岗 Assignment」的唯一索引。
     */
    async function seedAssignment(
      n: number,
      overrides: Partial<Assignment> = {},
    ): Promise<Assignment> {
      const at = (hour: number) =>
        new Date(
          new Date("2026-12-11T09:00:00.000Z").getTime() +
            (hour - 9) * 3_600_000,
        );
      const job = await handle.repo.saveJob({
        requesterId: `requester-${n}`,
        title: `Job ${n}`,
        description: { text: `description ${n}`, lang: "en" },
        price: 10_000 + n,
        timeWindow: { start: at(9 + n), end: at(11 + n) },
        status: "open",
        publishedAt: new Date("2026-12-11T08:00:00.000Z"),
      });
      const grabbed = await handle.repo.claimJob(
        job.id,
        `worker-${n}`,
        new Date("2026-12-11T08:10:00.000Z"),
      );
      if (grabbed === undefined) {
        throw new Error(`claimJob(job ${n}) 意外返回 undefined`);
      }
      const moved = await handle.repo.transitionAssignment(
        { ...grabbed, ...overrides },
        {
          status: "grabbed",
          rejections: 0,
          variations: 0,
          variationPending: false,
          disputed: false,
        },
      );
      if (moved === undefined) {
        throw new Error(`transitionAssignment(assignment ${n}) 意外返回 undefined`);
      }
      return moved;
    }

    /** 验收打回类记录：store.create（PG 把 kind 固定写 rejection）。 */
    function createRejectionRecord(
      assignment: Assignment,
      extra: Partial<DisputeRecord> = {},
    ): Promise<DisputeRecord> {
      return handle.store.create({
        assignmentId: assignment.id,
        jobId: assignment.jobId,
        photoRefs: [],
        ...extra,
      });
    }

    // 十条样本按创建顺序（即 seq 升序）交错排布，待处理的与已结案的
    // 混在一起：排出来的顺序只能来自 seq，不能来自状态分组。
    // #1 未裁定 No-show 申诉（正样本，第三类）
    // #2 disputed 无记录（正样本，第一类）
    // #3 Rework 后已验收（反样本：acceptedAt 有值）
    // #4 disputed 记录未结案（正样本，第一类）
    // #5 No-show 申诉已裁定（反样本：noShowVerdict 有值）
    // #6 Rework 未结案（正样本，第二类）
    // #7 disputed 记录已结案（反样本：resolvedAt 有值）
    // #8 Rework 记录已结案（反样本：resolvedAt 有值）
    // #9 普通在岗单（反样本：不是 disputed、无记录）
    // #10 Rework 后被放弃（反样本：withdrawn）
    // #11 第二次打回（正样本，第一类）：disputed 且记录还留着未结案的
    //     Rework——候选在 status 侧和记录侧都命中，锁「同中不重复行」
    //     （内存实现靠候选去重、PG 靠 UNION 去重）。
    const NO_SHOW_VERDICT_AT = new Date("2026-12-11T12:00:00.000Z");

    /** 建齐十条样本，返回按 seq 升序的 id 与各 Assignment。 */
    async function seedSamples(): Promise<Record<string, Assignment>> {
      const samples: Record<string, Assignment> = {};
      const reworkRecord = (
        assignment: Assignment,
        extra: Partial<DisputeRecord> = {},
      ): Promise<DisputeRecord> =>
        createRejectionRecord(assignment, {
          reworkOrderedBy: "operator-1",
          reworkOrderedAt: new Date("2026-12-11T09:30:00.000Z"),
          ...extra,
        });
      samples.noShowOpen = await seedAssignment(1, {
        status: "withdrawn",
        noShowAt: new Date("2026-12-11T08:20:00.000Z"),
      });
      const opened = await handle.store.openNoShowAppeal({
        assignmentId: samples.noShowOpen.id,
        jobId: samples.noShowOpen.jobId,
        photoRefs: [],
        raisedBy: "worker-1",
        statement: { text: "I was on site.", lang: "en" },
      });
      if (opened === undefined) {
        throw new Error("openNoShowAppeal 意外返回 undefined");
      }
      samples.disputedNoRecord = await seedAssignment(2, {
        status: "disputed",
        disputedAt: new Date("2026-12-11T08:30:00.000Z"),
      });
      samples.reworkAccepted = await seedAssignment(3, {
        status: "accepted",
        acceptedAt: new Date("2026-12-11T10:00:00.000Z"),
      });
      await reworkRecord(samples.reworkAccepted);
      samples.disputedUnresolved = await seedAssignment(4, {
        status: "disputed",
        disputedAt: new Date("2026-12-11T08:40:00.000Z"),
      });
      await createRejectionRecord(samples.disputedUnresolved);
      samples.noShowResolved = await seedAssignment(5, {
        status: "withdrawn",
        noShowAt: new Date("2026-12-11T08:50:00.000Z"),
      });
      const resolvedAppeal = await handle.store.openNoShowAppeal({
        assignmentId: samples.noShowResolved.id,
        jobId: samples.noShowResolved.jobId,
        photoRefs: [],
        raisedBy: "worker-5",
        statement: { text: "I was on site.", lang: "en" },
      });
      if (resolvedAppeal === undefined) {
        throw new Error("openNoShowAppeal 意外返回 undefined");
      }
      const ruled = await handle.store.resolveNoShowAppeal(
        samples.noShowResolved.id,
        { verdict: "noShowOverturned", operatorId: "operator-1", at: NO_SHOW_VERDICT_AT },
      );
      if (ruled === undefined) {
        throw new Error("resolveNoShowAppeal 意外返回 undefined");
      }
      samples.reworkOpen = await seedAssignment(6, {
        status: "rejected",
      });
      await reworkRecord(samples.reworkOpen);
      samples.disputedResolved = await seedAssignment(7, {
        status: "disputed",
        disputedAt: new Date("2026-12-11T08:45:00.000Z"),
      });
      await createRejectionRecord(samples.disputedResolved, {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: new Date("2026-12-11T10:30:00.000Z"),
        resolvedAt: new Date("2026-12-11T11:00:00.000Z"),
      });
      samples.reworkResolved = await seedAssignment(8, {
        status: "rejected",
      });
      await reworkRecord(samples.reworkResolved, {
        resolvedAt: new Date("2026-12-11T11:30:00.000Z"),
      });
      samples.grabbedPlain = await seedAssignment(9);
      samples.reworkWithdrawn = await seedAssignment(10, {
        status: "withdrawn",
        abandonedAt: new Date("2026-12-11T09:40:00.000Z"),
      });
      await reworkRecord(samples.reworkWithdrawn);
      samples.escalateBack = await seedAssignment(11, {
        status: "disputed",
        disputedAt: new Date("2026-12-11T08:55:00.000Z"),
      });
      await reworkRecord(samples.escalateBack);
      return samples;
    }

    /** 待处理五条按 seq 升序的期望顺序（见 seedSamples 的编号）。 */
    const PENDING_IN_SEQ_ORDER = [
      "noShowOpen",
      "disputedNoRecord",
      "disputedUnresolved",
      "reworkOpen",
      "escalateBack",
    ] as const;

    it("三类待处理各进本页、已结案的不进，按 Assignment 的 seq 升序，total 只计待处理", async () => {
      const samples = await seedSamples();
      const page = await handle.store.listPendingAcceptancePage({
        limit: MAX_PENDING_DISPUTES_PAGE_LIMIT,
        offset: 0,
      });
      expect(page.total).toBe(5);
      expect(page.entries.map((entry) => entry.assignment.id)).toEqual(
        PENDING_IN_SEQ_ORDER.map((key) => samples[key].id),
      );
      // No-show 正样本带 kind = noShow 的记录；disputed 无记录的正样本
      // 不带 record 键；另两个正样本带未结案的记录
      const byAssignment = new Map(
        page.entries.map((entry) => [entry.assignment.id, entry]),
      );
      const noShowEntry = byAssignment.get(samples.noShowOpen.id)!;
      expect(noShowEntry.record?.kind).toBe("noShow");
      expect(noShowEntry.record?.noShowVerdict).toBeUndefined();
      expect(byAssignment.get(samples.disputedNoRecord.id)!.record).toBeUndefined();
      expect(byAssignment.get(samples.disputedUnresolved.id)!.record?.resolvedAt).toBeUndefined();
      const reworkEntry = byAssignment.get(samples.reworkOpen.id)!;
      expect(reworkEntry.record?.reworkOrderedAt).toBeDefined();
      expect(reworkEntry.record?.resolvedAt).toBeUndefined();
      // 第二次打回的行只出现一次（status 侧与记录侧同中不重复），按
      // 第一类（disputed）判待处理，记录整条带回
      const escalateBackIds = page.entries.filter(
        (entry) => entry.assignment.id === samples.escalateBack.id,
      );
      expect(escalateBackIds).toHaveLength(1);
      expect(escalateBackIds[0]!.record?.reworkOrderedAt).toBeDefined();
      expect(escalateBackIds[0]!.record?.resolvedAt).toBeUndefined();
      // 行上的 Assignment 是整条读回（状态能驱动列表的来源/状态列）
      expect(reworkEntry.assignment.status).toBe("rejected");
    });

    it("limit/offset 切页按 seq 顺序连续，offset 越界返回空但 total 不变", async () => {
      const samples = await seedSamples();
      const firstPage = await handle.store.listPendingAcceptancePage({
        limit: 2,
        offset: 0,
      });
      expect(firstPage.total).toBe(5);
      expect(firstPage.entries.map((entry) => entry.assignment.id)).toEqual([
        samples.noShowOpen.id,
        samples.disputedNoRecord.id,
      ]);
      const secondPage = await handle.store.listPendingAcceptancePage({
        limit: 2,
        offset: 2,
      });
      expect(secondPage.total).toBe(5);
      expect(secondPage.entries.map((entry) => entry.assignment.id)).toEqual([
        samples.disputedUnresolved.id,
        samples.reworkOpen.id,
      ]);
      const tailPage = await handle.store.listPendingAcceptancePage({
        limit: 2,
        offset: 4,
      });
      expect(tailPage.total).toBe(5);
      expect(tailPage.entries.map((entry) => entry.assignment.id)).toEqual([
        samples.escalateBack.id,
      ]);
      const beyond = await handle.store.listPendingAcceptancePage({
        limit: MAX_PENDING_DISPUTES_PAGE_LIMIT,
        offset: 5,
      });
      expect(beyond.entries).toEqual([]);
      expect(beyond.total).toBe(5);
    });

    it("limit = 0 只返回 total，entries 为空", async () => {
      await seedSamples();
      const page = await handle.store.listPendingAcceptancePage({
        limit: 0,
        offset: 0,
      });
      expect(page.entries).toEqual([]);
      expect(page.total).toBe(5);
    });

    it("limit 或 offset 非法（负数、超上限、非整数）抛 RangeError，不返回任何行", async () => {
      await seedSamples();
      for (const params of [
        { limit: -1, offset: 0 },
        { limit: MAX_PENDING_DISPUTES_PAGE_LIMIT + 1, offset: 0 },
        { limit: 1.5, offset: 0 },
        { limit: Number.NaN, offset: 0 },
        { limit: 2, offset: -1 },
        { limit: 2, offset: 1.5 },
        { limit: 2, offset: Number.NaN },
      ]) {
        await expect(handle.store.listPendingAcceptancePage(params)).rejects.toThrow(
          RangeError,
        );
      }
      // 校验失败不产生半个结果：合法查询看到的待处理集不变
      const page = await handle.store.listPendingAcceptancePage({
        limit: MAX_PENDING_DISPUTES_PAGE_LIMIT,
        offset: 0,
      });
      expect(page.total).toBe(5);
    });
  });
}
