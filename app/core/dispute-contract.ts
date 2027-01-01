import { beforeEach, describe, expect, it } from "vitest";

import type {
  DisputeRecord,
  DisputeStore,
  DisputeVerdictConfirmation,
  DisputeVerdictRejection,
  NoShowVerdictEvent,
  NoShowVerdictKind,
} from "./dispute";
import { DisputeAlreadyExistsError, DisputeStateError } from "./dispute";
import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import type { AssignmentPrecondition } from "./ports";
import { allMaliciousStrings } from "../test/malicious-inputs";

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
 * Assignment 读写走各自实现的真实途径：内存 harness 用按 id 存的桩，
 * PG harness 直接 SQL。setAssignmentStatus 模拟并发推进 / escalate 的
 * 状态变化，不经过 store。
 */
export interface DisputeStoreHandle {
  store: DisputeStore;
  ledger: () => Promise<LedgerEntry[]>;
  reset: () => Promise<void>;
  /** 直接改 Assignment 的状态（模拟 Rework 之外的推进，如 escalate）。 */
  setAssignmentStatus(id: string, status: string): Promise<void>;
  /** 读 Assignment 的当前状态；没有该行返回 undefined。 */
  assignmentStatus(id: string): Promise<string | undefined>;
  /**
   * 读全部驳回留痕（#2395：只插入表；#433 决定过「只存不显示」，#3645
   * 起 port 上有 verdictRejectionsFor 按单读、业务代码读得到，这个全量
   * 读法只给契约用例核对写入内容，按写入顺序）。
   */
  verdictRejections: () => Promise<DisputeVerdictRejection[]>;
  /**
   * 读全部 No-show 裁定审计事件（#2559：只插入表，port 上没有读，业务
   * 代码读不到；走各实现自己的测试读法，按写入顺序）。
   */
  noShowVerdictEvents: () => Promise<NoShowVerdictEvent[]>;
}

const SUBMITTED_AT = new Date("2026-12-11T08:00:00.000Z");
const CONFIRMED_AT = new Date("2026-12-11T09:00:00.000Z");
/** Operator 打 Bad-faith 标记时写明的理由（#1322）。 */
const FLAG_REASON = "Repeatedly raises disputes to dodge payment";
/** Operator 撤销 Bad-faith 标记时写明的理由（#1322）。 */
const REVOKE_REASON = "Evidence shows the dispute was legitimate";
const REVOKED_AT = new Date("2026-12-11T10:00:00.000Z");
const RESUBMITTED_AT = new Date("2026-12-11T11:00:00.000Z");

function newRecord(assignmentId: string): DisputeRecord {
  return {
    assignmentId,
    jobId: `job-${assignmentId}`,
    photoRefs: [],
  };
}

/**
 * 原子 Rework（#785）的 expected：reset 种下的 Assignment（disputed、
 * disputedAt 已设、rejections / variations 都空）对应的快照条件。语义同
 * preconditionOf("disputed", 快照)。
 */
function disputedPrecondition(): AssignmentPrecondition {
  return {
    status: "disputed",
    rejections: 0,
    variations: 0,
    variationPending: false,
    disputed: true,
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

/**
 * 确认留痕（#2395 起确认按读到的那次提交记账：expectedSubmittedAt 带
 * 提交时刻）。默认确认人是另一位财务 operator-finance；四眼用例传提交
 * 人本人。
 */
function confirmFor(
  submittedAt: Date,
  confirmedBy = "operator-finance",
): DisputeVerdictConfirmation {
  return {
    confirmedBy,
    confirmedAt: CONFIRMED_AT,
    resolvedAt: CONFIRMED_AT,
    expectedSubmittedAt: submittedAt,
  };
}

/** 驳回动作的留痕输入：驳回人是另一位财务 operator-finance；reason 可选（#3813）。 */
function rejectionFor(
  expectedSubmittedAt: Date,
  reason?: string,
): {
  expectedSubmittedAt: Date;
  rejectedBy: string;
  rejectedAt: Date;
  reason?: string;
} {
  return {
    expectedSubmittedAt,
    rejectedBy: "operator-finance",
    rejectedAt: REVOKED_AT,
    ...(reason === undefined ? {} : { reason }),
  };
}

/** 驳回原因（#3813）：存储层原样存取，trim 由门面在进存储之前做完。 */
const REJECTION_REASON = "Split ratio does not match the photo evidence";

/** No-show 判定时刻（reset 种下的 withdrawn 单带这个值，#2533 decided D1）。 */
const NO_SHOW_AT = new Date("2026-12-11T07:30:00.000Z");
/** 裁定 No-show 申诉的时刻（不与提交资金裁决的时刻复用，便于逐字段断言）。 */
const NO_SHOW_RESOLVED_AT = new Date("2026-12-11T12:00:00.000Z");

/** No-show 申诉的示例记录：开在 reset 种下的 withdrawn + noShowAt 单上。 */
function noShowAppealRecord(assignmentId: string): DisputeRecord {
  return {
    assignmentId,
    jobId: `job-${assignmentId}`,
    raisedBy: "worker-1",
    statement: { text: "I arrived but check-in failed.", lang: "en" },
    photoRefs: [],
  };
}

/** No-show 裁定输入：operatorId 与时刻由用例给（逐字段断言用）。 */
function noShowResolution(
  verdict: NoShowVerdictKind,
  operatorId: string,
  at: Date,
): { verdict: NoShowVerdictKind; operatorId: string; at: Date } {
  return { verdict, operatorId, at };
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

    it("recordRaise：没有记录时新建，写入 raisedBy、statement、photoRefs（#657 验收标准 1）", async () => {
      const next = await store.recordRaise("assignment-2", {
        jobId: "job-assignment-2",
        raisedBy: "worker-1",
        statement: { text: "Carpet was not cleaned.", lang: "en" },
        photoRefs: ["photo-1", "photo-2"],
      });
      expect(next).toEqual({
        assignmentId: "assignment-2",
        jobId: "job-assignment-2",
        raisedBy: "worker-1",
        statement: { text: "Carpet was not cleaned.", lang: "en" },
        photoRefs: ["photo-1", "photo-2"],
      });
      expect(await store.get("assignment-2")).toEqual(next);
    });

    it("recordRaise：已有空记录时补写三个字段，其余字段不动（#657 验收标准 1）", async () => {
      const created = await store.create(newRecord("assignment-1"));
      const next = await store.recordRaise("assignment-1", {
        // 故意传一个和已有记录不同的 jobId：已有记录时不能被覆盖（#787 审查）
        jobId: "job-other",
        raisedBy: "worker-1",
        statement: { text: "Stain is still there.", lang: "en" },
        photoRefs: ["photo-1"],
      });
      expect(next).toEqual({
        ...created,
        raisedBy: "worker-1",
        statement: { text: "Stain is still there.", lang: "en" },
        photoRefs: ["photo-1"],
      });
      expect(await store.get("assignment-1")).toEqual(next);
    });

    it("recordRaise：非法形状的 assignmentId（含 NUL）抛 DisputeStateError，不写任何记录", async () => {
      await expect(
        store.recordRaise("a\0b", {
          jobId: "job-1",
          raisedBy: "worker-1",
          statement: { text: "x", lang: "en" },
          photoRefs: [],
        }),
      ).rejects.toThrow(DisputeStateError);
      expect(await store.listAll()).toEqual([]);
    });

    it("findByPhotoRef：命中引用该 ref 的记录，返回副本（#658）", async () => {
      await store.recordRaise("assignment-1", {
        jobId: "job-assignment-1",
        raisedBy: "worker-1",
        statement: { text: "Carpet was not cleaned.", lang: "en" },
        photoRefs: ["photo-1", "photo-2"],
      });
      await store.recordRaise("assignment-2", {
        jobId: "job-assignment-2",
        raisedBy: "worker-1",
        statement: { text: "Stain is still there.", lang: "en" },
        photoRefs: ["photo-3"],
      });

      const found = await store.findByPhotoRef("photo-3");
      expect(found).toEqual({
        assignmentId: "assignment-2",
        jobId: "job-assignment-2",
        raisedBy: "worker-1",
        statement: { text: "Stain is still there.", lang: "en" },
        photoRefs: ["photo-3"],
      });
      // 返回副本：调用方改动不影响存储（同 get）
      found!.photoRefs.push("mutated");
      expect(await store.get("assignment-2")).toEqual({
        assignmentId: "assignment-2",
        jobId: "job-assignment-2",
        raisedBy: "worker-1",
        statement: { text: "Stain is still there.", lang: "en" },
        photoRefs: ["photo-3"],
      });
    });

    it("findByPhotoRef：未命中与 ref 前缀都不命中，返回 undefined（#658）", async () => {
      await store.recordRaise("assignment-1", {
        jobId: "job-assignment-1",
        raisedBy: "worker-1",
        statement: { text: "Carpet was not cleaned.", lang: "en" },
        photoRefs: ["photo-1"],
      });

      // 未知 ref
      expect(await store.findByPhotoRef("photo-missing")).toBeUndefined();
      // 一条记录 ref 的前缀不算命中（逐条完整相等，不是子串匹配）
      expect(await store.findByPhotoRef("photo")).toBeUndefined();
      // 还没有任何记录引用时同样 undefined
      expect(await store.findByPhotoRef("photo-1x")).toBeUndefined();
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

    it("orderReworkAndReject：没下过且没提交过裁决时原子写入——留痕落档、Assignment 退回 rejected（#548 验收标准 2，#785 改原子）", async () => {
      const created = await store.create(newRecord("assignment-1"));
      const next = await store.orderReworkAndReject(
        "assignment-1",
        {
          reworkOrderedBy: "operator-1",
          reworkOrderedAt: SUBMITTED_AT,
        },
        disputedPrecondition(),
      );
      expect(next).toEqual({
        ...created,
        reworkOrderedBy: "operator-1",
        reworkOrderedAt: SUBMITTED_AT,
      });
      expect(await store.get("assignment-1")).toEqual(next);
      // 同一次写入里 Assignment 已退回 rejected，没有「留痕已写、尚未
      // 转移」的中间状态
      expect(await handle.assignmentStatus("assignment-1")).toBe("rejected");
    });

    it("orderReworkAndReject：已有 Rework、已提交裁决或记录不存在时返回 undefined，留痕与状态都不动（#548 验收标准 2，#785 改原子）", async () => {
      await store.create(newRecord("assignment-1"));
      const first = {
        reworkOrderedBy: "operator-1",
        reworkOrderedAt: SUBMITTED_AT,
      };
      expect(
        await store.orderReworkAndReject("assignment-1", first, disputedPrecondition()),
      ).toBeDefined();
      // 同一个 Dispute 只能 Rework 一次（换一个 Operator 也不行）：状态
      // 已是 rejected，第二次连留痕都改不了
      expect(
        await store.orderReworkAndReject(
          "assignment-1",
          { reworkOrderedBy: "operator-2", reworkOrderedAt: SUBMITTED_AT },
          disputedPrecondition(),
        ),
      ).toBeUndefined();
      expect((await store.get("assignment-1"))?.reworkOrderedBy).toBe(
        "operator-1",
      );
      expect(await handle.assignmentStatus("assignment-1")).toBe("rejected");

      // 已提交过资金类裁决（终局方向已定）：不能再下 Rework
      await store.create(newRecord("assignment-2"));
      await store.submitVerdict("assignment-2", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(
        await store.orderReworkAndReject(
          "assignment-2",
          { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
          disputedPrecondition(),
        ),
      ).toBeUndefined();
      expect((await store.get("assignment-2"))?.reworkOrderedAt).toBeUndefined();
      expect(await handle.assignmentStatus("assignment-2")).toBe("disputed");

      // 记录不存在（Assignment 也在不在都一样，不碰）
      expect(
        await store.orderReworkAndReject(
          "assignment-3",
          { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
          disputedPrecondition(),
        ),
      ).toBeUndefined();
    });

    it("orderReworkAndReject：Assignment 不是 disputed 时不写——留痕和状态都不动（#785 验收标准 3）", async () => {
      await store.create(newRecord("assignment-1"));
      await handle.setAssignmentStatus("assignment-1", "accepted");
      expect(
        await store.orderReworkAndReject(
          "assignment-1",
          { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
          disputedPrecondition(),
        ),
      ).toBeUndefined();
      expect((await store.get("assignment-1"))?.reworkOrderedBy).toBeUndefined();
      expect((await store.get("assignment-1"))?.reworkOrderedAt).toBeUndefined();
      expect(await handle.assignmentStatus("assignment-1")).toBe("accepted");
    });

    it("原子 Rework 成功：resolvedAt / confirmedAt 仍为空——Rework 不算结案（#660 审查附加项，#785 验收标准 3）", async () => {
      await store.create(newRecord("assignment-1"));
      expect(
        await store.orderReworkAndReject(
          "assignment-1",
          { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
          disputedPrecondition(),
        ),
      ).toBeDefined();
      const record = await store.get("assignment-1");
      expect(record?.reworkOrderedAt).toEqual(SUBMITTED_AT);
      expect(record?.resolvedAt).toBeUndefined();
      expect(record?.confirmedAt).toBeUndefined();
    });

    it("Rework 的原子转移已提交之后再确认资金类裁决：确认失败，账本、败诉事件、confirmedAt / resolvedAt 都不动（#785 验收标准 3）", async () => {
      await store.create(newRecord("assignment-1"));
      // 先原子 Rework：留痕与转移一起提交，Assignment 退回 rejected
      expect(
        await store.orderReworkAndReject(
          "assignment-1",
          { reworkOrderedBy: "operator-2", reworkOrderedAt: SUBMITTED_AT },
          disputedPrecondition(),
        ),
      ).toBeDefined();
      // store 层仍允许 Rework 之后另一路提交裁决（只比 verdictKind，
      // #778 的时序）：严格并发下确认必须由 Assignment 检查挡住
      await store.submitVerdict("assignment-1", {
        verdictKind: "refundRequester",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });

      const before = await handle.ledger();
      const next = await store.confirmWithEntries(
        "assignment-1",
        confirmFor(SUBMITTED_AT),
        settlementEntries(newRecord("assignment-1")),
        // 全退裁决本该带的败诉事件：确认失败时同样不落
        { workerId: "worker-1", assignmentId: "assignment-1", at: CONFIRMED_AT },
      );
      expect(next).toBeUndefined();
      expect(await handle.ledger()).toEqual(before);
      const record = await store.get("assignment-1");
      expect(record?.confirmedAt).toBeUndefined();
      expect(record?.resolvedAt).toBeUndefined();
      expect(await store.lossEventsForWorker("worker-1")).toEqual([]);
    });

    it("Assignment 离开 disputed 再回到 disputed（模拟 #549 escalate）之后确认资金类裁决：照常成功，Rework 留痕不挡确认（#785 验收标准 3）", async () => {
      await store.create(newRecord("assignment-1"));
      // 先下过 Rework（escalate 的前置）：留痕已写、Assignment 退回 rejected
      expect(
        await store.orderReworkAndReject(
          "assignment-1",
          { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
          disputedPrecondition(),
        ),
      ).toBeDefined();
      // 返工提交证据 → escalate 送回 disputed：rework_ordered_at 已设，
      // 确认不比 Rework 留痕，只比 Assignment 仍是 disputed
      await handle.setAssignmentStatus("assignment-1", "evidenceSubmitted");
      await handle.setAssignmentStatus("assignment-1", "disputed");
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: RESUBMITTED_AT,
      });

      const entries = settlementEntries(newRecord("assignment-1"));
      const next = await store.confirmWithEntries(
        "assignment-1",
        // 重新提交后的那次：expectedSubmittedAt 与库里一致才写
        confirmFor(RESUBMITTED_AT),
        entries,
      );
      expect(next?.confirmedAt).toEqual(CONFIRMED_AT);
      expect(next?.resolvedAt).toEqual(CONFIRMED_AT);
      expect(await handle.ledger()).toEqual([
        expect.objectContaining(entries[0]!),
        expect.objectContaining(entries[1]!),
      ]);
    });

    it("并发两次 orderReworkAndReject：恰好一次成功，留痕只有一份、状态只退一次（#548 验收标准 2，#785 改原子）", async () => {
      await store.create(newRecord("assignment-1"));
      const results = await Promise.allSettled([
        store.orderReworkAndReject(
          "assignment-1",
          { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
          disputedPrecondition(),
        ),
        store.orderReworkAndReject(
          "assignment-1",
          { reworkOrderedBy: "operator-2", reworkOrderedAt: SUBMITTED_AT },
          disputedPrecondition(),
        ),
      ]);
      expect(
        results.filter((r) => r.status === "fulfilled" && r.value !== undefined),
      ).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
      // 留痕只有一份，落在先到的那个 Operator 名下；后到的一方失败、
      // 什么都不写，状态停在 rejected
      const record = await store.get("assignment-1");
      expect(["operator-1", "operator-2"]).toContain(record?.reworkOrderedBy);
      expect(record?.reworkOrderedAt).toEqual(SUBMITTED_AT);
      expect(await handle.assignmentStatus("assignment-1")).toBe("rejected");
    });

    it("listReworkExpiring：下过 Rework、没提交裁决也没确认的记录按 <= cutoff 查出（#2396 验收标准 2）", async () => {
      await store.create(newRecord("assignment-1"));
      await store.orderReworkAndReject(
        "assignment-1",
        { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
        disputedPrecondition(),
      );
      // 差 1ms 到 cutoff：不算到期（rework_ordered_at <= cutoff 才返回）
      expect(
        await store.listReworkExpiring(new Date(SUBMITTED_AT.getTime() - 1)),
      ).toEqual([]);
      // 恰好到 cutoff：算到期
      expect(await store.listReworkExpiring(SUBMITTED_AT)).toEqual([
        expect.objectContaining({ assignmentId: "assignment-1" }),
      ]);
    });

    it("listReworkExpiring：没下过 Rework、已提交裁决、已确认的记录都不返回（#2396 验收标准 2）", async () => {
      const farFuture = new Date("2999-01-01T00:00:00.000Z");
      await store.create(newRecord("assignment-1"));
      // 没下过 Rework：rework_ordered_at 为空
      expect(await store.listReworkExpiring(farFuture)).toEqual([]);

      await store.orderReworkAndReject(
        "assignment-1",
        { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
        disputedPrecondition(),
      );
      expect(await store.listReworkExpiring(farFuture)).toHaveLength(1);

      // 提交裁决（verdict_kind 非空）后不再返回
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: RESUBMITTED_AT,
      });
      expect(await store.listReworkExpiring(farFuture)).toEqual([]);

      // 已确认（confirmed_at 非空）的记录同样不返回：照 #549 escalate
      // 的路径把 Assignment 送回 disputed，确认才写得进
      await store.create(newRecord("assignment-2"));
      await store.orderReworkAndReject(
        "assignment-2",
        { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
        disputedPrecondition(),
      );
      await handle.setAssignmentStatus("assignment-2", "evidenceSubmitted");
      await handle.setAssignmentStatus("assignment-2", "disputed");
      await store.submitVerdict("assignment-2", {
        verdictKind: "refundRequester",
        submittedBy: "operator-2",
        submittedAt: RESUBMITTED_AT,
      });
      const confirmed = await store.confirmWithEntries(
        "assignment-2",
        confirmFor(RESUBMITTED_AT),
        settlementEntries(newRecord("assignment-2")),
      );
      expect(confirmed?.confirmedAt).toEqual(CONFIRMED_AT);
      expect(await store.listReworkExpiring(farFuture)).toEqual([]);
    });

    it("recordEscalation：没有交过终裁时写入留痕，其余字段不变（#1349 验收标准 1）", async () => {
      await store.create(newRecord("assignment-1"));
      // 先下过 Rework（escalate 的前置），留痕照写
      await store.orderReworkAndReject(
        "assignment-1",
        { reworkOrderedBy: "operator-1", reworkOrderedAt: SUBMITTED_AT },
        disputedPrecondition(),
      );
      // 写之前的快照：比对「其余字段不变」不能拿写之后读出的值
      const before = await store.get("assignment-1");
      const next = await store.recordEscalation("assignment-1", {
        escalatedBy: "requester-1",
        escalatedAt: RESUBMITTED_AT,
      });
      expect(next).toEqual({
        ...before,
        escalatedBy: "requester-1",
        escalatedAt: RESUBMITTED_AT,
      });
      expect(await store.get("assignment-1")).toEqual(next);
    });

    it("recordEscalation：已交过终裁或记录不存在时返回 undefined，不改动（#1349 验收标准 1）", async () => {
      await store.create(newRecord("assignment-1"));
      await store.recordEscalation("assignment-1", {
        escalatedBy: "requester-1",
        escalatedAt: RESUBMITTED_AT,
      });
      // 同一个 Dispute 只能交一次终裁（换一个人也不行）
      expect(
        await store.recordEscalation("assignment-1", {
          escalatedBy: "requester-2",
          escalatedAt: SUBMITTED_AT,
        }),
      ).toBeUndefined();
      const kept = await store.get("assignment-1");
      expect(kept?.escalatedBy).toBe("requester-1");
      expect(kept?.escalatedAt).toEqual(RESUBMITTED_AT);

      // 记录不存在
      expect(
        await store.recordEscalation("assignment-404", {
          escalatedBy: "requester-1",
          escalatedAt: RESUBMITTED_AT,
        }),
      ).toBeUndefined();
    });

    it("并发两次 recordEscalation：恰好一次成功，留痕只有一份（#1349 验收标准 1）", async () => {
      await store.create(newRecord("assignment-1"));
      const results = await Promise.allSettled([
        store.recordEscalation("assignment-1", {
          escalatedBy: "requester-1",
          escalatedAt: RESUBMITTED_AT,
        }),
        store.recordEscalation("assignment-1", {
          escalatedBy: "requester-2",
          escalatedAt: RESUBMITTED_AT,
        }),
      ]);
      expect(
        results.filter((r) => r.status === "fulfilled" && r.value !== undefined),
      ).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
      // 留痕只有一份，落在先到的那个人名下
      const record = await store.get("assignment-1");
      expect(["requester-1", "requester-2"]).toContain(record?.escalatedBy);
      expect(record?.escalatedAt).toEqual(RESUBMITTED_AT);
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
        confirmFor(SUBMITTED_AT),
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
      const confirm = confirmFor(SUBMITTED_AT);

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

    it("confirmWithEntries：确认人就是提交人时返回 undefined，记录、账本与败诉事件都不动（#1608 四眼原则，验收标准 1）", async () => {
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "refundRequester",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      const submitted = await store.get("assignment-1");
      const before = await handle.ledger();
      const entries = settlementEntries(newRecord("assignment-1"));

      const next = await store.confirmWithEntries(
        "assignment-1",
        confirmFor(SUBMITTED_AT, "operator-1"),
        entries,
        { workerId: "worker-1", assignmentId: "assignment-1", at: CONFIRMED_AT },
      );

      expect(next).toBeUndefined();
      // 提交留痕原样还在、裁决仍待确认：确认留痕一个字段都没写
      const after = await store.get("assignment-1");
      expect(after).toEqual(submitted);
      expect(after?.verdictKind).toBe("refundRequester");
      expect(after?.submittedBy).toBe("operator-1");
      expect(after?.submittedAt).toEqual(SUBMITTED_AT);
      expect(after?.confirmedBy).toBeUndefined();
      expect(after?.confirmedAt).toBeUndefined();
      expect(after?.resolvedAt).toBeUndefined();
      expect(await handle.ledger()).toEqual(before);
      // 败诉事件与确认在同一事务里：确认被拒，事件也不留
      expect(await store.lossEventsForWorker("worker-1")).toEqual([]);
    });

    // ---- 驳回待确认的资金类裁决（#2395，#433 决定 A 的四眼原则）----

    it("rejectSubmitted：待确认的资金类裁决被驳回，submit 四列清空、被驳回的那次提交连同驳回人写进只插入的留痕表；账本、败诉事件、Bad-faith 标记与 Rework / escalate 留痕都不变", async () => {
      // Rework / escalate 留痕先在（escalate 后重新提交裁决的真实时序），
      // 驳回只清 submit 四列，不碰它们
      await store.create({
        ...newRecord("assignment-1"),
        reworkOrderedBy: "operator-1",
        reworkOrderedAt: SUBMITTED_AT,
        escalatedBy: "requester-1",
        escalatedAt: RESUBMITTED_AT,
      });
      // 带着裁决提交给本单 Requester 打 Bad-faith 标记：驳回不撤标记
      //（撤标记走已有的 revokeBadFaithFlag）
      await store.submitVerdict(
        "assignment-1",
        {
          verdictKind: "split",
          workerBps: 7_000,
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
        },
        { requesterId: "requester-1", reason: FLAG_REASON },
      );
      const before = await handle.ledger();

      const next = await store.rejectSubmitted(
        "assignment-1",
        rejectionFor(SUBMITTED_AT),
      );
      expect(next?.verdictKind).toBeUndefined();
      expect(next?.workerBps).toBeUndefined();
      expect(next?.submittedBy).toBeUndefined();
      expect(next?.submittedAt).toBeUndefined();
      expect(next?.reworkOrderedBy).toBe("operator-1");
      expect(next?.reworkOrderedAt).toEqual(SUBMITTED_AT);
      expect(next?.escalatedBy).toBe("requester-1");
      expect(next?.escalatedAt).toEqual(RESUBMITTED_AT);
      expect(next?.confirmedAt).toBeUndefined();
      expect(await store.get("assignment-1")).toEqual(next);
      // 留痕表恰好一行：被驳回的那次提交原样照抄 + 驳回人与时刻
      expect(await handle.verdictRejections()).toEqual([
        {
          assignmentId: "assignment-1",
          verdictKind: "split",
          workerBps: 7_000,
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
          rejectedBy: "operator-finance",
          rejectedAt: REVOKED_AT,
        },
      ]);
      // 账本不动、败诉事件不记、Bad-faith 标记不撤
      expect(await handle.ledger()).toEqual(before);
      expect(await store.lossEventsForWorker("worker-1")).toEqual([]);
      const flagEvents = await store.badFaithFlagEventsFor("requester-1");
      expect(flagEvents).toHaveLength(1);
      expect(flagEvents[0]?.action).toBe("flag");
    });

    it("rejectSubmitted：没有记录、未提交、提交时刻对不上、已确认或 Assignment 不在 disputed 时返回 undefined，留痕表与记录都不动", async () => {
      await store.create(newRecord("assignment-1"));
      const rejectionsBefore = await handle.verdictRejections();
      const entries = settlementEntries(newRecord("assignment-1"));

      // 记录不存在
      expect(
        await store.rejectSubmitted("assignment-2", rejectionFor(SUBMITTED_AT)),
      ).toBeUndefined();
      // 未提交裁决
      expect(
        await store.rejectSubmitted("assignment-1", rejectionFor(SUBMITTED_AT)),
      ).toBeUndefined();
      // 提交时刻对不上（读到之后被驳回并重新提交的旧快照）
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted("assignment-1", rejectionFor(RESUBMITTED_AT)),
      ).toBeUndefined();
      // 已确认（终局）：确认之后驳回整体不写
      await store.confirmWithEntries(
        "assignment-1",
        confirmFor(SUBMITTED_AT),
        entries,
      );
      expect(
        await store.rejectSubmitted("assignment-1", rejectionFor(SUBMITTED_AT)),
      ).toBeUndefined();
      const confirmed = await store.get("assignment-1");
      expect(confirmed?.verdictKind).toBe("payWorker");
      expect(confirmed?.confirmedAt).toEqual(CONFIRMED_AT);
      expect(confirmed?.submittedAt).toEqual(SUBMITTED_AT);
      // Assignment 不在 disputed（Rework 已退回 rejected）
      await store.create(newRecord("assignment-2"));
      await store.submitVerdict("assignment-2", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      await handle.setAssignmentStatus("assignment-2", "rejected");
      expect(
        await store.rejectSubmitted("assignment-2", rejectionFor(SUBMITTED_AT)),
      ).toBeUndefined();
      expect(
        (await store.get("assignment-2"))?.verdictKind,
      ).toBe("payWorker");

      // 全程留痕表一行没多、账本只多了确认那一次的分录
      expect(await handle.verdictRejections()).toEqual(rejectionsBefore);
      expect(await handle.ledger()).toHaveLength(entries.length);
    });

    it("rejectSubmitted：提交人本人驳回返回 undefined，什么都不写（与确认同一条四眼规则，#2395）", async () => {
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "refundRequester",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      const before = await handle.ledger();

      expect(
        await store.rejectSubmitted("assignment-1", {
          expectedSubmittedAt: SUBMITTED_AT,
          rejectedBy: "operator-1",
          rejectedAt: REVOKED_AT,
        }),
      ).toBeUndefined();
      const record = await store.get("assignment-1");
      expect(record?.verdictKind).toBe("refundRequester");
      expect(record?.submittedBy).toBe("operator-1");
      expect(record?.submittedAt).toEqual(SUBMITTED_AT);
      expect(await handle.verdictRejections()).toEqual([]);
      expect(await handle.ledger()).toEqual(before);
    });

    it("驳回后回到未裁决：没下过 Rework 的单子可以下 Rework，也可以重新提交资金类裁决（#2395）", async () => {
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted("assignment-1", rejectionFor(SUBMITTED_AT)),
      ).toBeDefined();
      // 驳回清空 verdict_kind 后，orderReworkAndReject 的前置（verdict_kind
      // 与 Rework 留痕为空）重新成立
      expect(
        await store.orderReworkAndReject(
          "assignment-1",
          { reworkOrderedBy: "operator-1", reworkOrderedAt: REVOKED_AT },
          disputedPrecondition(),
        ),
      ).toBeDefined();
      // store 层提交只比 verdictKind（#778 的时序）：驳回后可以重新提交
      const resubmitted = await store.submitVerdict("assignment-1", {
        verdictKind: "split",
        workerBps: 3_000,
        submittedBy: "operator-2",
        submittedAt: RESUBMITTED_AT,
      });
      expect(resubmitted?.verdictKind).toBe("split");
      expect(resubmitted?.submittedAt).toEqual(RESUBMITTED_AT);
    });

    it("同一个 Dispute 反复驳回：每次的留痕各占一行，不回改也不覆盖（#2395 只插入）", async () => {
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted("assignment-1", rejectionFor(SUBMITTED_AT)),
      ).toBeDefined();
      await store.submitVerdict("assignment-1", {
        verdictKind: "split",
        workerBps: 5_000,
        submittedBy: "operator-2",
        submittedAt: RESUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted("assignment-1", rejectionFor(RESUBMITTED_AT)),
      ).toBeDefined();
      const rejections = await handle.verdictRejections();
      expect(rejections).toHaveLength(2);
      expect(rejections[0]).toMatchObject({
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        rejectedBy: "operator-finance",
      });
      expect(rejections[1]).toMatchObject({
        verdictKind: "split",
        workerBps: 5_000,
        submittedBy: "operator-2",
        rejectedBy: "operator-finance",
      });
    });

    it("verdictRejectionsFor：按 seq 升序返回这单的全部驳回留痕，别的 Assignment 的不混入；没有留痕或 id 形状非法返回空数组（#3667）", async () => {
      // assignment-1 反复驳回两次（payWorker 先、split 后），assignment-2
      // 驳回一次：三个断言面（顺序、隔离、空态）都用同一份留痕
      await store.create(newRecord("assignment-1"));
      await store.create(newRecord("assignment-2"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted("assignment-1", rejectionFor(SUBMITTED_AT)),
      ).toBeDefined();
      await store.submitVerdict("assignment-1", {
        verdictKind: "split",
        workerBps: 5_000,
        submittedBy: "operator-2",
        submittedAt: RESUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted(
          "assignment-1",
          rejectionFor(RESUBMITTED_AT),
        ),
      ).toBeDefined();
      await store.submitVerdict("assignment-2", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted("assignment-2", rejectionFor(SUBMITTED_AT)),
      ).toBeDefined();

      // 本单两条按 seq 升序，字段逐项等于写入值；payWorker 没有
      // workerBps 键（可空列 NULL 读回不带键，对齐 PG 的行映射）
      expect(await store.verdictRejectionsFor("assignment-1")).toEqual([
        {
          assignmentId: "assignment-1",
          verdictKind: "payWorker",
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
          rejectedBy: "operator-finance",
          rejectedAt: REVOKED_AT,
        },
        {
          assignmentId: "assignment-1",
          verdictKind: "split",
          workerBps: 5_000,
          submittedBy: "operator-2",
          submittedAt: RESUBMITTED_AT,
          rejectedBy: "operator-finance",
          rejectedAt: REVOKED_AT,
        },
      ]);
      // 别的单的留痕不混入
      expect(await store.verdictRejectionsFor("assignment-2")).toEqual([
        {
          assignmentId: "assignment-2",
          verdictKind: "payWorker",
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
          rejectedBy: "operator-finance",
          rejectedAt: REVOKED_AT,
        },
      ]);
      // 没有留痕的 Assignment 返回空数组
      expect(await store.verdictRejectionsFor("assignment-3")).toEqual([]);
      // id 形状非法（含 NUL、路径形状、超长）返回空数组，不碰存储
      expect(await store.verdictRejectionsFor("a\0b")).toEqual([]);
      expect(await store.verdictRejectionsFor("../x")).toEqual([]);
      expect(await store.verdictRejectionsFor("x".repeat(500))).toEqual([]);

      // 读出的是副本：调用方改返回值不影响存储（时间换新 Date）
      const rejections = await store.verdictRejectionsFor("assignment-1");
      rejections[0]!.rejectedBy = "tampered";
      rejections[0]!.rejectedAt.setTime(0);
      expect(await store.verdictRejectionsFor("assignment-1")).toEqual([
        expect.objectContaining({
          rejectedBy: "operator-finance",
          rejectedAt: REVOKED_AT,
        }),
        expect.objectContaining({ verdictKind: "split", workerBps: 5_000 }),
      ]);
    });

    it("rejectSubmitted 带 reason（#3813）：原样写进留痕、verdictRejectionsFor 读出；不带 reason（含显式传 undefined）的留痕没有 reason 键（#2395）", async () => {
      // assignment-1 先带原因驳回、重新提交后再不带原因驳回；assignment-2
      // 显式传 undefined 驳回一次：三种形态用同一份数据核对
      await store.create(newRecord("assignment-1"));
      await store.create(newRecord("assignment-2"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "split",
        workerBps: 6_000,
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted(
          "assignment-1",
          rejectionFor(SUBMITTED_AT, REJECTION_REASON),
        ),
      ).toBeDefined();
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-2",
        submittedAt: RESUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted("assignment-1", rejectionFor(RESUBMITTED_AT)),
      ).toBeDefined();
      await store.submitVerdict("assignment-2", {
        verdictKind: "refundRequester",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(
        await store.rejectSubmitted(
          "assignment-2",
          rejectionFor(SUBMITTED_AT, undefined),
        ),
      ).toBeDefined();

      const withReason = {
        assignmentId: "assignment-1",
        verdictKind: "split",
        workerBps: 6_000,
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
        rejectedBy: "operator-finance",
        rejectedAt: REVOKED_AT,
        reason: REJECTION_REASON,
      };
      const withoutReason = {
        assignmentId: "assignment-1",
        verdictKind: "payWorker",
        submittedBy: "operator-2",
        submittedAt: RESUBMITTED_AT,
        rejectedBy: "operator-finance",
        rejectedAt: REVOKED_AT,
      };
      // toStrictEqual：没带 reason 的留痕必须真的没有这个键（不能是
      // reason: undefined 或 null）
      expect(await store.verdictRejectionsFor("assignment-1")).toStrictEqual([
        withReason,
        withoutReason,
      ]);
      expect(await store.verdictRejectionsFor("assignment-2")).toStrictEqual([
        {
          assignmentId: "assignment-2",
          verdictKind: "refundRequester",
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
          rejectedBy: "operator-finance",
          rejectedAt: REVOKED_AT,
        },
      ]);
      // 直接读表与按单读一致（PG 端走 SQL）：列里存的就是这个值，
      // 没带 reason 的那一行是 NULL、读回不带键
      const all = await handle.verdictRejections();
      expect(all).toHaveLength(3);
      expect(all[0]).toStrictEqual(withReason);
      expect(all[1]).toStrictEqual(withoutReason);
    });

    it("confirmWithEntries 按读到的提交记账（#2395 防ABA）：读到之后被驳回并重新提交，带旧提交时刻的确认失败且账本、败诉事件、确认留痕都不变；带新提交时刻的确认照常成功", async () => {
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "refundRequester",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      // 门面读到的是 SUBMITTED_AT 那次提交：随后被驳回并重新提交
      expect(
        await store.rejectSubmitted("assignment-1", rejectionFor(SUBMITTED_AT)),
      ).toBeDefined();
      await store.submitVerdict("assignment-1", {
        verdictKind: "refundRequester",
        submittedBy: "operator-2",
        submittedAt: RESUBMITTED_AT,
      });
      const before = await handle.ledger();
      const entries = settlementEntries(newRecord("assignment-1"));

      // 旧快照确认：expectedSubmittedAt 与库里不一致，整体不写
      const stale = await store.confirmWithEntries(
        "assignment-1",
        confirmFor(SUBMITTED_AT),
        entries,
        // 全退裁决本该带的败诉事件：确认失败时同样不落
        { workerId: "worker-1", assignmentId: "assignment-1", at: CONFIRMED_AT },
      );
      expect(stale).toBeUndefined();
      expect(await handle.ledger()).toEqual(before);
      expect(await store.lossEventsForWorker("worker-1")).toEqual([]);
      const pending = await store.get("assignment-1");
      expect(pending?.confirmedAt).toBeUndefined();
      expect(pending?.resolvedAt).toBeUndefined();
      expect(pending?.submittedAt).toEqual(RESUBMITTED_AT);

      // 同一张单按新提交时刻确认：照常成功、记账
      const next = await store.confirmWithEntries(
        "assignment-1",
        confirmFor(RESUBMITTED_AT),
        entries,
        { workerId: "worker-1", assignmentId: "assignment-1", at: CONFIRMED_AT },
      );
      expect(next?.confirmedAt).toEqual(CONFIRMED_AT);
      expect(next?.submittedBy).toBe("operator-2");
      expect(await handle.ledger()).toHaveLength(before.length + entries.length);
      expect(await store.lossEventsForWorker("worker-1")).toEqual([
        { workerId: "worker-1", assignmentId: "assignment-1", at: CONFIRMED_AT },
      ]);
    });

    it("confirmWithEntries：提交人缺失的记录（对应 PG 的 submitted_by 为 NULL）同样返回 undefined——四眼无从核对，按拒绝处理（#1608）", async () => {
      await store.create({
        ...newRecord("assignment-1"),
        verdictKind: "payWorker",
        submittedAt: SUBMITTED_AT,
      });
      const before = await handle.ledger();
      const entries = settlementEntries(newRecord("assignment-1"));

      const next = await store.confirmWithEntries(
        "assignment-1",
        confirmFor(SUBMITTED_AT),
        entries,
      );

      expect(next).toBeUndefined();
      const record = await store.get("assignment-1");
      expect(record?.verdictKind).toBe("payWorker");
      expect(record?.confirmedBy).toBeUndefined();
      expect(record?.confirmedAt).toBeUndefined();
      expect(record?.resolvedAt).toBeUndefined();
      expect(await handle.ledger()).toEqual(before);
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
      const confirm = confirmFor(SUBMITTED_AT);

      const results = await Promise.allSettled([
        store.confirmWithEntries("assignment-1", confirm, entries),
        store.confirmWithEntries("assignment-1", confirm, entries),
      ]);
      expect(results.filter((r) => r.status === "fulfilled" && r.value !== undefined)).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
      expect(await handle.ledger()).toHaveLength(before.length + entries.length);
    });

    /** 全退裁决确认时要写的败诉事件：worker-1 与 PG 契约 reset 里
     * seedContractAssignments 种的 Assignment 行一致（外键可过）。 */
    const lossEvent = {
      workerId: "worker-1",
      assignmentId: "assignment-1",
      at: CONFIRMED_AT,
    };

    async function submitRefundVerdict(assignmentId: string) {
      await store.create(newRecord(assignmentId));
      await store.submitVerdict(assignmentId, {
        verdictKind: "refundRequester",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
    }

    it("confirmWithEntries 带 lossEvent：确认成功写入一条败诉事件，同一 Dispute 重复确认不会多记（#437 验收标准 1）", async () => {
      await submitRefundVerdict("assignment-1");

      const next = await store.confirmWithEntries(
        "assignment-1",
        confirmFor(SUBMITTED_AT),
        settlementEntries(newRecord("assignment-1")),
        lossEvent,
      );
      expect(next?.confirmedAt).toEqual(CONFIRMED_AT);
      expect(await store.lossEventsForWorker("worker-1")).toEqual([lossEvent]);

      // 裁决终局：再次确认（再带一次事件也一样）返回 undefined，仍只有一条
      expect(
        await store.confirmWithEntries(
          "assignment-1",
          confirmFor(SUBMITTED_AT),
          [],
          lossEvent,
        ),
      ).toBeUndefined();
      expect(await store.lossEventsForWorker("worker-1")).toEqual([lossEvent]);
    });

    it("confirmWithEntries 不带 lossEvent：不写败诉事件（裁决种类的取舍在门面）", async () => {
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "split",
        workerBps: 7_000,
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      await store.confirmWithEntries(
        "assignment-1",
        confirmFor(SUBMITTED_AT),
        settlementEntries(newRecord("assignment-1")),
      );
      expect(await store.lossEventsForWorker("worker-1")).toEqual([]);
    });

    it("并发两次 confirmWithEntries 各带 lossEvent：恰好一条败诉事件（#437 验收标准 1）", async () => {
      await submitRefundVerdict("assignment-1");
      const entries = settlementEntries(newRecord("assignment-1"));
      const confirm = confirmFor(SUBMITTED_AT);

      const results = await Promise.allSettled([
        store.confirmWithEntries("assignment-1", confirm, entries, lossEvent),
        store.confirmWithEntries("assignment-1", confirm, entries, lossEvent),
      ]);
      expect(results.filter((r) => r.status === "fulfilled" && r.value !== undefined)).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
      expect(await store.lossEventsForWorker("worker-1")).toEqual([lossEvent]);
    });

    it("lossEventsForWorker：非法形状的 id 返回空数组，其他 Worker 的事件不混入（#437 验收标准 3）", async () => {
      // 先写一条，证明空数组不是「没数据」
      await submitRefundVerdict("assignment-1");
      await store.confirmWithEntries(
        "assignment-1",
        confirmFor(SUBMITTED_AT),
        settlementEntries(newRecord("assignment-1")),
        lossEvent,
      );
      expect(await store.lossEventsForWorker("a\0b")).toEqual([]);
      expect(await store.lossEventsForWorker("../x")).toEqual([]);
      expect(await store.lossEventsForWorker("x".repeat(500))).toEqual([]);
      expect(await store.lossEventsForWorker("worker-2")).toEqual([]);
    });

    it("lossEventsForWorker 按写入顺序升序返回该 Worker 的事件（#437 验收标准 3）", async () => {
      for (const assignmentId of ["assignment-1", "assignment-2"]) {
        await submitRefundVerdict(assignmentId);
        await store.confirmWithEntries(
          assignmentId,
          confirmFor(SUBMITTED_AT),
          settlementEntries(newRecord(assignmentId)),
          { workerId: "worker-1", assignmentId, at: CONFIRMED_AT },
        );
      }
      expect(await store.lossEventsForWorker("worker-1")).toEqual([
        { workerId: "worker-1", assignmentId: "assignment-1", at: CONFIRMED_AT },
        { workerId: "worker-1", assignmentId: "assignment-2", at: CONFIRMED_AT },
      ]);
    });

    // ---- lossEventsForWorkers（#3861：getReliabilities 整批一次读）----
    // 按 id 列表一次取回多个 Worker 的败诉事件（#3789 拆 2）：契约写死
    // 「没有事件的人不出现在 Map 里」。种子穿插写入三条（worker-1、
    // worker-2、worker-1）；worker-1 的两条里写入在后的那条 assignmentId
    // 更小、at 也更早——按 assignmentId 或 at 排序（而不是写入顺序）的
    // 实现会对不上期望顺序。
    const LATER_AT = new Date(CONFIRMED_AT.getTime() + 3_600_000);
    /** 按写入顺序的种子：每条各自的 Date 实例，断言时逐字段比对。 */
    const seededLossEvents = [
      { workerId: "worker-1", assignmentId: "assignment-3", at: LATER_AT },
      { workerId: "worker-2", assignmentId: "assignment-2", at: CONFIRMED_AT },
      { workerId: "worker-1", assignmentId: "assignment-1", at: CONFIRMED_AT },
    ];
    async function seedInterleavedLossEvents() {
      // assignment-3 的种子是 withdrawn，确认只认 disputed：先改成
      // disputed（写法同上面 escalate 的用例）。
      await handle.setAssignmentStatus("assignment-3", "disputed");
      for (const event of seededLossEvents) {
        await submitRefundVerdict(event.assignmentId);
        await store.confirmWithEntries(
          event.assignmentId,
          confirmFor(SUBMITTED_AT),
          settlementEntries(newRecord(event.assignmentId)),
          event,
        );
      }
    }

    it("lossEventsForWorkers：每人按写入顺序升序、别人的事件不混入；没有事件的人不出现在 Map 里（#3861 验收标准 1）", async () => {
      await seedInterleavedLossEvents();

      const byWorker = await store.lossEventsForWorkers([
        "worker-1",
        "worker-3",
        "worker-2",
      ]);
      expect([...byWorker.keys()].sort()).toEqual(["worker-1", "worker-2"]);
      expect(byWorker.get("worker-1")).toEqual([
        seededLossEvents[0],
        seededLossEvents[2],
      ]);
      expect(byWorker.get("worker-2")).toEqual([seededLossEvents[1]]);
      // 没有事件的人不出现在 Map 里（不是映射成空数组）
      expect(byWorker.has("worker-3")).toBe(false);
    });

    it("lossEventsForWorkers：重复的 id 不重复事件", async () => {
      await seedInterleavedLossEvents();

      const byWorker = await store.lossEventsForWorkers([
        "worker-1",
        "worker-1",
        "worker-2",
        "worker-2",
      ]);
      expect(byWorker.get("worker-1")).toEqual([
        seededLossEvents[0],
        seededLossEvents[2],
      ]);
      expect(byWorker.get("worker-2")).toEqual([seededLossEvents[1]]);
    });

    it("lossEventsForWorkers：空数组与全是非法形状的 id 返回空 Map；混合时非法的被忽略（#3861 验收标准 1）", async () => {
      await seedInterleavedLossEvents();

      expect(await store.lossEventsForWorkers([])).toEqual(new Map());
      expect(
        await store.lossEventsForWorkers([
          "a\0b",
          "../x",
          "x".repeat(500),
        ]),
      ).toEqual(new Map());
      // 混合合法与非法：非法的忽略，合法的照常查出，不抛错
      expect(
        await store.lossEventsForWorkers([
          "a\0b",
          "worker-1",
          "../x",
          "x".repeat(500),
        ]),
      ).toEqual(
        new Map([
          [
            "worker-1",
            [seededLossEvents[0], seededLossEvents[2]],
          ],
        ]),
      );
      // 对照：逐人读法读得到同样的两条，证明上面的空 Map 不是没种数据
      expect(await store.lossEventsForWorker("worker-1")).toEqual([
        seededLossEvents[0],
        seededLossEvents[2],
      ]);
    });

    // 形状校验只有 isPlausibleId 一份（它自己对整份用例集有测试）。这里
    // 证明新方法把每一类恶意输入都挡在存储之外：PG 遇到含 NUL 的 id 会
    // 抛错，哪一类漏过去都会在这里变红。
    it.each(allMaliciousStrings)(
      "lossEventsForWorkers：$label 当 id 返回空 Map，不抛错（#3861 验收标准 1）",
      async ({ value }) => {
        await seedInterleavedLossEvents();

        expect(await store.lossEventsForWorkers([value])).toEqual(new Map());
      },
    );

    // ---- Bad-faith Flag（#1322，#438 拆 1/3）----
    // 契约种子里 assignment-1 / assignment-2 的 Requester 都是 requester-1。

    /** 提交资金类裁决时一并打标记（requester-1，操作人 operator-1）。 */
    const submitVerdictWithFlag = (
      assignmentId: string,
      reason = FLAG_REASON,
    ) =>
      store.submitVerdict(
        assignmentId,
        {
          verdictKind: "payWorker",
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
        },
        { requesterId: "requester-1", reason },
      );

    it("submitVerdict 带 flag：提交成功后恰好多一条 flag 事件，对象 / 来源 Assignment / 操作人 / 理由 / 时刻都对（#1322 验收标准 1）", async () => {
      await store.create(newRecord("assignment-1"));
      const submitted = await submitVerdictWithFlag("assignment-1");
      expect(submitted?.verdictKind).toBe("payWorker");
      expect(submitted?.submittedBy).toBe("operator-1");

      const events = await store.badFaithFlagEventsFor("requester-1");
      expect(events).toEqual([
        {
          seq: expect.any(Number),
          requesterId: "requester-1",
          action: "flag",
          assignmentId: "assignment-1",
          operatorId: "operator-1",
          reason: FLAG_REASON,
          at: SUBMITTED_AT,
        },
      ]);
      // 其他 Requester 看不到这条事件
      expect(await store.badFaithFlagEventsFor("requester-2")).toEqual([]);

      // 读出的是副本：调用方改返回值不影响存储
      events[0]!.reason = "tampered";
      events[0]!.at.setTime(0);
      expect(await store.badFaithFlagEventsFor("requester-1")).toEqual([
        expect.objectContaining({ reason: FLAG_REASON, at: SUBMITTED_AT }),
      ]);
    });

    it("submitVerdict 不带 flag：不写事件（#1322 验收标准 1）", async () => {
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(await store.badFaithFlagEventsFor("requester-1")).toEqual([]);
    });

    it("submitVerdict 带 flag 但被拒（记录不存在 / 已提交过裁决）：不写事件（#1322 验收标准 1）", async () => {
      // 记录不存在：裁决没提交，事件也不写
      expect(await submitVerdictWithFlag("assignment-missing")).toBeUndefined();
      expect(await store.badFaithFlagEventsFor("requester-1")).toEqual([]);

      // 已提交过（终局）：再带 flag 提交返回 undefined，仍然没有事件
      await store.create(newRecord("assignment-1"));
      await store.submitVerdict("assignment-1", {
        verdictKind: "payWorker",
        submittedBy: "operator-1",
        submittedAt: SUBMITTED_AT,
      });
      expect(await submitVerdictWithFlag("assignment-1")).toBeUndefined();
      expect(await store.badFaithFlagEventsFor("requester-1")).toEqual([]);
      const record = await store.get("assignment-1");
      // 原裁决没有被换掉
      expect(record?.verdictKind).toBe("payWorker");
      expect(record?.submittedBy).toBe("operator-1");
    });

    it("并发两次 submitVerdict 各带 flag：裁决只提交一次，恰好一条 flag 事件（#1322 验收标准 1）", async () => {
      await store.create(newRecord("assignment-1"));
      const results = await Promise.allSettled([
        submitVerdictWithFlag("assignment-1"),
        submitVerdictWithFlag("assignment-1"),
      ]);
      expect(
        results.filter((r) => r.status === "fulfilled" && r.value !== undefined),
      ).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
      expect(await store.badFaithFlagEventsFor("requester-1")).toHaveLength(1);
    });

    it("badFaithFlagEventsFor：非法形状的 id 返回空数组，其他 Requester 的事件不混入（#1322 验收标准 3）", async () => {
      // 先写一条，证明空数组不是「没数据」
      await store.create(newRecord("assignment-1"));
      await submitVerdictWithFlag("assignment-1");
      expect(await store.badFaithFlagEventsFor("a\0b")).toEqual([]);
      expect(await store.badFaithFlagEventsFor("../x")).toEqual([]);
      expect(await store.badFaithFlagEventsFor("x".repeat(500))).toEqual([]);
      expect(await store.badFaithFlagEventsFor("requester-2")).toEqual([]);
      expect(await store.badFaithFlagEventsFor("requester-1")).toHaveLength(1);
    });

    /** operator-2 撤销 requester-1 的标记。 */
    const revokeFlag = (requesterId = "requester-1") =>
      store.revokeBadFaithFlag({
        requesterId,
        operatorId: "operator-2",
        reason: REVOKE_REASON,
        at: REVOKED_AT,
      });

    it("revokeBadFaithFlag：当前处于标记状态时写入一条 revoke 事件并返回 true，原 flag 事件保留（#1322 验收标准 3）", async () => {
      await store.create(newRecord("assignment-1"));
      await submitVerdictWithFlag("assignment-1");

      await expect(revokeFlag()).resolves.toBe(true);

      // 撤销是追加一条事件，不是改写或删除原来的 flag 事件；撤销不针对某一单
      const events = await store.badFaithFlagEventsFor("requester-1");
      expect(events).toEqual([
        {
          seq: expect.any(Number),
          requesterId: "requester-1",
          action: "flag",
          assignmentId: "assignment-1",
          operatorId: "operator-1",
          reason: FLAG_REASON,
          at: SUBMITTED_AT,
        },
        {
          seq: expect.any(Number),
          requesterId: "requester-1",
          action: "revoke",
          assignmentId: null,
          operatorId: "operator-2",
          reason: REVOKE_REASON,
          at: REVOKED_AT,
        },
      ]);
      expect(events[1]!.seq).toBeGreaterThan(events[0]!.seq);
    });

    it("revokeBadFaithFlag：不在标记状态（从未标记 / 已撤销过）返回 false，不写事件（#1322 验收标准 3）", async () => {
      // 从未标记
      await expect(revokeFlag()).resolves.toBe(false);
      expect(await store.badFaithFlagEventsFor("requester-1")).toEqual([]);

      // 标记 → 撤销成功一次
      await store.create(newRecord("assignment-1"));
      await submitVerdictWithFlag("assignment-1");
      await expect(revokeFlag()).resolves.toBe(true);
      let events = await store.badFaithFlagEventsFor("requester-1");
      expect(events.map((event) => event.action)).toEqual(["flag", "revoke"]);

      // 已撤销过：再撤销返回 false，仍然只有一条 revoke 事件
      await expect(revokeFlag()).resolves.toBe(false);
      events = await store.badFaithFlagEventsFor("requester-1");
      expect(events.map((event) => event.action)).toEqual(["flag", "revoke"]);
      expect(events).toHaveLength(2);

      // 再打一次标记后又能撤销：是否标记中只看最后一条事件
      await store.create(newRecord("assignment-2"));
      await store.submitVerdict(
        "assignment-2",
        {
          verdictKind: "refundRequester",
          submittedBy: "operator-3",
          submittedAt: RESUBMITTED_AT,
        },
        { requesterId: "requester-1", reason: FLAG_REASON },
      );
      await expect(revokeFlag()).resolves.toBe(true);
      events = await store.badFaithFlagEventsFor("requester-1");
      expect(events.map((event) => event.action)).toEqual([
        "flag",
        "revoke",
        "flag",
        "revoke",
      ]);
    });

    it("revokeBadFaithFlag：被标记的是别的 Requester 时返回 false，两边的记录都不变", async () => {
      // requester-2 被标记（assignment-2），requester-1 没有
      await store.create(newRecord("assignment-2"));
      await store.submitVerdict(
        "assignment-2",
        {
          verdictKind: "payWorker",
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
        },
        { requesterId: "requester-2", reason: FLAG_REASON },
      );
      expect(await store.badFaithFlagEventsFor("requester-2")).toHaveLength(1);

      await expect(revokeFlag("requester-1")).resolves.toBe(false);
      expect(await store.badFaithFlagEventsFor("requester-1")).toEqual([]);
      // requester-2 仍是标记中：只有那一条 flag，没有被别人的撤销影响
      expect(await store.badFaithFlagEventsFor("requester-2")).toEqual([
        expect.objectContaining({ action: "flag", assignmentId: "assignment-2" }),
      ]);

      // requester-2 自己的撤销照常成功
      await expect(revokeFlag("requester-2")).resolves.toBe(true);
      expect(
        (await store.badFaithFlagEventsFor("requester-2")).map((event) => event.action),
      ).toEqual(["flag", "revoke"]);
    });

    it("revokeBadFaithFlag：requesterId 形状不合法（含 NUL、斜杠、超长）返回 false，不抛错", async () => {
      for (const bad of ["a\0b", "../x", "x".repeat(500)]) {
        await expect(revokeFlag(bad)).resolves.toBe(false);
      }
    });

    it("并发两次 revokeBadFaithFlag：恰好一次成功，只有一条 revoke 事件（#1322 验收标准 3）", async () => {
      await store.create(newRecord("assignment-1"));
      await submitVerdictWithFlag("assignment-1");

      const results = await Promise.all([
        store.revokeBadFaithFlag({
          requesterId: "requester-1",
          operatorId: "operator-2",
          reason: REVOKE_REASON,
          at: REVOKED_AT,
        }),
        store.revokeBadFaithFlag({
          requesterId: "requester-1",
          operatorId: "operator-3",
          reason: REVOKE_REASON,
          at: REVOKED_AT,
        }),
      ]);
      expect(results.filter((ok) => ok)).toHaveLength(1);

      const events = await store.badFaithFlagEventsFor("requester-1");
      expect(events).toHaveLength(2);
      expect(events.map((event) => event.action)).toEqual(["flag", "revoke"]);
      // 留下的是成功那一次的操作人
      expect(["operator-2", "operator-3"]).toContain(events[1]!.operatorId);
    });

    it("badFaithFlagEventsFor 按发生顺序升序返回该 Requester 的全部事件（标记与撤销交错），别的 Requester 的不混入（#1322 验收标准 3）", async () => {
      await store.create(newRecord("assignment-1"));
      await store.create(newRecord("assignment-2"));
      // requester-1：标记 → 撤销；之后 requester-2 在另一单上被标记
      await submitVerdictWithFlag("assignment-1");
      await revokeFlag();
      await store.submitVerdict(
        "assignment-2",
        {
          verdictKind: "split",
          workerBps: 4_000,
          submittedBy: "operator-3",
          submittedAt: RESUBMITTED_AT,
        },
        { requesterId: "requester-2", reason: FLAG_REASON },
      );

      const first = await store.badFaithFlagEventsFor("requester-1");
      expect(first.map((event) => [event.action, event.assignmentId])).toEqual([
        ["flag", "assignment-1"],
        ["revoke", null],
      ]);
      expect(first[1]!.seq).toBeGreaterThan(first[0]!.seq);
      // requester-2 只看到自己的那一条，requester-1 的标记与撤销都不混入
      expect(await store.badFaithFlagEventsFor("requester-2")).toEqual([
        expect.objectContaining({
          action: "flag",
          assignmentId: "assignment-2",
          operatorId: "operator-3",
          at: RESUBMITTED_AT,
        }),
      ]);
    });

    it("openNoShowAppeal：withdrawn + noShowAt 的 Assignment 开出 kind = noShow 的单并原样读回（#2559）", async () => {
      const record = noShowAppealRecord("assignment-3");
      const opened = await store.openNoShowAppeal(record);
      expect(opened).toEqual({ ...record, kind: "noShow" });
      expect(await store.get("assignment-3")).toEqual(opened);
      // 还没裁定：不出现裁决字段（verdictKind 属于 rejection 单）
      expect(await store.get("assignment-3")).not.toHaveProperty("verdictKind");
      // 账本不变（No-show 不动钱）
      expect(await handle.ledger()).toEqual([]);
    });

    it("openNoShowAppeal：同一 Assignment 已有记录（rejection 或 noShow）抛 DisputeAlreadyExistsError", async () => {
      // withdrawn + noShowAt 的单上已有 rejection 单：前置过了，主键挡下
      await store.create(newRecord("assignment-3"));
      await expect(
        store.openNoShowAppeal(noShowAppealRecord("assignment-3")),
      ).rejects.toThrow(DisputeAlreadyExistsError);
      expect(await store.get("assignment-3")).toEqual(newRecord("assignment-3"));

      await store.openNoShowAppeal(noShowAppealRecord("assignment-4"));
      await expect(
        store.openNoShowAppeal(noShowAppealRecord("assignment-4")),
      ).rejects.toThrow(DisputeAlreadyExistsError);
    });

    it("openNoShowAppeal：Assignment 非 withdrawn、没有 noShowAt、不存在或 id 形状不合法时不开（返回 undefined）", async () => {
      // disputed（缺 noShowAt）
      expect(
        await store.openNoShowAppeal(noShowAppealRecord("assignment-1")),
      ).toBeUndefined();
      // withdrawn 但缺 noShowAt
      await handle.setAssignmentStatus("assignment-2", "withdrawn");
      expect(
        await store.openNoShowAppeal(noShowAppealRecord("assignment-2")),
      ).toBeUndefined();
      // 不存在 / 形状不合法（含 NUL）
      expect(
        await store.openNoShowAppeal(noShowAppealRecord("assignment-missing")),
      ).toBeUndefined();
      expect(
        await store.openNoShowAppeal({
          ...noShowAppealRecord("a\0b"),
          assignmentId: "a\0b",
        }),
      ).toBeUndefined();
      // 都没开出来，审计表也空
      expect(await store.get("assignment-1")).toBeUndefined();
      expect(await store.get("assignment-2")).toBeUndefined();
      expect(await handle.noShowVerdictEvents()).toEqual([]);
    });

    it("resolveNoShowAppeal：两种裁定写 verdict、提交留痕与 resolvedAt，不写 confirmed_*，审计表各一行（#2559）", async () => {
      const opened = await store.openNoShowAppeal(
        noShowAppealRecord("assignment-3"),
      );
      const resolved = await store.resolveNoShowAppeal(
        "assignment-3",
        noShowResolution("noShowOverturned", "operator-1", NO_SHOW_RESOLVED_AT),
      );
      expect(resolved).toEqual({
        ...opened,
        kind: "noShow",
        noShowVerdict: "noShowOverturned",
        submittedBy: "operator-1",
        submittedAt: NO_SHOW_RESOLVED_AT,
        resolvedAt: NO_SHOW_RESOLVED_AT,
      });
      expect(await store.get("assignment-3")).toEqual(resolved);
      // 一步裁定（decided E3）：不写资金裁决的字段，没有待财务确认的中间态
      expect(resolved?.confirmedBy).toBeUndefined();
      expect(resolved?.confirmedAt).toBeUndefined();
      expect(resolved?.verdictKind).toBeUndefined();

      const second = await store.openNoShowAppeal(
        noShowAppealRecord("assignment-4"),
      );
      const upheld = await store.resolveNoShowAppeal(
        "assignment-4",
        noShowResolution("noShowUpheld", "operator-2", NO_SHOW_RESOLVED_AT),
      );
      expect(upheld).toEqual({
        ...second,
        kind: "noShow",
        noShowVerdict: "noShowUpheld",
        submittedBy: "operator-2",
        submittedAt: NO_SHOW_RESOLVED_AT,
        resolvedAt: NO_SHOW_RESOLVED_AT,
      });
      // 审计表各一行，逐字段断言（与裁定同一写入里落库）
      expect(await handle.noShowVerdictEvents()).toEqual([
        {
          assignmentId: "assignment-3",
          verdictKind: "noShowOverturned",
          operatorId: "operator-1",
          at: NO_SHOW_RESOLVED_AT,
        },
        {
          assignmentId: "assignment-4",
          verdictKind: "noShowUpheld",
          operatorId: "operator-2",
          at: NO_SHOW_RESOLVED_AT,
        },
      ]);
      // 账本不变
      expect(await handle.ledger()).toEqual([]);
    });

    it("resolveNoShowAppeal：已裁定、kind = rejection、记录不存在或 id 形状不合法时返回 undefined，审计表不变（#2559）", async () => {
      await store.openNoShowAppeal(noShowAppealRecord("assignment-3"));
      await store.resolveNoShowAppeal(
        "assignment-3",
        noShowResolution("noShowOverturned", "operator-1", NO_SHOW_RESOLVED_AT),
      );
      const before = await handle.noShowVerdictEvents();
      // 已裁过（终局）：换一种裁定也不行
      expect(
        await store.resolveNoShowAppeal(
          "assignment-3",
          noShowResolution("noShowUpheld", "operator-2", RESUBMITTED_AT),
        ),
      ).toBeUndefined();
      // kind = rejection 的单不走 No-show 裁定
      await store.create(newRecord("assignment-1"));
      expect(
        await store.resolveNoShowAppeal(
          "assignment-1",
          noShowResolution("noShowUpheld", "operator-2", RESUBMITTED_AT),
        ),
      ).toBeUndefined();
      // 记录不存在 / 形状不合法（含 NUL）
      expect(
        await store.resolveNoShowAppeal(
          "assignment-missing",
          noShowResolution("noShowUpheld", "operator-2", RESUBMITTED_AT),
        ),
      ).toBeUndefined();
      expect(
        await store.resolveNoShowAppeal(
          "a\0b",
          noShowResolution("noShowUpheld", "operator-2", RESUBMITTED_AT),
        ),
      ).toBeUndefined();
      // 审计表不变，rejection 单原样、noShow 单停在第一次裁定
      expect(await handle.noShowVerdictEvents()).toEqual(before);
      expect(await store.get("assignment-1")).toEqual(newRecord("assignment-1"));
      const still = await store.get("assignment-3");
      expect(still?.noShowVerdict).toBe("noShowOverturned");
      expect(still?.submittedBy).toBe("operator-1");
      expect(still?.submittedAt).toEqual(NO_SHOW_RESOLVED_AT);
    });

    it("overturnedNoShowAssignmentIds：只返回审计里误判成立的 id，不成立（noShowUpheld）的不算（#2692）", async () => {
      await store.openNoShowAppeal(noShowAppealRecord("assignment-3"));
      await store.resolveNoShowAppeal(
        "assignment-3",
        noShowResolution("noShowOverturned", "operator-1", NO_SHOW_RESOLVED_AT),
      );
      await store.openNoShowAppeal(noShowAppealRecord("assignment-4"));
      await store.resolveNoShowAppeal(
        "assignment-4",
        noShowResolution("noShowUpheld", "operator-2", NO_SHOW_RESOLVED_AT),
      );

      // 只返回误判成立的：不成立的（assignment-4）、没有审计的
      //（assignment-missing）都不算；重复 id 与传入顺序不影响结果集合。
      expect(
        await store.overturnedNoShowAssignmentIds([
          "assignment-4",
          "assignment-missing",
          "assignment-3",
          "assignment-3",
        ]),
      ).toEqual(new Set(["assignment-3"]));
    });

    it("overturnedNoShowAssignmentIds：未裁定时不算，裁定误判成立后才计入（#2692）", async () => {
      await store.openNoShowAppeal(noShowAppealRecord("assignment-3"));
      expect(
        await store.overturnedNoShowAssignmentIds(["assignment-3"]),
      ).toEqual(new Set<string>());

      await store.resolveNoShowAppeal(
        "assignment-3",
        noShowResolution("noShowOverturned", "operator-1", NO_SHOW_RESOLVED_AT),
      );
      expect(await store.overturnedNoShowAssignmentIds(["assignment-3"])).toEqual(
        new Set(["assignment-3"]),
      );
    });

    it("overturnedNoShowAssignmentIds：空列表与形状不合法的 id 返回空集合不碰存储（#2692）", async () => {
      await store.openNoShowAppeal(noShowAppealRecord("assignment-3"));
      await store.resolveNoShowAppeal(
        "assignment-3",
        noShowResolution("noShowOverturned", "operator-1", NO_SHOW_RESOLVED_AT),
      );

      expect(await store.overturnedNoShowAssignmentIds([])).toEqual(
        new Set<string>(),
      );
      expect(
        await store.overturnedNoShowAssignmentIds([
          "a\0b",
          "../x",
          "x".repeat(500),
        ]),
      ).toEqual(new Set<string>());
      // 对照：合法形状的同一个 id 能查到，证明上面的空结果不是没种数据
      expect(await store.overturnedNoShowAssignmentIds(["assignment-3"])).toEqual(
        new Set(["assignment-3"]),
      );
    });

    describe("resolvedAssignmentIds（#3651：列表页 Dispute 结案徽章的批量窄读）", () => {
      /** 种一条已结案的 rejection：提交资金裁决后由财务确认写 resolvedAt。 */
      async function seedResolvedRejection(assignmentId: string) {
        await store.create(newRecord(assignmentId));
        await store.submitVerdict(assignmentId, {
          verdictKind: "refundRequester",
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
        });
        await store.confirmWithEntries(
          assignmentId,
          confirmFor(SUBMITTED_AT),
          settlementEntries(newRecord(assignmentId)),
        );
      }

      it("只返回 kind = rejection 且 resolvedAt 已设的 id：已裁定的 noShow 申诉（resolvedAt 也有值）与未结案的 rejection 都不返回", async () => {
        await seedResolvedRejection("assignment-1");
        // 未结案：记录还在等裁决（或已提交没确认），resolvedAt 空
        await store.create(newRecord("assignment-2"));
        // noShow 申诉裁定也写 resolvedAt（#2559 一步写完），但 kind =
        // noShow：同一 Assignment 没有资金类结案，不能进结果
        await store.openNoShowAppeal(noShowAppealRecord("assignment-3"));
        await store.resolveNoShowAppeal(
          "assignment-3",
          noShowResolution("noShowOverturned", "operator-1", NO_SHOW_RESOLVED_AT),
        );

        expect(
          await store.resolvedAssignmentIds([
            "assignment-1",
            "assignment-2",
            "assignment-3",
            "assignment-missing",
          ]),
        ).toEqual(new Set(["assignment-1"]));
      });

      it("同一 Job 旧 Assignment 的 noShow 申诉已结案不影响新 Assignment 的判定（#3651 Watch out：按 assignmentId 查，不按 job_id）", async () => {
        // 旧 Assignment（withdrawn + noShowAt）的申诉误判成立，resolvedAt
        // 有值；当前 disputed 的 assignment-2 没有记录
        await store.openNoShowAppeal(noShowAppealRecord("assignment-3"));
        await store.resolveNoShowAppeal(
          "assignment-3",
          noShowResolution("noShowOverturned", "operator-1", NO_SHOW_RESOLVED_AT),
        );

        expect(
          await store.resolvedAssignmentIds(["assignment-2", "assignment-3"]),
        ).toEqual(new Set<string>());
      });

      it("空数组与形状不合法的 id 返回空集合，不碰存储", async () => {
        await seedResolvedRejection("assignment-1");

        expect(await store.resolvedAssignmentIds([])).toEqual(
          new Set<string>(),
        );
        expect(
          await store.resolvedAssignmentIds([
            "a\0b",
            "../x",
            "x".repeat(500),
          ]),
        ).toEqual(new Set<string>());
        // 对照：合法形状的同一个 id 能查到，证明上面的空结果不是没种数据
        expect(await store.resolvedAssignmentIds(["assignment-1"])).toEqual(
          new Set(["assignment-1"]),
        );
      });
    });

    describe("listFinanceConfirmedRefundsBetween（#3620：Bonus 候选当月财务确认全退的窄读）", () => {
      // 2026-11 的 NZ 本地半开区间（NZDT = UTC+13）：11 月 1 日 00:00 与
      // 12 月 1 日 00:00 NZDT。口径与 bonus-candidates.ts 条件 4 的
      // Acceptance 一半一致（monthKeyOf 按 NZ 本地日）。
      const FROM = new Date("2026-10-31T11:00:00.000Z");
      const TO = new Date("2026-11-30T11:00:00.000Z");
      const CONFIRMED_IN_MONTH = new Date("2026-11-15T20:00:00.000Z");

      /** 已确认的全退裁决（confirmedAt 由用例给，提交在确认前一小时）。 */
      function confirmedRefund(assignmentId: string, confirmedAt: Date): DisputeRecord {
        return {
          ...newRecord(assignmentId),
          verdictKind: "refundRequester",
          submittedBy: "operator-1",
          submittedAt: new Date(confirmedAt.getTime() - 3_600_000),
          confirmedBy: "operator-2",
          confirmedAt,
          resolvedAt: confirmedAt,
        };
      }

      it("只返回 confirmedAt 在半开区间 [from, to) 的记录：from 边界返回、to 边界不返回，按写入顺序排", async () => {
        await store.create(confirmedRefund("assignment-1", CONFIRMED_IN_MONTH));
        await store.create(confirmedRefund("assignment-2", FROM));
        // 区间外：from 之前（PG harness 只种到 assignment-4，to 之后的
        // 记录被「to 当刻不返回」覆盖——半开区间同一口径）。
        await store.create(confirmedRefund("assignment-3", new Date("2026-10-20T20:00:00.000Z")));
        await store.create(confirmedRefund("assignment-4", TO));

        expect(
          (
            await store.listFinanceConfirmedRefundsBetween(FROM, TO)
          ).map((record) => record.assignmentId),
        ).toEqual(["assignment-1", "assignment-2"]);
      });

      it("未确认（confirmedAt 为空）的全退裁决不返回", async () => {
        await store.create({
          ...newRecord("assignment-1"),
          verdictKind: "refundRequester",
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
        });

        expect(await store.listFinanceConfirmedRefundsBetween(FROM, TO)).toEqual([]);
      });

      it("非 refundRequester 的裁决（split）即使已确认也不返回", async () => {
        await store.create({
          ...newRecord("assignment-1"),
          verdictKind: "split",
          workerBps: 5_000,
          submittedBy: "operator-1",
          submittedAt: SUBMITTED_AT,
          confirmedBy: "operator-2",
          confirmedAt: CONFIRMED_IN_MONTH,
          resolvedAt: CONFIRMED_IN_MONTH,
        });

        expect(await store.listFinanceConfirmedRefundsBetween(FROM, TO)).toEqual([]);
      });
    });
  });
}
