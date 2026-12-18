import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  WarrantyClaimStateError,
  WarrantyDisputeAlreadyExistsError,
  type GuaranteeCap,
  type NewWarrantyClaim,
  type NewWarrantyDispute,
  type NewWarrantyRepair,
  type WarrantyClaim,
} from "../core/warranty-claim";
import { runMigrations } from "./migrate";
import { PostgresRepository } from "./postgres-repository";
import { PostgresWarrantyClaimStore } from "./postgres-warranty-claim-store";
import { describePg, pgTestUrl, truncateAll } from "./test-db";

/**
 * PostgresWarrantyClaimStore 的 PG 专属用例（#1981）：契约用例（InMemory
 * 与 PG 共有）在 postgres-repository.test.ts，这里补只有真实库能锁住的
 * 部分——两个连接并发发起 Dispute / 发起 vs 另派返修的互斥靠行锁（Web
 * 进程不能用进程内锁，#1981 Watch out），以及 listDisputesByAssignment
 * 的查库次数（验收标准 2）。
 */

const NOW = new Date("2026-12-08T08:00:00.000Z");

function assert(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error("assertion failed");
  }
}

describePg("PostgresWarrantyClaimStore 并发加固（#1981）", () => {
  let pool: Pool;
  let store: PostgresWarrantyClaimStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
    store = new PostgresWarrantyClaimStore(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * Claim / Dispute 的外键只看 assignments 行（warranty_claims.job_id 与
   * warranty_disputes.job_id 都不设外键），直接插 Assignment 满足外键；
   * 真实流程里 Assignment 一定先于 Claim 存在（写法同契约的
   * seedContractAssignments）。
   */
  async function seedAssignment(id: string) {
    await pool.query(
      `INSERT INTO assignments (id, job_id, worker_id, requester_id, status, grabbed_at)
       VALUES ($1, $2, 'worker-1', 'requester-1', 'accepted', $3)`,
      [id, `job-${id}`, NOW],
    );
  }

  /** 字段同契约的 newClaim。 */
  function claimOf(assignmentId: string): NewWarrantyClaim {
    return {
      assignmentId,
      jobId: `job-${assignmentId}`,
      requesterId: "requester-1",
      workerId: "worker-1",
      description: { text: "Leaking again", lang: "en" },
      status: "open",
      raisedAt: NOW,
    };
  }

  /** 验收标准的起点：refused 的 Claim（Dispute 只能对它发起）。 */
  async function seedRefusedClaim(
    assignmentId: string,
  ): Promise<WarrantyClaim> {
    const claim = await store.insert(claimOf(assignmentId));
    const refused = await store.transition(claim.id, ["open"], {
      status: "refused",
      respondedAt: NOW,
    });
    assert(refused !== undefined);
    return refused;
  }

  function disputeOf(claim: WarrantyClaim): NewWarrantyDispute {
    return {
      claimId: claim.id,
      assignmentId: claim.assignmentId,
      jobId: claim.jobId,
      raisedBy: "requester-1",
      raisedAt: NOW,
      statement: { text: "Refused but the tap still leaks", lang: "en" },
      photoRefs: [],
    };
  }

  function repairOf(claim: WarrantyClaim): NewWarrantyRepair {
    return {
      claimId: claim.id,
      jobId: claim.jobId,
      workerId: "worker-repair",
      fee: 5_000,
      status: "assigned",
      assignedBy: "operator-1",
      assignedAt: NOW,
    };
  }

  function capOf(claim: WarrantyClaim): GuaranteeCap {
    return { jobId: claim.jobId, limit: 10_000 };
  }

  function ledger() {
    // transitionWithEntries（#331）写下的账：用共享同一 pool 的仓库读。
    return new PostgresRepository(pool).listLedgerEntries();
  }

  // ---- 验收标准 1：并发发起，claim_id 唯一约束兜底 ----

  it("并发两次 insertDispute（两个连接）：先锁 Assignment 行，claim_id 唯一约束只放一张过，另一张转成 WarrantyDisputeAlreadyExistsError", async () => {
    await seedAssignment("assignment-1");
    const claim = await seedRefusedClaim("assignment-1");

    const poolB = new Pool({ connectionString: pgTestUrl() });
    try {
      const storeB = new PostgresWarrantyClaimStore(poolB);
      const results = await Promise.allSettled([
        store.insertDispute(disputeOf(claim)),
        storeB.insertDispute(disputeOf(claim)),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const failure = rejected[0];
      assert(failure?.status === "rejected");
      expect(failure.reason).toBeInstanceOf(WarrantyDisputeAlreadyExistsError);
      // 只成的那条读得回，未结案的也只有一条
      const saved = fulfilled[0];
      assert(saved?.status === "fulfilled");
      expect((await store.getDisputeByClaim(claim.id))?.id).toBe(
        saved.value.id,
      );
      expect(await store.listOpenDisputes()).toHaveLength(1);
    } finally {
      await poolB.end();
    }
  });

  // ---- 验收标准 3：发起 vs 另派返修在同一把 Assignment 行锁上互斥 ----

  it("refused 的 Claim 上发起 Dispute 与另派返修并发（两个连接，多轮）：恰好一边成功，账本始终为空", async () => {
    for (let round = 0; round < 4; round++) {
      const assignmentId = `assignment-${round + 1}`;
      await seedAssignment(assignmentId);
      const claim = await seedRefusedClaim(assignmentId);

      const poolB = new Pool({ connectionString: pgTestUrl() });
      try {
        const storeB = new PostgresWarrantyClaimStore(poolB);
        // 前两轮两边同时起跑，谁先拿到行锁都算数；后两轮让另派先起跑、
        // 等它先占上 Assignment 行锁再发起——「另派赢了」的分支（发起在
        // 锁后复查看到 reassigned）只有这个顺序才走得到，缺了锁后复查
        // 时这几轮必然两边都成功、用例变红。
        const biasAssign = round >= 2;
        const assignPromise = storeB.assignRepair(
          claim.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          repairOf(claim),
          capOf(claim),
        );
        if (biasAssign) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const disputePromise = store.insertDispute(disputeOf(claim));
        const [disputeResult, assignResult] = await Promise.allSettled([
          disputePromise,
          assignPromise,
        ]);
        assert(disputeResult !== undefined && assignResult !== undefined);
        if (disputeResult.status === "fulfilled") {
          // 发起赢了：另派返回 undefined（PG 的拒绝路径是条件 UPDATE
          // 撞 NOT EXISTS 后 0 行返回 undefined，不抛错），Claim 保持
          // refused、没有返修单
          assert(assignResult.status === "fulfilled");
          expect(assignResult.value).toBeUndefined();
          expect((await store.get(claim.id))?.status).toBe("refused");
          expect(await store.getRepairByClaim(claim.id)).toBeUndefined();
        } else {
          // 另派赢了：发起被拒——锁后复查 Claim 已是 reassigned，
          // 抛 core 的状态错误
          assert(disputeResult.status === "rejected");
          expect(disputeResult.reason).toBeInstanceOf(WarrantyClaimStateError);
          assert(assignResult.status === "fulfilled");
          expect(assignResult.value?.status).toBe("reassigned");
          expect((await store.getRepairByClaim(claim.id))?.status).toBe(
            "assigned",
          );
        }
        // 两条路径都不记账，账本始终为空
        expect(await ledger()).toEqual([]);
      } finally {
        await poolB.end();
      }
    }
  });

  // ---- 验收标准 2：listDisputesByAssignment 的查库次数 ----

  it("listDisputesByAssignment：1 条、3 条、空 Assignment 一次调用都只发一条 SQL（验收标准 2）", async () => {
    for (const id of ["assignment-1", "assignment-2", "assignment-3"]) {
      await seedAssignment(id);
    }
    // assignment-1 三条（同一 Assignment 的多张 Claim 各带一条，前面的
    // 先结案腾位），assignment-2 一条，assignment-3 空
    const claimIds: string[] = [];
    for (const round of [0, 1, 2]) {
      const claim = await seedRefusedClaim("assignment-1");
      await store.insertDispute(disputeOf(claim));
      claimIds.push(claim.id);
      if (round < 2) {
        await store.transition(claim.id, ["refused"], { status: "closed" });
      }
    }
    const one = await seedRefusedClaim("assignment-2");
    await store.insertDispute(disputeOf(one));

    // 造数据完再装 spy：计数的只有被测调用
    const query = vi.spyOn(pool, "query");
    try {
      const rows3 = await store.listDisputesByAssignment("assignment-1");
      expect(query).toHaveBeenCalledTimes(1);
      expect(rows3.map((row) => row.dispute.claimId)).toEqual(claimIds);
      query.mockClear();

      const rows1 = await store.listDisputesByAssignment("assignment-2");
      expect(query).toHaveBeenCalledTimes(1);
      expect(rows1.map((row) => row.dispute.claimId)).toEqual([one.id]);
      query.mockClear();

      // 空的：一条 SQL，返回 []
      expect(await store.listDisputesByAssignment("assignment-3")).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
    }
  });

  // ---- 验收标准 3：顺序路径（未结案拦下 / resolved_at 写上后放行）----

  it("assignRepair：Claim 有未结案的 Dispute 返回 undefined，状态、返修单、账本都不动；resolved_at 写上后不拦（验收标准 3）", async () => {
    await seedAssignment("assignment-1");
    const claim = await seedRefusedClaim("assignment-1");
    await store.insertDispute(disputeOf(claim));
    const ledgerBefore = await ledger();

    const blocked = await store.assignRepair(
      claim.id,
      ["refused", "timedOut"],
      { status: "reassigned" },
      repairOf(claim),
      capOf(claim),
    );
    expect(blocked).toBeUndefined();
    expect((await store.get(claim.id))?.status).toBe("refused");
    expect(await store.getRepairByClaim(claim.id)).toBeUndefined();
    expect(await ledger()).toEqual(ledgerBefore);

    // 结案的 Dispute 不拦（验收标准 3）：直接把 resolved_at 写上造数据
    //（裁决与确认流程是 #1337 拆 2-4，还没有走存储的路径）
    await pool.query(
      "UPDATE warranty_disputes SET resolved_at = $1 WHERE claim_id = $2",
      [NOW, claim.id],
    );
    const reassigned = await store.assignRepair(
      claim.id,
      ["refused", "timedOut"],
      { status: "reassigned" },
      repairOf(claim),
      capOf(claim),
    );
    expect(reassigned?.status).toBe("reassigned");
    expect((await store.getRepairByClaim(claim.id))?.status).toBe("assigned");
  });
});
