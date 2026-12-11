import { beforeEach, describe, expect, it } from "vitest";

import type { DisputeRecord, DisputeStore } from "./dispute";
import { DisputeAlreadyExistsError } from "./dispute";
import type { LedgerEntry, NewLedgerEntry } from "./ledger";

/**
 * DisputeStore 契约用例：同一套用例分别跑 InMemoryDisputeStore
 * （app/core/dispute.test.ts）和 PostgresDisputeStore
 * （app/db/postgres-repository.test.ts，PG 用例只能放这个文件，见 #129），
 * 证明两个实现行为一致（#423，照 warrantyClaimStoreContract 的先例）。
 * 本文件不是测试文件（名字不带 .test.），由各实现的测试文件调用。
 */

/**
 * 每个用例拿一个干净的存储：make 建实例，reset 清掉上一条用例留下的
 * 数据。ledger 读同一份账本（confirmWithEntries 要原子记账）：内存实现传
 * InMemoryRepository，PG 适配器传共享同一 pool 的 PostgresRepository。
 */
export interface DisputeStoreHandle {
  store: DisputeStore;
  ledger: () => Promise<LedgerEntry[]>;
  reset: () => Promise<void>;
}

const SUBMITTED_AT = new Date("2026-12-11T08:00:00.000Z");
const CONFIRMED_AT = new Date("2026-12-11T09:00:00.000Z");

function newRecord(assignmentId: string): DisputeRecord {
  return {
    assignmentId,
    jobId: `job-${assignmentId}`,
    photoRefs: [],
  };
}

/** 确认时写的示例分录（金额任意，契约只关心原子性与条数）。 */
function settlementEntries(record: DisputeRecord): NewLedgerEntry[] {
  return [
    {
      at: CONFIRMED_AT,
      from: `SECURED:${record.jobId}`,
      to: "PAYABLE:worker-1",
      amount: 7_000,
      jobId: record.jobId,
      memo: "Dispute: Split Worker Share",
    },
    {
      at: CONFIRMED_AT,
      from: `SECURED:${record.jobId}`,
      to: "REQUESTER:requester-1",
      amount: 3_000,
      jobId: record.jobId,
      memo: "Dispute: Split Requester Share",
    },
  ];
}

export function disputeStoreContract(
  name: string,
  make: () => Promise<DisputeStoreHandle>,
): void {
  describe(name, () => {
    let store: DisputeStore;
    let handle: DisputeStoreHandle;

    beforeEach(async () => {
      handle = await make();
      store = handle.store;
      await handle.reset();
    });

    it("create 落库后 get 把整条记录（含 statement、photoRefs 与各时间）原样读回", async () => {
      const bare = await store.create(newRecord("assignment-1"));
      expect(bare).toEqual(newRecord("assignment-1"));

      const rich: DisputeRecord = {
        assignmentId: "assignment-2",
        jobId: "job-assignment-2",
        raisedBy: "requester-1",
        statement: { text: "Carpet not cleaned.", lang: "en" },
        photoRefs: ["photo-1", "photo-2"],
        reworkOrderedBy: "operator-1",
        reworkOrderedAt: SUBMITTED_AT,
      };
      expect(await store.create(rich)).toEqual(rich);
      expect(await store.get("assignment-2")).toEqual(rich);
    });

    it("未知或非法形状的 id（含 NUL、斜杠、超长串）返回 undefined，不抛错", async () => {
      expect(await store.get("assignment-missing")).toBeUndefined();
      expect(await store.get("a\0b")).toBeUndefined();
      expect(await store.get("../x")).toBeUndefined();
      expect(await store.get("x".repeat(500))).toBeUndefined();
    });

    it("create 同一 Assignment 重复创建抛 DisputeAlreadyExistsError", async () => {
      await store.create(newRecord("assignment-1"));
      await expect(store.create(newRecord("assignment-1"))).rejects.toThrow(
        DisputeAlreadyExistsError,
      );
      // 其他 Assignment 不受影响（每个 Assignment 至多一条）
      await expect(store.create(newRecord("assignment-2"))).resolves.toBeDefined();
    });

    it("listAll 按插入顺序返回全部记录", async () => {
      await store.create(newRecord("assignment-2"));
      await store.create(newRecord("assignment-1"));
      expect((await store.listAll()).map((r) => r.assignmentId)).toEqual([
        "assignment-2",
        "assignment-1",
      ]);
    });

    it("submitVerdict：未提交过时写入裁决与提交留痕，其余字段不变", async () => {
      const created = await store.create(newRecord("assignment-1"));
      const next = await store.submitVerdict("assignment-1", {
        verdictKind: "split",
        workerBps: 7_000,
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(next).toEqual({
        ...created,
        verdictKind: "split",
        workerBps: 7_000,
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(await store.get("assignment-1")).toEqual(next);
    });

    it("submitVerdict：已提交过（终局）或记录不存在时返回 undefined，不改动", async () => {
      const created = await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      // 裁决为终局：不能再次提交（换一种裁决也不行）
      expect(
        await store.submitVerdict("assignment-1", {
          verdictKind: "refundRequester",
          submittedBy: "operator-2",
          submittedAt: SUBMITTED_AT,
        }),
      ).toBeUndefined();
      expect((await store.get("assignment-1"))?.verdictKind).toBe("payWorker");
      // 记录不存在
      expect(
        await store.submitVerdict("assignment-2", {
          verdictKind: "payWorker",
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
        }),
      ).toBeUndefined();
      expect(created.verdictKind).toBeUndefined();
    });

    it("confirmWithEntries：已提交且未确认时写确认留痕并原子追加账本分录", async () => {
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "split",
        workerBps: 7_000,
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      const before = await handle.ledger();
      const entries = settlementEntries(newRecord("assignment-1"));

      const next = await store.confirmWithEntries(
        "assignment-1",
        {
          confirmedBy: "operator-finance",
          confirmedAt: CONFIRMED_AT,
          resolvedAt: CONFIRMED_AT,
        },
        entries,
      );

      expect(next?.confirmedBy).toBe("operator-finance");
      expect(next?.confirmedAt).toEqual(CONFIRMED_AT);
      expect(next?.resolvedAt).toEqual(CONFIRMED_AT);
      expect(await store.get("assignment-1")).toEqual(next);
      const after = await handle.ledger();
      expect(after.slice(before.length)).toEqual([
        expect.objectContaining(entries[0]!),
        expect.objectContaining(entries[1]!),
      ]);
    });

    it("confirmWithEntries：未提交、已确认或记录不存在时返回 undefined，状态与账本都不动", async () => {
      await store.create(newRecord("assignment-1"));
      const before = await handle.ledger();
      const entries = settlementEntries(newRecord("assignment-1"));
      const confirm = {
        confirmedBy: "operator-finance",
        confirmedAt: CONFIRMED_AT,
        resolvedAt: CONFIRMED_AT,
      };

      // 未提交
      expect(await store.confirmWithEntries("assignment-1", confirm, entries)).toBeUndefined();
      // 记录不存在
      expect(await store.confirmWithEntries("assignment-2", confirm, entries)).toBeUndefined();
      expect((await store.get("assignment-1"))?.confirmedAt).toBeUndefined();
      expect(await handle.ledger()).toEqual(before);

      // 已确认后再次确认（终局）
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      await store.confirmWithEntries("assignment-1", confirm, entries);
      expect(await store.confirmWithEntries("assignment-1", confirm, entries)).toBeUndefined();
      expect(await handle.ledger()).toHaveLength(before.length + entries.length);
    });

    it("并发两次 confirmWithEntries：恰好一次成功，账本只多一组分录", async () => {
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "split",
        workerBps: 7_000,
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      const before = await handle.ledger();
      const entries = settlementEntries(newRecord("assignment-1"));
      const confirm = {
        confirmedBy: "operator-finance",
        confirmedAt: CONFIRMED_AT,
        resolvedAt: CONFIRMED_AT,
      };

      const results = await Promise.allSettled([
        store.confirmWithEntries("assignment-1", confirm, entries),
        store.confirmWithEntries("assignment-1", confirm, entries),
      ]);
      expect(results.filter((r) => r.status === "fulfilled" && r.value !== undefined)).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
      expect(await handle.ledger()).toHaveLength(before.length + entries.length);
    });
  });
}
