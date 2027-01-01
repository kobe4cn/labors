import { beforeEach, describe, expect, it } from "vitest";

import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import type {
  GuaranteeCap,
  NewWarrantyClaim,
  NewWarrantyDispute,
  NewWarrantyRecoveryEvent,
  NewWarrantyRepair,
  WarrantyClaim,
  WarrantyClaimStore,
  WarrantyDisputeVerdictRejection,
  WarrantyRecoveryEvent,
} from "./warranty-claim";
import {
  GuaranteeAmountError,
  WarrantyClaimAlreadyOpenError,
  WarrantyClaimStateError,
  WarrantyDisputeAlreadyExistsError,
} from "./warranty-claim";
import { allMaliciousStrings, nonStrings } from "../test/malicious-inputs";

/**
 * WarrantyClaimStore 契约用例：同一套用例分别跑 InMemoryWarrantyClaimStore
 * （app/core/warranty-claim.test.ts）和 PostgresWarrantyClaimStore
 * （app/db/postgres-repository.test.ts，PG 用例只能放这个文件，见 #129），证明两个实现行为一致
 * （#355，照 repositoryContract / photoStoreContract 的先例）。
 * 本文件不是测试文件（名字不带 .test.），由各实现的测试文件调用。
 */

/**
 * 每个用例拿一个干净的存储：make 建实例，reset 清掉上一条用例留下的
 * 数据。ledger 读同一份账本（transitionWithEntries，#331）：内存实现传
 * InMemoryRepository，PG 适配器传共享同一 pool 的 PostgresRepository。
 */
export interface WarrantyClaimStoreHandle {
  store: WarrantyClaimStore;
  ledger: () => Promise<LedgerEntry[]>;
  /**
   * 驳回留痕只存不显示（#3242，#433 同款决定，port 上没有读）：契约用例
   * 经由各实现自带的测试读法（内存实现读只插入数组，PG 直接 SQL 读表）。
   */
  verdictRejections: () => Promise<WarrantyDisputeVerdictRejection[]>;
  reset: () => Promise<void>;
}

const RAISED_AT = new Date("2026-12-08T08:00:00.000Z");
const ASSIGNED_AT = new Date("2026-12-09T08:00:00.000Z");
const REASSIGNED_AT = new Date("2026-12-09T09:00:00.000Z");
const SUBMITTED_AT = new Date("2026-12-10T08:00:00.000Z");
const COMPLETED_AT = new Date("2026-12-11T08:00:00.000Z");
const RELEASED_AT = new Date("2026-12-12T08:00:00.000Z");
const ESCALATED_AT = new Date("2026-12-13T08:00:00.000Z");
const SETTLED_AT = new Date("2026-12-14T08:00:00.000Z");
const DISPUTE_RAISED_AT = new Date("2026-12-15T08:00:00.000Z");
const DISPUTE_RAISED_AT_2 = new Date("2026-12-15T09:00:00.000Z");
const DISPUTE_SUBMITTED_AT = new Date("2026-12-15T10:00:00.000Z");
const DISPUTE_REJECTED_AT = new Date("2026-12-15T11:00:00.000Z");
const DISPUTE_RESUBMITTED_AT = new Date("2026-12-15T12:00:00.000Z");
const DISPUTE_RESOLVED_AT = new Date("2026-12-16T08:00:00.000Z");

function newClaim(assignmentId: string): NewWarrantyClaim {
  return {
    assignmentId,
    jobId: `job-${assignmentId}`,
    requesterId: "requester-1",
    workerId: "worker-1",
    description: { text: "Leaking again", lang: "en" },
    status: "open",
    raisedAt: RAISED_AT,
  };
}

/** #458 返修单：被指派者固定用另一名 Worker（区别于 Claim 的 worker-1）。 */
function newRepair(
  claimId: string,
  jobId: string,
  fee: number,
): NewWarrantyRepair {
  return {
    claimId,
    jobId,
    workerId: "worker-2",
    fee,
    status: "assigned",
    assignedBy: "operator-1",
    assignedAt: ASSIGNED_AT,
  };
}

/** #1334 质保期 Dispute：按 Claim 记录，raisedBy 固定用 Claim 的 requester。 */
function newDispute(claim: WarrantyClaim): NewWarrantyDispute {
  return {
    claimId: claim.id,
    assignmentId: claim.assignmentId,
    jobId: claim.jobId,
    raisedBy: "requester-1",
    raisedAt: DISPUTE_RAISED_AT,
    statement: { text: "Refused but the tap still leaks", lang: "en" },
    photoRefs: ["photo-dispute-1"],
  };
}

export function warrantyClaimStoreContract(
  name: string,
  make: () => Promise<WarrantyClaimStoreHandle>,
): void {
  describe(name, () => {
    let store: WarrantyClaimStore;
    let handle: WarrantyClaimStoreHandle;

    beforeEach(async () => {
      handle = await make();
      store = handle.store;
      await handle.reset();
    });

    it("insert 分配 id，get 把整条 Claim（含 description 与各时间）原样读回", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      expect(typeof saved.id).toBe("string");
      // insert 不带返修凭证（#2802）：repairPhotoRefs 按默认 [] 存
      expect(saved).toEqual({
        ...newClaim("assignment-1"),
        repairPhotoRefs: [],
        id: saved.id,
      });
      expect(await store.get(saved.id)).toEqual(saved);
    });

    it("未知 id 返回 undefined", async () => {
      expect(await store.get("00000000-0000-4000-8000-000000000000")).toBeUndefined();
    });

    it("超时规则的写入（timedOut + closedAt + timedOutAt，#3319）：timedOutAt 读回一致，后续流转不覆盖它", async () => {
      const claim = await store.insert(newClaim("assignment-1"));
      // 与 warrantyClaimTimeoutRule 的 patch 同形：状态、closedAt、timedOutAt
      // 同笔写入。
      const timedOut = await store.transition(claim.id, ["open"], {
        status: "timedOut",
        closedAt: ASSIGNED_AT,
        timedOutAt: ASSIGNED_AT,
      });
      expect(timedOut?.timedOutAt).toEqual(ASSIGNED_AT);
      expect(await store.get(claim.id)).toMatchObject({
        status: "timedOut",
        closedAt: ASSIGNED_AT,
        timedOutAt: ASSIGNED_AT,
      });
      // 之后的流转（另派返修）不带 timedOutAt：已有值不清掉、不被覆盖。
      await store.assignRepair(
        claim.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(claim.id, "job-assignment-1", 5_000),
        { jobId: "job-assignment-1", limit: 10_000 },
      );
      expect(await store.get(claim.id)).toMatchObject({
        status: "reassigned",
        timedOutAt: ASSIGNED_AT,
      });
    });

    it("非法形状的 id（含 NUL、斜杠、超长串）返回 undefined，不抛错", async () => {
      expect(await store.get("a\0b")).toBeUndefined();
      expect(await store.get("../x")).toBeUndefined();
      expect(await store.get("x".repeat(500))).toBeUndefined();
    });

    it("insert 撞「同一 Assignment 至多一张未结 Claim」时抛错；结了之后可以再建", async () => {
      const first = await store.insert(newClaim("assignment-1"));
      await expect(store.insert(newClaim("assignment-1"))).rejects.toThrow(
        WarrantyClaimAlreadyOpenError,
      );
      // 另一个 Assignment 不受影响
      await expect(store.insert(newClaim("assignment-2"))).resolves.toBeDefined();
      // 结束（closed）后同一 Assignment 可以再建新的
      await store.transition(first.id, ["open"], {
        status: "closed",
        closedAt: RAISED_AT,
      });
      const again = await store.insert(newClaim("assignment-1"));
      expect(again.id).not.toBe(first.id);
    });

    it("reassigned 挡住再发起（#1685）：insert 抛 WarrantyClaimAlreadyOpenError；取消另派（releaseRepair）或确认完成（completeRepair）后可以再建", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const first = await store.insert(newClaim("assignment-1"));
      await store.transition(first.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        first.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(first.id, cap.jobId, 5_000),
        cap,
      );
      // reassigned 也在挡住发起的集合里：再建抛 WarrantyClaimAlreadyOpenError
      await expect(store.insert(newClaim("assignment-1"))).rejects.toThrow(
        WarrantyClaimAlreadyOpenError,
      );

      // 取消另派：Claim 退回 refused，同一 Assignment 可以再建
      const repair = await store.getRepairByClaim(first.id);
      expect(
        await store.releaseRepair(repair!.id, "cancelled", RELEASED_AT, "operator-1"),
      ).toBeDefined();
      const second = await store.insert(newClaim("assignment-1"));
      expect(second.id).not.toBe(first.id);

      // 确认完成路径：另派 → 新 Worker 提交 → Requester 确认（closed）后再建
      await store.transition(second.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        second.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(second.id, cap.jobId, 5_000),
        cap,
      );
      await expect(store.insert(newClaim("assignment-1"))).rejects.toThrow(
        WarrantyClaimAlreadyOpenError,
      );
      const repair2 = await store.getRepairByClaim(second.id);
      await store.submitRepair(repair2!.id, SUBMITTED_AT);
      expect(
        await store.completeRepair(
          second.id,
          { status: "closed", closedAt: COMPLETED_AT },
          [
            {
              at: COMPLETED_AT,
              from: "GUARANTEE",
              to: "PAYABLE:worker-2",
              amount: 5_000,
              jobId: cap.jobId,
              memo: `Warranty repair ${second.id}`,
            },
          ],
        ),
      ).toBeDefined();
      const third = await store.insert(newClaim("assignment-1"));
      expect(third.id).not.toBe(second.id);
    });

    it("assignRepair 遇到同 Assignment 别的挡住发起的 Claim 返回 undefined，状态、返修单与账本都不动（#1685）；别的 Assignment 不受影响", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      // 第一张先到 refused（不挡发起），同一 Assignment 才能再开一张 open
      const target = await store.insert(newClaim("assignment-1"));
      await store.transition(target.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const blocking = await store.insert(newClaim("assignment-1"));
      expect(blocking.status).toBe("open");

      const before = await handle.ledger();
      await expect(
        store.assignRepair(
          target.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(target.id, cap.jobId, 5_000),
          cap,
        ),
      ).resolves.toBeUndefined();
      expect((await store.get(target.id))?.status).toBe("refused");
      expect(await store.getRepairByClaim(target.id)).toBeUndefined();
      expect((await store.get(blocking.id))?.status).toBe("open");
      expect(await handle.ledger()).toEqual(before);

      // 对照：没有别的挡住发起的 Claim 时同样的指派成功
      const other = await store.insert(newClaim("assignment-2"));
      await store.transition(other.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      expect(
        (
          await store.assignRepair(
            other.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(other.id, "job-assignment-2", 5_000),
            { jobId: "job-assignment-2", limit: 10_000 },
          )
        )?.status,
      ).toBe("reassigned");
    });

    it("transition：前置状态满足时更新状态与时间戳，其余字段不变", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      const respondedAt = new Date(RAISED_AT.getTime() + 3_600_000);
      const next = await store.transition(saved.id, ["open"], {
        status: "accepted",
        respondedAt,
      });
      expect(next?.status).toBe("accepted");
      expect(next?.respondedAt).toEqual(respondedAt);
      expect(next?.repairSubmittedAt).toBeUndefined();
      expect(next?.raisedAt).toEqual(RAISED_AT);
      expect(await store.get(saved.id)).toEqual(next);
    });

    it("transition：当前状态不在前置条件里时返回 undefined 且不改动", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      // open 不在 ["accepted"] 里
      expect(
        await store.transition(saved.id, ["accepted"], {
          status: "repairSubmitted",
          repairSubmittedAt: RAISED_AT,
        }),
      ).toBeUndefined();
      // 未被改动
      expect((await store.get(saved.id))?.status).toBe("open");
    });

    it("transition：id 不存在返回 undefined", async () => {
      expect(
        await store.transition("00000000-0000-4000-8000-000000000000", ["open"], {
          status: "refused",
          respondedAt: RAISED_AT,
        }),
      ).toBeUndefined();
    });

    it("transitionWithEntries：前置状态满足时改状态并原子追加账本条目", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const before = await handle.ledger();

      const entries: NewLedgerEntry[] = [
        {
          at: RAISED_AT,
          from: "GUARANTEE",
          to: "REQUESTER:requester-1",
          amount: 5_000,
          jobId: "job-assignment-1",
          memo: `Guarantee ${saved.id}`,
        },
        {
          at: RAISED_AT,
          from: "RECOVERY:worker-1",
          to: "GUARANTEE",
          amount: 5_000,
          jobId: "job-assignment-1",
          memo: `Recovery ${saved.id}`,
        },
      ];
      const next = await store.transitionWithEntries(
        saved.id,
        ["refused", "timedOut"],
        { status: "guaranteed", guaranteedBy: "operator-1" },
        entries,
      );

      expect(next?.status).toBe("guaranteed");
      // 执行 Operator 落在 Claim 上（R5-19），不进 memo；读回一致。
      expect(next?.guaranteedBy).toBe("operator-1");
      expect(entries.some((entry) => entry.memo.includes("operator-1"))).toBe(
        false,
      );
      expect(await store.get(saved.id)).toEqual(next);
      const after = await handle.ledger();
      expect(after.slice(before.length)).toEqual([
        expect.objectContaining(entries[0]!),
        expect.objectContaining(entries[1]!),
      ]);
    });

    it("历史 guaranteed Claim（#1984 删掉 guaranteeWarrantyClaim 之前直接退款留下的，transitionWithEntries 造、带两条账）读回状态、时间与账本都不变", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const before = await handle.ledger();
      const guaranteed = await store.transitionWithEntries(
        saved.id,
        ["refused", "timedOut"],
        { status: "guaranteed" },
        [
          {
            at: RAISED_AT,
            from: "GUARANTEE",
            to: "REQUESTER:requester-1",
            amount: 8_000,
            jobId: "job-assignment-1",
            memo: `Guarantee ${saved.id}`,
          },
          {
            at: RAISED_AT,
            from: "RECOVERY:worker-1",
            to: "GUARANTEE",
            amount: 8_000,
            jobId: "job-assignment-1",
            memo: `Recovery ${saved.id}`,
          },
        ],
      );
      expect(guaranteed?.status).toBe("guaranteed");

      // 各读法读回的都是同一张 guaranteed Claim，字段与写入时一致。
      const read = await store.get(saved.id);
      expect(read).toEqual(guaranteed);
      expect(read?.status).toBe("guaranteed");
      // 流转没带 guaranteedBy（列加入前的存量写法）读回不带该键：NULL 不回填
      expect(read?.guaranteedBy).toBeUndefined();
      expect(read?.respondedAt).toEqual(RAISED_AT);
      expect(read?.raisedAt).toEqual(RAISED_AT);
      expect(await store.listByAssignment("assignment-1")).toEqual([guaranteed]);
      expect(await store.listByStatuses(["guaranteed"])).toEqual([guaranteed]);
      // 新增的账恰好这两条，方向、金额、所属 Job 完整比对（金额只存在账本里）。
      const ledger = await handle.ledger();
      expect(
        ledger.slice(before.length).map(({ from, to, amount, jobId, memo }) => ({
          from,
          to,
          amount,
          jobId,
          memo,
        })),
      ).toEqual([
        {
          from: "GUARANTEE",
          to: "REQUESTER:requester-1",
          amount: 8_000,
          jobId: "job-assignment-1",
          memo: `Guarantee ${saved.id}`,
        },
        {
          from: "RECOVERY:worker-1",
          to: "GUARANTEE",
          amount: 8_000,
          jobId: "job-assignment-1",
          memo: `Recovery ${saved.id}`,
        },
      ]);
      // 已结案：不能再走 Guarantee 或返修，账本不再增加。
      expect(
        await store.transitionWithEntries(
          saved.id,
          ["refused", "timedOut"],
          { status: "guaranteed" },
          [],
        ),
      ).toBeUndefined();
      expect(await handle.ledger()).toEqual(ledger);
      expect((await store.get(saved.id))?.status).toBe("guaranteed");
    });

    it("transitionWithEntries：前置状态不满足时返回 undefined，状态与账本都不动", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      const before = await handle.ledger();

      expect(
        await store.transitionWithEntries(
          saved.id,
          ["refused", "timedOut"],
          { status: "guaranteed" },
          [
            {
              at: RAISED_AT,
              from: "GUARANTEE",
              to: "REQUESTER:requester-1",
              amount: 5_000,
              memo: `Guarantee ${saved.id}`,
            },
          ],
        ),
      ).toBeUndefined();

      expect((await store.get(saved.id))?.status).toBe("open");
      expect(await handle.ledger()).toEqual(before);
    });

    it("transitionWithEntries 带 cap（#421）：同一 Job 两张 Claim 累计超过 limit 时抛 GuaranteeAmountError，状态与账本都不动；剩余额度内成功", async () => {
      const first = await store.insert(newClaim("assignment-1"));
      await store.transition(first.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const cap: GuaranteeCap = {
        jobId: "job-assignment-1",
        limit: 10_000,
      };
      const payoutOf = (claimId: string, amount: number): NewLedgerEntry[] => [
        {
          at: RAISED_AT,
          from: "GUARANTEE",
          to: "REQUESTER:requester-1",
          amount,
          jobId: cap.jobId,
          memo: `Guarantee ${claimId}`,
        },
        {
          at: RAISED_AT,
          from: "RECOVERY:worker-1",
          to: "GUARANTEE",
          amount,
          jobId: cap.jobId,
          memo: `Recovery ${claimId}`,
        },
      ];

      // 第一张赔 60.00
      const guaranteed = await store.transitionWithEntries(
        first.id,
        ["refused", "timedOut"],
        { status: "guaranteed" },
        payoutOf(first.id, 6_000),
        cap,
      );
      expect(guaranteed?.status).toBe("guaranteed");

      // guaranteed 不算未结：同一 Assignment 可以再开第二张
      const second = await store.insert(newClaim("assignment-1"));
      await store.transition(second.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });

      // 剩余额度 40.00：赔 50.00 超过累计上限，抛错且不留任何写入
      const before = await handle.ledger();
      await expect(
        store.transitionWithEntries(
          second.id,
          ["refused", "timedOut"],
          { status: "guaranteed" },
          payoutOf(second.id, 5_000),
          cap,
        ),
      ).rejects.toThrow(GuaranteeAmountError);
      expect((await store.get(second.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(before);

      // 剩余额度内成功：恰好用满上限
      const secondGuaranteed = await store.transitionWithEntries(
        second.id,
        ["refused", "timedOut"],
        { status: "guaranteed" },
        payoutOf(second.id, 4_000),
        cap,
      );
      expect(secondGuaranteed?.status).toBe("guaranteed");
    });

    it("transitionWithEntries 带 cap：状态不符且金额会超上限时返回 undefined（不抛 GuaranteeAmountError），状态与账本都不动", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const payout = (amount: number): NewLedgerEntry[] => [
        {
          at: RAISED_AT,
          from: "GUARANTEE",
          to: "REQUESTER:requester-1",
          amount,
          jobId: cap.jobId,
          memo: `Guarantee ${saved.id}`,
        },
      ];

      // 先赔 80.00（上限 100.00），Claim 变为 guaranteed
      expect(
        (
          await store.transitionWithEntries(
            saved.id,
            ["refused", "timedOut"],
            { status: "guaranteed" },
            payout(8_000),
            cap,
          )
        )?.status,
      ).toBe("guaranteed");

      // 同一张 Claim 再赔 80.00：状态已不符，且 80 + 80 超上限——
      // 状态检查优先，返回 undefined，core 据此转 WarrantyClaimStateError
      const before = await handle.ledger();
      expect(
        await store.transitionWithEntries(
          saved.id,
          ["refused", "timedOut"],
          { status: "guaranteed" },
          payout(8_000),
          cap,
        ),
      ).toBeUndefined();
      expect((await store.get(saved.id))?.status).toBe("guaranteed");
      expect(await handle.ledger()).toEqual(before);
    });

    it("assignRepair（#458）：前置状态满足时 Claim 变 reassigned、落一张 assigned 返修单（getRepairByClaim 读回），不写账本", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const before = await handle.ledger();

      const next = await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, "job-assignment-1", 5_000),
        { jobId: "job-assignment-1", limit: 10_000 },
      );

      expect(next?.status).toBe("reassigned");
      expect(await store.get(saved.id)).toEqual(next);
      const repair = await store.getRepairByClaim(saved.id);
      expect(typeof repair?.id).toBe("string");
      expect(repair).toEqual({
        ...newRepair(saved.id, "job-assignment-1", 5_000),
        id: repair?.id,
      });
      // 没有返修单的 Claim 读回 undefined
      const other = await store.insert(newClaim("assignment-2"));
      expect(await store.getRepairByClaim(other.id)).toBeUndefined();
      // 指派只占额度、不记账（#332 决定 4A：返修费 4b 确认后才入账）
      expect(await handle.ledger()).toEqual(before);
    });

    it("assignRepair：前置状态不满足或 id 不存在返回 undefined，状态与返修单都不动", async () => {
      const saved = await store.insert(newClaim("assignment-1"));

      // open 不在 ["refused", "timedOut"] 里
      expect(
        await store.assignRepair(
          saved.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(saved.id, "job-assignment-1", 5_000),
          { jobId: "job-assignment-1", limit: 10_000 },
        ),
      ).toBeUndefined();
      expect((await store.get(saved.id))?.status).toBe("open");
      expect(await store.getRepairByClaim(saved.id)).toBeUndefined();

      // id 不存在
      expect(
        await store.assignRepair(
          "00000000-0000-4000-8000-000000000000",
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair("00000000-0000-4000-8000-000000000000", "job-x", 5_000),
          { jobId: "job-x", limit: 10_000 },
        ),
      ).toBeUndefined();
    });

    it("assignRepair：已赔 / 已出资 + 进行中返修占用 + 本次返修费超过 limit 时抛 GuaranteeAmountError，状态与返修单都不动；剩余额度内成功", async () => {
      // 第一张 Claim：guarantee 赔 40.00（占用来自账本）
      const first = await store.insert(newClaim("assignment-1"));
      await store.transition(first.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const payoutOf = (claimId: string, amount: number): NewLedgerEntry[] => [
        {
          at: RAISED_AT,
          from: "GUARANTEE",
          to: "REQUESTER:requester-1",
          amount,
          jobId: cap.jobId,
          memo: `Guarantee ${claimId}`,
        },
        {
          at: RAISED_AT,
          from: "RECOVERY:worker-1",
          to: "GUARANTEE",
          amount,
          jobId: cap.jobId,
          memo: `Recovery ${claimId}`,
        },
      ];
      expect(
        (
          await store.transitionWithEntries(
            first.id,
            ["refused", "timedOut"],
            { status: "guaranteed" },
            payoutOf(first.id, 4_000),
            cap,
          )
        )?.status,
      ).toBe("guaranteed");

      // 第二张 Claim（guaranteed 不算未结，同一 Assignment 能再开）：
      // 已赔 40.00，再指派返修 70.00 超上限，抛错且不留任何写入
      const second = await store.insert(newClaim("assignment-1"));
      await store.transition(second.id, ["open"], {
        status: "timedOut",
        closedAt: RAISED_AT,
      });
      // 超额抛错时剩余额度随错误带出（#3444）：已赔 40.00、无进行中
      // 返修占用，剩余 100.00 − 40.00 = 60.00
      const overCap = await store
        .assignRepair(
          second.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(second.id, cap.jobId, 7_000),
          cap,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(overCap).toBeInstanceOf(GuaranteeAmountError);
      expect((overCap as GuaranteeAmountError).remainingCents).toBe(6_000);
      expect((await store.get(second.id))?.status).toBe("timedOut");
      expect(await store.getRepairByClaim(second.id)).toBeUndefined();

      // 第三张：先指派一张占 30.00（占用来自进行中返修单），再对它指派
      // 40.00 会超（40 已赔 + 30 占用 + 40 > 100），剩余额度内 30.00 成功
      const third = await store.insert(newClaim("assignment-1"));
      await store.transition(third.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      expect(
        (
          await store.assignRepair(
            third.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(third.id, cap.jobId, 3_000),
            cap,
          )
        )?.status,
      ).toBe("reassigned");
      // third 还在 reassigned（挡住发起，#1685）：fourth 换到别的
      // Assignment 上开，额度按 jobId（cap.jobId）跨 Assignment 累计
      const fourth = await store.insert({
        ...newClaim("assignment-2"),
        jobId: cap.jobId,
      });
      await store.transition(fourth.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      // 已赔 40.00 + 进行中返修占用 30.00：剩余 100.00 − 70.00 = 30.00
      //（#3444：占用算上进行中返修费，不算本次要派的 40.00）
      const fourthOverCap = await store
        .assignRepair(
          fourth.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(fourth.id, cap.jobId, 4_000),
          cap,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(fourthOverCap).toBeInstanceOf(GuaranteeAmountError);
      expect((fourthOverCap as GuaranteeAmountError).remainingCents).toBe(
        3_000,
      );
      // 边界：比剩余额度多 1 分（30.01）照样拒，带出的剩余仍是 30.00
      const oneCentOver = await store
        .assignRepair(
          fourth.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(fourth.id, cap.jobId, 3_001),
          cap,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(oneCentOver).toBeInstanceOf(GuaranteeAmountError);
      expect((oneCentOver as GuaranteeAmountError).remainingCents).toBe(3_000);
      expect(await store.getRepairByClaim(fourth.id)).toBeUndefined();
      // 恰等于剩余额度（30.00）可指派
      expect(
        (
          await store.assignRepair(
            fourth.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(fourth.id, cap.jobId, 3_000),
            cap,
          )
        )?.status,
      ).toBe("reassigned");

      // #3448：fee 本身超过 limit 且占用为 0（fresh job 没有任何已赔 /
      // 进行中占用）时也走这里拒绝，剩余额度 = limit（core 不再按单
      // Job 上限提前拦截，超上限交给 store 的累计超额分支）
      const fifth = await store.insert(newClaim("assignment-3"));
      await store.transition(fifth.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const farOver = await store
        .assignRepair(
          fifth.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(fifth.id, "job-assignment-3", 12_000),
          { jobId: "job-assignment-3", limit: 10_000 },
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(farOver).toBeInstanceOf(GuaranteeAmountError);
      expect((farOver as GuaranteeAmountError).remainingCents).toBe(10_000);
      expect((await store.get(fifth.id))?.status).toBe("refused");
      expect(await store.getRepairByClaim(fifth.id)).toBeUndefined();
    });

    it("平台已出资返修费（GUARANTEE → PAYABLE:*，4b 完成返修时写）计入累计上限：assignRepair 与 transitionWithEntries 都受它约束", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      // 第一张 Claim：模拟 4b 返修完成时平台出资 60.00 给返修 Worker
      const first = await store.insert(newClaim("assignment-1"));
      await store.transition(first.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      expect(
        (
          await store.transitionWithEntries(
            first.id,
            ["refused"],
            { status: "guaranteed" },
            [
              {
                at: RAISED_AT,
                from: "GUARANTEE",
                to: "PAYABLE:worker-2",
                amount: 6_000,
                jobId: cap.jobId,
                memo: `Warranty repair ${first.id}`,
              },
            ],
          )
        )?.status,
      ).toBe("guaranteed");

      // 第二张：已出资 60.00，再指派 50.00 超上限；Guarantee 退款 50.00 同样超
      const second = await store.insert(newClaim("assignment-1"));
      await store.transition(second.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const before = await handle.ledger();
      await expect(
        store.assignRepair(
          second.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(second.id, cap.jobId, 5_000),
          cap,
        ),
      ).rejects.toThrow(GuaranteeAmountError);
      await expect(
        store.transitionWithEntries(
          second.id,
          ["refused", "timedOut"],
          { status: "guaranteed" },
          [
            {
              at: RAISED_AT,
              from: "GUARANTEE",
              to: "REQUESTER:requester-1",
              amount: 5_000,
              jobId: cap.jobId,
              memo: `Guarantee ${second.id}`,
            },
          ],
          cap,
        ),
      ).rejects.toThrow(GuaranteeAmountError);
      expect((await store.get(second.id))?.status).toBe("refused");
      expect(await store.getRepairByClaim(second.id)).toBeUndefined();
      expect(await handle.ledger()).toEqual(before);

      // 剩余额度 40.00 内指派成功
      expect(
        (
          await store.assignRepair(
            second.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(second.id, cap.jobId, 4_000),
            cap,
          )
        )?.status,
      ).toBe("reassigned");
    });

    it("assignRepair 与 transitionWithEntries 互相占用（#458 AC3）：先指派的返修费计入累计上限，之后 Guarantee 退款超上限抛错、剩余额度内成功", async () => {
      // 第一张 Claim 指派返修占 60.00（不记账）
      const first = await store.insert(newClaim("assignment-1"));
      await store.transition(first.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      expect(
        (
          await store.assignRepair(
            first.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(first.id, cap.jobId, 6_000),
            cap,
          )
        )?.status,
      ).toBe("reassigned");

      // 第二张 Claim（first 还在 reassigned 挡住发起，#1685：换到别的
      // Assignment 上开，额度按 jobId 跨 Assignment 累计）退款：
      // 60 占用 + 50 赔付 > 100 上限，抛错且状态、账本都不动
      const second = await store.insert({
        ...newClaim("assignment-2"),
        jobId: cap.jobId,
      });
      await store.transition(second.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const before = await handle.ledger();
      await expect(
        store.transitionWithEntries(
          second.id,
          ["refused", "timedOut"],
          { status: "guaranteed" },
          [
            {
              at: RAISED_AT,
              from: "GUARANTEE",
              to: "REQUESTER:requester-1",
              amount: 5_000,
              jobId: cap.jobId,
              memo: `Guarantee ${second.id}`,
            },
          ],
          cap,
        ),
      ).rejects.toThrow(GuaranteeAmountError);
      expect((await store.get(second.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(before);

      // 剩余额度内（40.00）成功：恰好用满 60 + 40 = 100
      expect(
        (
          await store.transitionWithEntries(
            second.id,
            ["refused", "timedOut"],
            { status: "guaranteed" },
            [
              {
                at: RAISED_AT,
                from: "GUARANTEE",
                to: "REQUESTER:requester-1",
                amount: 4_000,
                jobId: cap.jobId,
                memo: `Guarantee ${second.id}`,
              },
            ],
            cap,
          )
        )?.status,
      ).toBe("guaranteed");
    });

    it("submitRepair（#459）：前置状态满足时返修单 assigned → submitted 并写 submittedAt，其余字段不变", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, "job-assignment-1", 5_000),
        { jobId: "job-assignment-1", limit: 10_000 },
      );
      const repair = await store.getRepairByClaim(saved.id);
      expect(repair).toBeDefined();

      const submitted = await store.submitRepair(repair!.id, SUBMITTED_AT);

      expect(submitted).toEqual({
        ...repair,
        status: "submitted",
        submittedAt: SUBMITTED_AT,
      });
      expect(await store.getRepairByClaim(saved.id)).toEqual(submitted);
    });

    it("submitRepair：前置状态不满足（已 submitted）或 id 不存在返回 undefined，不改动", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, "job-assignment-1", 5_000),
        { jobId: "job-assignment-1", limit: 10_000 },
      );
      const repair = await store.getRepairByClaim(saved.id);
      expect(await store.submitRepair(repair!.id, SUBMITTED_AT)).toBeDefined();

      // 已 submitted：再提交返回 undefined
      expect(await store.submitRepair(repair!.id, SUBMITTED_AT)).toBeUndefined();
      expect((await store.getRepairByClaim(saved.id))?.status).toBe("submitted");
      // id 不存在
      expect(
        await store.submitRepair(
          "00000000-0000-4000-8000-000000000000",
          SUBMITTED_AT,
        ),
      ).toBeUndefined();
    });

    it("completeRepair（#459）：前置状态满足时 Claim reassigned → closed、返修单 submitted → completed（completedAt = closedAt），同一事务原子追加两条分录", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, "job-assignment-1", 5_000),
        { jobId: "job-assignment-1", limit: 10_000 },
      );
      const repair = await store.getRepairByClaim(saved.id);
      await store.submitRepair(repair!.id, SUBMITTED_AT);
      const before = await handle.ledger();

      const entries: NewLedgerEntry[] = [
        {
          at: COMPLETED_AT,
          from: "GUARANTEE",
          to: "PAYABLE:worker-2",
          amount: 5_000,
          jobId: "job-assignment-1",
          memo: `Warranty repair ${saved.id}`,
        },
        {
          at: COMPLETED_AT,
          from: "RECOVERY:worker-1",
          to: "GUARANTEE",
          amount: 5_000,
          jobId: "job-assignment-1",
          memo: `Recovery ${saved.id}`,
        },
      ];
      const closed = await store.completeRepair(
        saved.id,
        { status: "closed", closedAt: COMPLETED_AT },
        entries,
      );

      expect(closed?.status).toBe("closed");
      expect(closed?.closedAt).toEqual(COMPLETED_AT);
      expect(await store.get(saved.id)).toEqual(closed);
      expect(await store.getRepairByClaim(saved.id)).toEqual({
        ...repair,
        status: "completed",
        submittedAt: SUBMITTED_AT,
        completedAt: COMPLETED_AT,
      });
      const after = await handle.ledger();
      expect(after.slice(before.length)).toEqual([
        expect.objectContaining(entries[0]!),
        expect.objectContaining(entries[1]!),
      ]);
    });

    it("completeRepair：返修单未提交（仍 assigned）时返回 undefined，Claim、返修单与账本都不动", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, "job-assignment-1", 5_000),
        { jobId: "job-assignment-1", limit: 10_000 },
      );
      const before = await handle.ledger();

      expect(
        await store.completeRepair(saved.id, { status: "closed", closedAt: COMPLETED_AT }, [
          {
            at: COMPLETED_AT,
            from: "GUARANTEE",
            to: "PAYABLE:worker-2",
            amount: 5_000,
            jobId: "job-assignment-1",
            memo: `Warranty repair ${saved.id}`,
          },
        ]),
      ).toBeUndefined();

      expect((await store.get(saved.id))?.status).toBe("reassigned");
      const repair = await store.getRepairByClaim(saved.id);
      expect(repair?.status).toBe("assigned");
      expect(repair?.completedAt).toBeUndefined();
      expect(await handle.ledger()).toEqual(before);
    });

    it("completeRepair：Claim 不在 reassigned 或 id 不存在返回 undefined，什么都不动", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      // Claim 还在 open（也没指派返修单）
      const before = await handle.ledger();
      expect(
        await store.completeRepair(saved.id, { status: "closed", closedAt: COMPLETED_AT }, []),
      ).toBeUndefined();
      expect((await store.get(saved.id))?.status).toBe("open");
      // id 不存在
      expect(
        await store.completeRepair(
          "00000000-0000-4000-8000-000000000000",
          { status: "closed", closedAt: COMPLETED_AT },
          [],
        ),
      ).toBeUndefined();
      expect(await handle.ledger()).toEqual(before);
    });

    it("completed 的返修单不再计入进行中占用（#459）：确认后返修费只算已出资一次，同一 Job 剩余额度内还能再指派", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      // 第一张 Claim：指派 60.00 → 提交 → 确认（写入 GUARANTEE →
      // PAYABLE:worker-2 的出资账，返修单 completed）
      const first = await store.insert(newClaim("assignment-1"));
      await store.transition(first.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        first.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(first.id, cap.jobId, 6_000),
        cap,
      );
      const repair = await store.getRepairByClaim(first.id);
      await store.submitRepair(repair!.id, SUBMITTED_AT);
      expect(
        await store.completeRepair(
          first.id,
          { status: "closed", closedAt: COMPLETED_AT },
          [
            {
              at: COMPLETED_AT,
              from: "GUARANTEE",
              to: "PAYABLE:worker-2",
              amount: 6_000,
              jobId: cap.jobId,
              memo: `Warranty repair ${first.id}`,
            },
          ],
        ),
      ).toBeDefined();

      // 第二张 Claim：已出资 60.00（账本）+ 进行中占用 0（返修单已
      // completed，不重复计 60.00）→ 再指派 50.00 超上限、40.00 成功
      const second = await store.insert(newClaim("assignment-1"));
      await store.transition(second.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await expect(
        store.assignRepair(
          second.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(second.id, cap.jobId, 5_000),
          cap,
        ),
      ).rejects.toThrow(GuaranteeAmountError);
      expect(
        (
          await store.assignRepair(
            second.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(second.id, cap.jobId, 4_000),
            cap,
          )
        )?.status,
      ).toBe("reassigned");
    });

    it("releaseRepair（#758）：前置满足时返修单 assigned → to（写 endedAt）、Claim reassigned 退回指派前状态（closedAt 为空退 refused、有值退 timedOut 且不覆盖），其余字段不动、不记账", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, cap.jobId, 5_000),
        cap,
      );
      const repair = await store.getRepairByClaim(saved.id);
      const before = await handle.ledger();

      const timedOut = await store.releaseRepair(
        repair!.id,
        "timedOut",
        RELEASED_AT,
      );

      expect(timedOut).toEqual({
        ...repair,
        status: "timedOut",
        endedAt: RELEASED_AT,
      });
      expect(await store.getRepairByClaim(saved.id)).toEqual(timedOut);
      // 指派前是 refused（closedAt 为空）：退回 refused、仍不写 closedAt
      const claim = await store.get(saved.id);
      expect(claim?.status).toBe("refused");
      expect(claim?.closedAt).toBeUndefined();
      expect(claim?.respondedAt).toEqual(RAISED_AT);
      expect(await handle.ledger()).toEqual(before);

      // 指派前 timedOut（closedAt 有值）的 Claim：退回 timedOut、保留原时刻
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, cap.jobId, 5_000),
        cap,
      );
      const second = await store.getRepairByClaim(saved.id);
      const cancelled = await store.releaseRepair(
        second!.id,
        "cancelled",
        RELEASED_AT,
      );
      expect(cancelled?.status).toBe("cancelled");
      expect(cancelled?.endedAt).toEqual(RELEASED_AT);
      expect((await store.get(saved.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(before);
    });

    it("releaseRepair（#884）：cancelled 传取消人时返修单记录 cancelledBy（返回值与读回一致），再派新单后旧单保留取消人", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, cap.jobId, 5_000),
        cap,
      );
      const repair = await store.getRepairByClaim(saved.id);

      const cancelled = await store.releaseRepair(
        repair!.id,
        "cancelled",
        RELEASED_AT,
        "operator-finance-1",
      );

      expect(cancelled).toEqual({
        ...repair,
        status: "cancelled",
        endedAt: RELEASED_AT,
        cancelledBy: "operator-finance-1",
      });
      expect(await store.getRepairByClaim(saved.id)).toEqual(cancelled);

      // 同一 Claim 再派：新单没有取消人，旧单（cancelled）保留取消人
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, cap.jobId, 5_000),
        cap,
      );
      expect(
        (await store.getRepairByClaim(saved.id))?.cancelledBy,
      ).toBeUndefined();
      const oldOnes = await store.listRepairsByStatuses(["cancelled"]);
      expect(oldOnes.map((one) => one.cancelledBy)).toEqual([
        "operator-finance-1",
      ]);
    });

    it("releaseRepair（#884）：timedOut 即使传了取消人也不写 cancelledBy", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, cap.jobId, 5_000),
        cap,
      );
      const repair = await store.getRepairByClaim(saved.id);

      const timedOut = await store.releaseRepair(
        repair!.id,
        "timedOut",
        RELEASED_AT,
        // 超时不是人操作的：即便调用方传了取消人也必须忽略
        "operator-finance-1",
      );

      expect(timedOut).toEqual({
        ...repair,
        status: "timedOut",
        endedAt: RELEASED_AT,
      });
      // 键本身不能出现（null / undefined 都会污染 toEqual 之外的可观测形状）
      expect(Object.hasOwn(timedOut!, "cancelledBy")).toBe(false);
      expect(await store.getRepairByClaim(saved.id)).toEqual(timedOut);
    });

    it("releaseRepair：指派前 timedOut 的 Claim 退回 timedOut，closedAt 保留原超时时刻", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "timedOut",
        closedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, cap.jobId, 5_000),
        cap,
      );
      const repair = await store.getRepairByClaim(saved.id);

      await store.releaseRepair(repair!.id, "timedOut", RELEASED_AT);

      const claim = await store.get(saved.id);
      expect(claim?.status).toBe("timedOut");
      expect(claim?.closedAt).toEqual(RAISED_AT);
    });

    it("releaseRepair：前置不满足（返修单已 submitted / 已结束、Claim 不在 reassigned、id 不存在或非法）返回 undefined，什么都不动", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, cap.jobId, 5_000),
        cap,
      );
      const repair = await store.getRepairByClaim(saved.id);

      // 返修单已 submitted：不释放（等的是 Requester 确认）
      await store.submitRepair(repair!.id, SUBMITTED_AT);
      expect(
        await store.releaseRepair(repair!.id, "timedOut", RELEASED_AT),
      ).toBeUndefined();
      expect((await store.getRepairByClaim(saved.id))?.status).toBe("submitted");
      expect((await store.get(saved.id))?.status).toBe("reassigned");

      // 返修单 assigned、但 Claim 不在 reassigned（并发退回）：不释放
      const other = await store.insert(newClaim("assignment-2"));
      await store.transition(other.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        other.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(other.id, "job-assignment-2", 5_000),
        { jobId: "job-assignment-2", limit: 10_000 },
      );
      const otherRepair = await store.getRepairByClaim(other.id);
      await store.transition(other.id, ["reassigned"], { status: "refused" });
      expect(
        await store.releaseRepair(otherRepair!.id, "cancelled", RELEASED_AT),
      ).toBeUndefined();
      expect((await store.getRepairByClaim(other.id))?.status).toBe("assigned");
      expect((await store.get(other.id))?.status).toBe("refused");

      // id 不存在或非法形状
      expect(
        await store.releaseRepair(
          "00000000-0000-4000-8000-000000000000",
          "timedOut",
          RELEASED_AT,
        ),
      ).toBeUndefined();
      expect(
        await store.releaseRepair("a\0b", "timedOut", RELEASED_AT),
      ).toBeUndefined();
    });

    it("released 的返修单不再计入进行中占用（#758）：释放后返修费不再占额度，同一 Claim 在原额度内再派成功、getRepairByClaim 读回最新一张", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, cap.jobId, 6_000),
        cap,
      );
      const first = await store.getRepairByClaim(saved.id);
      expect(
        await store.releaseRepair(first!.id, "timedOut", RELEASED_AT),
      ).toBeDefined();

      // 已赔 0 + 占用 0（旧单已释放）：再派 90.00 在 100.00 上限内成功；
      // 若释放没把占用拿掉（6_000 + 9_000 > 10_000）会抛 GuaranteeAmountError
      expect(
        (
          await store.assignRepair(
            saved.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(saved.id, cap.jobId, 9_000),
            cap,
          )
        )?.status,
      ).toBe("reassigned");

      // 读回的是最新一张（第二张），不是已超时的旧单
      const second = await store.getRepairByClaim(saved.id);
      expect(second?.status).toBe("assigned");
      expect(second?.id).not.toBe(first?.id);
      expect((await store.get(saved.id))?.status).toBe("reassigned");
    });

    it("listRepairsByStatuses：只列所给状态，按指派顺序返回", async () => {
      const seed = async (assignmentId: string, fee: number) => {
        const claim = await store.insert(newClaim(assignmentId));
        await store.transition(claim.id, ["open"], {
          status: "refused",
          respondedAt: RAISED_AT,
        });
        await store.assignRepair(
          claim.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(claim.id, `job-${assignmentId}`, fee),
          { jobId: `job-${assignmentId}`, limit: 10_000 },
        );
        return store.getRepairByClaim(claim.id);
      };
      const assigned = await seed("assignment-1", 1_000);
      const submitted = await seed("assignment-2", 2_000);
      await store.submitRepair(submitted!.id, SUBMITTED_AT);
      const timedOut = await seed("assignment-3", 3_000);
      await store.releaseRepair(timedOut!.id, "timedOut", RELEASED_AT);

      expect(
        (await store.listRepairsByStatuses(["assigned"])).map((r) => r.id),
      ).toEqual([assigned!.id]);
      expect(
        (await store.listRepairsByStatuses(["submitted"])).map((r) => r.id),
      ).toEqual([submitted!.id]);
      expect(
        (await store.listRepairsByStatuses(["timedOut"])).map((r) => r.id),
      ).toEqual([timedOut!.id]);
      expect(
        (await store.listRepairsByStatuses(["assigned", "submitted"])).map(
          (r) => r.id,
        ),
      ).toEqual([assigned!.id, submitted!.id]);
      expect(await store.listRepairsByStatuses(["cancelled"])).toEqual([]);
      expect(await store.listRepairsByStatuses([])).toEqual([]);
    });

    it("listRepairsByClaims（#3668）：先另派、取消、再另派返回两条，按 assignedAt 升序，旧单不丢", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, cap.jobId, 6_000),
        cap,
      );
      const first = await store.getRepairByClaim(saved.id);
      const cancelled = await store.releaseRepair(
        first!.id,
        "cancelled",
        RELEASED_AT,
        "operator-1",
      );
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        { ...newRepair(saved.id, cap.jobId, 3_000), assignedAt: REASSIGNED_AT },
        cap,
      );
      const second = await store.getRepairByClaim(saved.id);

      const repairs = await store.listRepairsByClaims([saved.id]);
      expect(repairs.map((r) => r.id)).toEqual([first!.id, second!.id]);
      // 升序：第一张的 assignedAt 早于第二张
      expect(repairs[0]!.assignedAt.getTime()).toBeLessThan(
        repairs[1]!.assignedAt.getTime(),
      );
      // 含已取消的旧单（连同取消人），第二张仍是 assigned
      expect(repairs[0]).toEqual(cancelled);
      expect(repairs[0]!.status).toBe("cancelled");
      expect(repairs[1]!.status).toBe("assigned");
    });

    it("listRepairsByClaims（#3668）：只返回所传 Claim 的返修单，多张都传时按 assignedAt 升序合并（不按写入顺序），同刻按写入顺序", async () => {
      const seed = async (assignmentId: string, assignedAt: Date) => {
        const claim = await store.insert(newClaim(assignmentId));
        await store.transition(claim.id, ["open"], {
          status: "refused",
          respondedAt: RAISED_AT,
        });
        await store.assignRepair(
          claim.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          { ...newRepair(claim.id, `job-${assignmentId}`, 1_000), assignedAt },
          { jobId: `job-${assignmentId}`, limit: 10_000 },
        );
        return claim;
      };
      // 写入顺序 one → two → three，但 one 的 assignedAt 最晚；
      // two 与 three 同刻，按写入顺序 two 在前（锁住同刻次序 seq）。
      const one = await seed("assignment-1", REASSIGNED_AT);
      const two = await seed("assignment-2", ASSIGNED_AT);
      const three = await seed("assignment-3", ASSIGNED_AT);
      const repairOne = await store.getRepairByClaim(one.id);
      const repairTwo = await store.getRepairByClaim(two.id);
      const repairThree = await store.getRepairByClaim(three.id);

      expect(
        (await store.listRepairsByClaims([one.id])).map((r) => r.id),
      ).toEqual([repairOne!.id]);
      // 与写入顺序相反：assignedAt 早的 two 在前，晚的 one 在后
      expect(
        (await store.listRepairsByClaims([one.id, two.id])).map((r) => r.id),
      ).toEqual([repairTwo!.id, repairOne!.id]);
      // 同刻的 two、three 按写入顺序，one 最后
      expect(
        (await store.listRepairsByClaims([three.id, one.id, two.id])).map(
          (r) => r.id,
        ),
      ).toEqual([repairTwo!.id, repairThree!.id, repairOne!.id]);
    });

    it("listRepairsByClaims（#3668）：空数组返回 []，混入非法 id 不抛错、只按合法 id 查", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, "job-assignment-1", 1_000),
        { jobId: "job-assignment-1", limit: 10_000 },
      );
      const repair = await store.getRepairByClaim(saved.id);

      expect(await store.listRepairsByClaims([])).toEqual([]);
      expect(
        (
          await store.listRepairsByClaims([
            "not-a-uuid",
            // 含 NUL 的串直接交给 PG 会抛编码错误：锁住 isPlausibleId 过滤
            "bad\u0000id",
            saved.id,
          ])
        ).map((r) => r.id),
      ).toEqual([repair!.id]);
      // 形状合法但不存在（或属于别的 Claim）的 id 查不到东西
      expect(
        await store.listRepairsByClaims([
          "00000000-0000-4000-8000-000000000000",
        ]),
      ).toEqual([]);
    });

    /** 造一张走完 #459 流程的 completed 返修单（#759 升级规则的对象）。 */
    async function seedCompletedRepair(assignmentId: string, fee: number) {
      const claim = await store.insert(newClaim(assignmentId));
      await store.transition(claim.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        claim.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(claim.id, `job-${assignmentId}`, fee),
        { jobId: `job-${assignmentId}`, limit: 10_000 },
      );
      const repair = await store.getRepairByClaim(claim.id);
      await store.submitRepair(repair!.id, SUBMITTED_AT);
      await store.completeRepair(claim.id, {
        status: "closed",
        closedAt: COMPLETED_AT,
      }, []);
      return { claim, repairId: repair!.id };
    }

    /**
     * 造一张 guaranteed 的 Claim（#1023 结清规则的对象）：open → refused
     * → guaranteed，只改状态、不写账（结清判定读账本，与这里无关）。
     */
    async function seedGuaranteedClaim(assignmentId: string) {
      const claim = await store.insert(newClaim(assignmentId));
      await store.transition(claim.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      const guaranteed = await store.transition(
        claim.id,
        ["refused", "timedOut"],
        { status: "guaranteed" },
      );
      return guaranteed!;
    }

    it("listEscalatableRepairs（#759）：只列 completed 且未升级的返修单，originalWorkerId 是 Claim 的 Worker（不是被指派的返修 Worker），按指派顺序", async () => {
      // assigned / submitted 的不算：另造两张进行中的
      const assignedClaim = await store.insert(newClaim("assignment-1"));
      await store.transition(assignedClaim.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        assignedClaim.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(assignedClaim.id, "job-assignment-1", 1_000),
        { jobId: "job-assignment-1", limit: 10_000 },
      );
      const submittedClaim = await store.insert(newClaim("assignment-2"));
      await store.transition(submittedClaim.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        submittedClaim.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(submittedClaim.id, "job-assignment-2", 2_000),
        { jobId: "job-assignment-2", limit: 10_000 },
      );
      const submitting = await store.getRepairByClaim(submittedClaim.id);
      await store.submitRepair(submitting!.id, SUBMITTED_AT);

      const first = await seedCompletedRepair("assignment-3", 3_000);
      const second = await seedCompletedRepair("assignment-4", 4_000);
      // 已升级的不再列出
      expect(
        await store.markRepairRecoveryEscalated(second.repairId, ESCALATED_AT),
      ).toBeDefined();

      const escalatable = await store.listEscalatableRepairs();
      expect(escalatable.map((item) => item.repair.id)).toEqual([
        first.repairId,
      ]);
      // 返修单的 workerId 是新 Worker（worker-2），originalWorkerId 是
      // Claim 的 worker-1（欠款记在原 Worker 头上）
      expect(escalatable[0]!.repair.workerId).toBe("worker-2");
      expect(escalatable.map((item) => item.originalWorkerId)).toEqual([
        "worker-1",
      ]);
    });

    it("markRepairRecoveryEscalated（#759）：completed 且未标的写上 recoveryEscalatedAt 并读回；已标过再标返回 undefined 且不覆盖，未完成 / id 不存在返回 undefined", async () => {
      const { claim, repairId } = await seedCompletedRepair("assignment-1", 5_000);

      const marked = await store.markRepairRecoveryEscalated(
        repairId,
        ESCALATED_AT,
      );
      expect(marked).toMatchObject({
        id: repairId,
        status: "completed",
        recoveryEscalatedAt: ESCALATED_AT,
      });
      expect(await store.getRepairByClaim(claim.id)).toEqual(marked);

      // 已标过：不能重复标，时刻不覆盖，也不再列出
      expect(
        await store.markRepairRecoveryEscalated(repairId, RELEASED_AT),
      ).toBeUndefined();
      expect(
        (await store.getRepairByClaim(claim.id))?.recoveryEscalatedAt,
      ).toEqual(ESCALATED_AT);
      expect(await store.listEscalatableRepairs()).toEqual([]);

      // 未完成的不能标：assigned 的返修单返回 undefined、不写字段
      const assignedClaim = await store.insert(newClaim("assignment-2"));
      await store.transition(assignedClaim.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        assignedClaim.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(assignedClaim.id, "job-assignment-2", 2_000),
        { jobId: "job-assignment-2", limit: 10_000 },
      );
      const assignedRepair = await store.getRepairByClaim(assignedClaim.id);
      expect(
        await store.markRepairRecoveryEscalated(assignedRepair!.id, ESCALATED_AT),
      ).toBeUndefined();
      expect(
        (await store.getRepairByClaim(assignedClaim.id))?.recoveryEscalatedAt,
      ).toBeUndefined();

      // id 不存在
      expect(
        await store.markRepairRecoveryEscalated(
          "00000000-0000-4000-8000-000000000000",
          ESCALATED_AT,
        ),
      ).toBeUndefined();
    });

    it("listEscalatableClaims（#1023）：只列 guaranteed 且未结清的 Claim，按插入顺序；已升级 / 已结清 / 其他状态的不列", async () => {
      const open = await store.insert(newClaim("assignment-1"));
      const first = await seedGuaranteedClaim("assignment-2");
      const second = await seedGuaranteedClaim("assignment-3");
      // refused 的不是滞留对象
      const refused = await store.insert(newClaim("assignment-4"));
      await store.transition(refused.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });

      expect((await store.listEscalatableClaims()).map((c) => c.id)).toEqual([
        first.id,
        second.id,
      ]);

      // 已结清的不再列出
      expect(
        await store.markClaimRecoverySettled(second.id, SETTLED_AT),
      ).toBeDefined();
      expect((await store.listEscalatableClaims()).map((c) => c.id)).toEqual([
        first.id,
      ]);

      // 已升级（recoveryEscalated）的不再列出
      await store.transition(first.id, ["guaranteed"], {
        status: "recoveryEscalated",
      });
      expect(await store.listEscalatableClaims()).toEqual([]);

      // open 不受影响：留给超时规则（listByStatuses 口径不变）
      expect((await store.listByStatuses(["open"])).map((c) => c.id)).toEqual([
        open.id,
      ]);
    });

    it("markClaimRecoverySettled（#1023）：guaranteed 且未结清的写上 recoverySettledAt 并读回；已结清再标返回 undefined 且不覆盖，非 guaranteed / id 不存在返回 undefined", async () => {
      const guaranteed = await seedGuaranteedClaim("assignment-1");

      const settled = await store.markClaimRecoverySettled(
        guaranteed.id,
        SETTLED_AT,
      );
      expect(settled).toMatchObject({
        id: guaranteed.id,
        status: "guaranteed",
        recoverySettledAt: SETTLED_AT,
      });
      expect(await store.get(guaranteed.id)).toEqual(settled);

      // 已结清：不能重复写，时刻不覆盖
      expect(
        await store.markClaimRecoverySettled(guaranteed.id, ESCALATED_AT),
      ).toBeUndefined();
      expect(
        (await store.get(guaranteed.id))?.recoverySettledAt,
      ).toEqual(SETTLED_AT);

      // 非 guaranteed 的不能写：refused 返回 undefined、不写字段
      const refused = await store.insert(newClaim("assignment-2"));
      await store.transition(refused.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      expect(
        await store.markClaimRecoverySettled(refused.id, SETTLED_AT),
      ).toBeUndefined();
      expect(
        (await store.get(refused.id))?.recoverySettledAt,
      ).toBeUndefined();

      // id 不存在
      expect(
        await store.markClaimRecoverySettled(
          "00000000-0000-4000-8000-000000000000",
          SETTLED_AT,
        ),
      ).toBeUndefined();
    });

    it("markRepairRecoverySettled（#1023）：completed 且未结清的写上 recoverySettledAt 并读回，不再列入 listEscalatableRepairs；已结清再标返回 undefined 且不覆盖，id 不存在返回 undefined", async () => {
      const { claim, repairId } = await seedCompletedRepair("assignment-1", 5_000);

      const settled = await store.markRepairRecoverySettled(
        repairId,
        SETTLED_AT,
      );
      expect(settled).toMatchObject({
        id: repairId,
        status: "completed",
        recoverySettledAt: SETTLED_AT,
      });
      expect(await store.getRepairByClaim(claim.id)).toEqual(settled);
      // 已结清的返修单不再进入升级候选
      expect(await store.listEscalatableRepairs()).toEqual([]);

      // 已结清：不能重复写，时刻不覆盖
      expect(
        await store.markRepairRecoverySettled(repairId, ESCALATED_AT),
      ).toBeUndefined();
      expect(
        (await store.getRepairByClaim(claim.id))?.recoverySettledAt,
      ).toEqual(SETTLED_AT);

      // id 不存在
      expect(
        await store.markRepairRecoverySettled(
          "00000000-0000-4000-8000-000000000000",
          SETTLED_AT,
        ),
      ).toBeUndefined();
    });

    it("findOpenByAssignment：只返回未结（open / accepted / repairSubmitted）的那张", async () => {
      const saved = await store.insert(newClaim("assignment-1"));
      const open = await store.findOpenByAssignment("assignment-1");
      expect(open?.id).toBe(saved.id);
      expect(
        await store.findOpenByAssignment("assignment-2"),
      ).toBeUndefined();

      // 结束后不再返回
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      expect(
        await store.findOpenByAssignment("assignment-1"),
      ).toBeUndefined();
    });

    it("listByStatuses：只列所给状态，按插入顺序返回", async () => {
      const first = await store.insert(newClaim("assignment-1"));
      const second = await store.insert(newClaim("assignment-2"));
      await store.transition(first.id, ["open"], {
        status: "timedOut",
        closedAt: RAISED_AT,
      });
      expect(
        (await store.listByStatuses(["open"])).map((c) => c.id),
      ).toEqual([second.id]);
      expect(
        (await store.listByStatuses(["timedOut", "open"])).map((c) => c.id),
      ).toEqual([first.id, second.id]);
      expect(await store.listByStatuses(["closed", "refused"])).toEqual([]);
    });

    // ---- Recovery 事件（#1046）----

    /** 造一张已 refused 的 Claim（#1046、#1568 用例的公共起点，写法同上文用例）。 */
    async function refusedClaimForEvents(assignmentId: string) {
      const saved = await store.insert(newClaim(assignmentId));
      await store.transition(saved.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      return saved;
    }

    it("transitionWithEntries 带 recoveryEvent（#1046）：流转成功时同一次原子写入落一条事件（workerId 取 Claim 自己的），前置不满足时不落", async () => {
      const saved = await refusedClaimForEvents("assignment-1");
      const event: NewWarrantyRecoveryEvent = {
        cause: "refused",
        source: "guarantee",
        at: COMPLETED_AT,
      };

      const next = await store.transitionWithEntries(
        saved.id,
        ["refused", "timedOut"],
        { status: "guaranteed" },
        [],
        undefined,
        event,
      );
      expect(next?.status).toBe("guaranteed");
      expect(await store.recoveryEventsForWorker("worker-1")).toEqual([
        { claimId: saved.id, workerId: "worker-1", ...event },
      ]);

      // 前置不满足（还在 open）：返回 undefined，不落事件
      const other = await store.insert(newClaim("assignment-2"));
      expect(
        await store.transitionWithEntries(
          other.id,
          ["refused", "timedOut"],
          { status: "guaranteed" },
          [],
          undefined,
          event,
        ),
      ).toBeUndefined();
      expect(await store.recoveryEventsForWorker("worker-1")).toHaveLength(1);
    });

    it("transitionWithEntries 带 recoveryEvent：超 cap 抛 GuaranteeAmountError 时事件也不落，状态与账本都不动（#1046 验收标准 1）", async () => {
      const saved = await refusedClaimForEvents("assignment-1");

      await expect(
        store.transitionWithEntries(
          saved.id,
          ["refused", "timedOut"],
          { status: "guaranteed" },
          [
            {
              at: COMPLETED_AT,
              from: "GUARANTEE",
              to: "REQUESTER:requester-1",
              amount: 5_000,
              jobId: "job-assignment-1",
              memo: `Guarantee ${saved.id}`,
            },
          ],
          { jobId: "job-assignment-1", limit: 0 },
          { cause: "refused", source: "guarantee", at: COMPLETED_AT },
        ),
      ).rejects.toThrow(GuaranteeAmountError);

      expect((await store.get(saved.id))?.status).toBe("refused");
      expect(await store.recoveryEventsForWorker("worker-1")).toEqual([]);
    });

    it("completeRepair 带 recoveryEvent（#1046）：确认成功时同一次原子写入落一条事件，返修单未提交（返回 undefined）时不落", async () => {
      const saved = await refusedClaimForEvents("assignment-1");
      await store.assignRepair(
        saved.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(saved.id, "job-assignment-1", 5_000),
        { jobId: "job-assignment-1", limit: 10_000 },
      );
      const repair = await store.getRepairByClaim(saved.id);
      await store.submitRepair(repair!.id, SUBMITTED_AT);
      const event: NewWarrantyRecoveryEvent = {
        cause: "timedOut",
        source: "reassignedRepair",
        at: COMPLETED_AT,
      };

      const closed = await store.completeRepair(
        saved.id,
        { status: "closed", closedAt: COMPLETED_AT },
        [],
        event,
      );
      expect(closed?.status).toBe("closed");
      expect(await store.recoveryEventsForWorker("worker-1")).toEqual([
        { claimId: saved.id, workerId: "worker-1", ...event },
      ]);

      // 返修单未提交（仍 assigned）：确认返回 undefined，不落事件
      const unsubmitted = await refusedClaimForEvents("assignment-2");
      await store.assignRepair(
        unsubmitted.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(unsubmitted.id, "job-assignment-2", 5_000),
        { jobId: "job-assignment-2", limit: 10_000 },
      );
      expect(
        await store.completeRepair(
          unsubmitted.id,
          { status: "closed", closedAt: COMPLETED_AT },
          [],
          event,
        ),
      ).toBeUndefined();
      expect(await store.recoveryEventsForWorker("worker-1")).toHaveLength(1);
    });

    it("recoveryEventsForWorker（#1046 验收标准 3）：按写入顺序返回该 Worker 的全部事件，不含其他 Worker 的；非法形状的 id 返回空数组", async () => {
      // 先落一条，证明空数组不是「没数据」
      const first = await refusedClaimForEvents("assignment-1");
      const firstEvent: NewWarrantyRecoveryEvent = {
        cause: "refused",
        source: "guarantee",
        at: COMPLETED_AT,
      };
      await store.transitionWithEntries(
        first.id,
        ["refused", "timedOut"],
        { status: "guaranteed" },
        [],
        undefined,
        firstEvent,
      );

      // 夹一条别的 Worker 的：newClaim 的 workerId 固定 worker-1，覆盖成 worker-x
      const other = await store.insert({
        ...newClaim("assignment-2"),
        workerId: "worker-x",
      });
      await store.transition(other.id, ["open"], {
        status: "timedOut",
        closedAt: RAISED_AT,
      });
      const otherEvent: NewWarrantyRecoveryEvent = {
        cause: "timedOut",
        source: "guarantee",
        at: COMPLETED_AT,
      };
      await store.transitionWithEntries(
        other.id,
        ["refused", "timedOut"],
        { status: "guaranteed" },
        [],
        undefined,
        otherEvent,
      );

      const second = await refusedClaimForEvents("assignment-3");
      const secondEvent: NewWarrantyRecoveryEvent = {
        cause: "refused",
        source: "reassignedRepair",
        at: COMPLETED_AT,
      };
      await store.transitionWithEntries(
        second.id,
        ["refused", "timedOut"],
        { status: "guaranteed" },
        [],
        undefined,
        secondEvent,
      );

      // 按写入顺序（other 的事件不混入）
      expect(await store.recoveryEventsForWorker("worker-1")).toEqual([
        { claimId: first.id, workerId: "worker-1", ...firstEvent },
        { claimId: second.id, workerId: "worker-1", ...secondEvent },
      ]);
      expect(await store.recoveryEventsForWorker("worker-x")).toEqual([
        { claimId: other.id, workerId: "worker-x", ...otherEvent },
      ]);

      // 返回的是副本：调用方改返回值（含就地改 Date）不污染存储
      const returned = await store.recoveryEventsForWorker("worker-1");
      returned[0].cause = "timedOut";
      returned[0].at.setTime(0);
      expect(await store.recoveryEventsForWorker("worker-1")).toEqual([
        { claimId: first.id, workerId: "worker-1", ...firstEvent },
        { claimId: second.id, workerId: "worker-1", ...secondEvent },
      ]);

      // 非法形状的 id：不碰存储，直接空数组（写法同 get 的同类用例）
      expect(await store.recoveryEventsForWorker("a\0b")).toEqual([]);
      expect(await store.recoveryEventsForWorker("../x")).toEqual([]);
      expect(await store.recoveryEventsForWorker("x".repeat(500))).toEqual([]);
    });

    // ---- recoveryEventsForWorkers（#3862：getReliabilities 整批一次读）----
    // 按 id 列表一次取回多个 Worker 的 Recovery 事件（#3789 拆 3）：空
    // 结果的表示与 lossEventsForWorkers（#3861）一致——契约写死「没有
    // 事件的人不出现在 Map 里」。种子穿插写入三条（worker-1、worker-2、
    // worker-1）；worker-1 的两条里写入在后的那条 at 更早——按 at 排序
    // （而不是写入顺序）的实现会对不上期望顺序。
    const EARLIER_AT = new Date(COMPLETED_AT.getTime() - 3_600_000);

    /**
     * 按写入顺序落三条事件，返回落下的完整事件（claimId 由存储生成，
     * 落完读回来；每条各自的 Date 实例，断言时逐字段比对）。
     */
    async function seedInterleavedRecoveryEvents(): Promise<
      WarrantyRecoveryEvent[]
    > {
      const seeds: ReadonlyArray<
        { workerId: string; assignmentId: string } & NewWarrantyRecoveryEvent
      > = [
        {
          workerId: "worker-1",
          assignmentId: "assignment-1",
          cause: "refused",
          source: "guarantee",
          at: COMPLETED_AT,
        },
        {
          workerId: "worker-2",
          assignmentId: "assignment-2",
          cause: "timedOut",
          source: "guarantee",
          at: COMPLETED_AT,
        },
        {
          workerId: "worker-1",
          assignmentId: "assignment-3",
          cause: "refused",
          source: "reassignedRepair",
          at: EARLIER_AT,
        },
      ];
      const events: WarrantyRecoveryEvent[] = [];
      for (const { workerId, assignmentId, cause, source, at } of seeds) {
        // newClaim 的 workerId 固定 worker-1，这里按种子覆盖；事件只在
        // 流转成功时落（workerId 取 Claim 自己的）。
        const saved = await store.insert({
          ...newClaim(assignmentId),
          workerId,
        });
        await store.transition(saved.id, ["open"], {
          status: "refused",
          respondedAt: RAISED_AT,
        });
        await store.transitionWithEntries(
          saved.id,
          ["refused", "timedOut"],
          { status: "guaranteed" },
          [],
          undefined,
          { cause, source, at },
        );
        events.push({ claimId: saved.id, workerId, cause, source, at });
      }
      return events;
    }

    it("recoveryEventsForWorkers：每人按写入顺序、别人的事件不混入；没有事件的人不出现在 Map 里（#3862 验收标准 1）", async () => {
      const seeded = await seedInterleavedRecoveryEvents();

      const byWorker = await store.recoveryEventsForWorkers([
        "worker-1",
        "worker-3",
        "worker-2",
      ]);
      expect([...byWorker.keys()].sort()).toEqual(["worker-1", "worker-2"]);
      expect(byWorker.get("worker-1")).toEqual([seeded[0], seeded[2]]);
      expect(byWorker.get("worker-2")).toEqual([seeded[1]]);
      // 没有事件的人不出现在 Map 里（不是映射成空数组）
      expect(byWorker.has("worker-3")).toBe(false);
    });

    it("recoveryEventsForWorkers：重复的 id 不重复事件", async () => {
      const seeded = await seedInterleavedRecoveryEvents();

      const byWorker = await store.recoveryEventsForWorkers([
        "worker-1",
        "worker-1",
        "worker-2",
        "worker-2",
      ]);
      expect(byWorker.get("worker-1")).toEqual([seeded[0], seeded[2]]);
      expect(byWorker.get("worker-2")).toEqual([seeded[1]]);
    });

    it("recoveryEventsForWorkers：返回的是副本，调用方改返回值不污染存储", async () => {
      const seeded = await seedInterleavedRecoveryEvents();

      const returned = await store.recoveryEventsForWorkers(["worker-1"]);
      const own = returned.get("worker-1");
      if (own === undefined || own[0] === undefined) {
        throw new Error("前置：worker-1 应有一条事件");
      }
      own[0].cause = "timedOut";
      own[0].at.setTime(0);
      expect(
        (await store.recoveryEventsForWorkers(["worker-1"])).get("worker-1"),
      ).toEqual([seeded[0], seeded[2]]);
    });

    it("recoveryEventsForWorkers：空数组与全是非法形状的 id 返回空 Map；混合时非法的被忽略（#3862 验收标准 1）", async () => {
      const seeded = await seedInterleavedRecoveryEvents();

      expect(await store.recoveryEventsForWorkers([])).toEqual(new Map());
      expect(
        await store.recoveryEventsForWorkers([
          "a\0b",
          "../x",
          "x".repeat(500),
        ]),
      ).toEqual(new Map());
      // 混合合法与非法：非法的忽略，合法的照常查出，不抛错
      expect(
        await store.recoveryEventsForWorkers([
          "a\0b",
          "worker-1",
          "../x",
          "x".repeat(500),
        ]),
      ).toEqual(
        new Map([["worker-1", [seeded[0], seeded[2]]]]),
      );
      // 对照：逐人读法读得到同样的两条，证明上面的空 Map 不是没种数据
      expect(await store.recoveryEventsForWorker("worker-1")).toEqual([
        seeded[0],
        seeded[2],
      ]);
    });

    // 形状校验只有 isPlausibleId 一份（它自己对整份用例集有测试）。这里
    // 证明新方法把每一类恶意输入都挡在存储之外：PG 遇到含 NUL 的 id 会
    // 抛错，哪一类漏过去都会在这里变红。
    it.each(allMaliciousStrings)(
      "recoveryEventsForWorkers：$label 当 id 返回空 Map，不抛错（#3862 验收标准 1）",
      async ({ value }) => {
        await seedInterleavedRecoveryEvents();

        expect(await store.recoveryEventsForWorkers([value])).toEqual(
          new Map(),
        );
      },
    );

    // ---- 按 Assignment / 按 Worker 一次查出（#1568，#1486 拆 1/3）----
    // 给 Worker 的 Assignment 详情页（#1569）和列表徽章（#1570）用：两个
    // 方法都返回副本，列表顺序是写入顺序（PG 的 seq）。

    it("listByAssignment（#1568 验收标准 1）：只返回这个 Assignment 的全部 Claim，含已结束的，按写入顺序", async () => {
      // assignment-1 的三张：前两张已结束，第三张未结
      const first = await refusedClaimForEvents("assignment-1");
      const second = await refusedClaimForEvents("assignment-1");
      const open = await store.insert(newClaim("assignment-1"));
      // 别的 Assignment 的（含别的 Worker 的）不混入
      const other = await store.insert(newClaim("assignment-2"));
      const otherWorkersClaim = await store.insert({
        ...newClaim("assignment-3"),
        workerId: "worker-x",
      });
      // 最早的那张最后再动一次（refused → guaranteed，写法同
      // seedGuaranteedClaim）：PG 上这次 UPDATE 把它的行挪到表尾，
      // 不按 seq 排序时它会跑到最后
      await store.transition(first.id, ["refused", "timedOut"], {
        status: "guaranteed",
      });

      const listed = await store.listByAssignment("assignment-1");
      expect(listed.map((claim) => claim.id)).toEqual([
        first.id,
        second.id,
        open.id,
      ]);
      // 已结束的在列，状态与时间戳原样带回
      expect(listed.map((claim) => claim.status)).toEqual([
        "guaranteed",
        "refused",
        "open",
      ]);
      expect(listed[1]?.respondedAt).toEqual(RAISED_AT);
      expect(listed[2]?.respondedAt).toBeUndefined();

      expect(
        (await store.listByAssignment("assignment-2")).map((claim) => claim.id),
      ).toEqual([other.id]);
      expect(
        (await store.listByAssignment("assignment-3")).map((claim) => claim.id),
      ).toEqual([otherWorkersClaim.id]);

      // 返回的是副本：调用方改返回值（含就地改 Date）不污染存储。
      // 期望值在改动之前先取好，改完再查一遍比对
      const before = await Promise.all(
        [first.id, second.id, open.id].map((id) => store.get(id)),
      );
      const returned = await store.listByAssignment("assignment-1");
      returned[0].status = "open";
      returned[0].description.text = "changed";
      returned[0].raisedAt.setTime(0);
      expect(await store.listByAssignment("assignment-1")).toEqual(before);
    });

    it("listByWorker（#1568 验收标准 1）：只返回这个 Worker 的全部 Claim，含已结束的，不含别的 Worker 的，按写入顺序", async () => {
      const first = await store.insert(newClaim("assignment-1"));
      // 夹一条别的 Worker 的：newClaim 的 workerId 固定 worker-1，覆盖成 worker-x
      const other = await store.insert({
        ...newClaim("assignment-2"),
        workerId: "worker-x",
      });
      const second = await store.insert(newClaim("assignment-3"));
      // 第二张写入之后才把第一张改成 refused：PG 上这次 UPDATE 把第一张
      // 的行挪到表尾，不按 seq 排序时两张的顺序会反过来
      await store.transition(first.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });

      const mine = await store.listByWorker("worker-1");
      expect(mine.map((claim) => claim.id)).toEqual([first.id, second.id]);
      expect(mine.map((claim) => claim.status)).toEqual(["refused", "open"]);
      expect(mine[0]?.respondedAt).toEqual(RAISED_AT);

      expect(
        (await store.listByWorker("worker-x")).map((claim) => claim.id),
      ).toEqual([other.id]);

      // 返回的是副本：调用方改返回值（含就地改 Date）不污染存储。
      // 期望值在改动之前先取好，改完再查一遍比对
      const before = await Promise.all(
        [first.id, second.id].map((id) => store.get(id)),
      );
      const returned = await store.listByWorker("worker-1");
      returned[0].status = "open";
      returned[0].description.text = "changed";
      returned[0].raisedAt.setTime(0);
      expect(await store.listByWorker("worker-1")).toEqual(before);
    });

    /**
     * #1594：一张 refused 的 Claim 另派给被另派的新 Worker（返修单的
     * workerId；原 Worker 仍只在 Claim 上），返回两张单。
     */
    const seedRepaired = async (assignmentId: string, workerId: string) => {
      const claim = await store.insert(newClaim(assignmentId));
      await store.transition(claim.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      await store.assignRepair(
        claim.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        { ...newRepair(claim.id, `job-${assignmentId}`, 5_000), workerId },
        { jobId: `job-${assignmentId}`, limit: 10_000 },
      );
      const repair = await store.getRepairByClaim(claim.id);
      return { claim, repair: repair! };
    };

    it("listRepairsByWorker（#1594 验收标准 2）：只返回指派给这个 Worker 的返修单，每条带上它的 Claim（含已取消 / 已超时的，由调用方筛），按 seq 倒序（最新派的在前）", async () => {
      const first = await seedRepaired("assignment-1", "worker-2");
      const second = await seedRepaired("assignment-2", "worker-2");
      const third = await seedRepaired("assignment-3", "worker-2");
      // 别的 Worker 的一张
      const other = await seedRepaired("assignment-4", "worker-x");
      // 三张都写入之后才推进第二、三张：PG 上 UPDATE 把这两行挪到表尾，
      // 物理顺序变成第一、二、三张——不按 seq 倒序排时顺序正好反过来。
      await store.releaseRepair(
        second.repair.id,
        "cancelled",
        RELEASED_AT,
        "operator-1",
      );
      await store.releaseRepair(third.repair.id, "timedOut", RELEASED_AT);

      const mine = await store.listRepairsByWorker("worker-2");
      // 最新派的在前；已取消 / 已超时的照样返回（进行中的由调用方筛）
      expect(mine.map((entry) => entry.repair.id)).toEqual([
        third.repair.id,
        second.repair.id,
        first.repair.id,
      ]);
      expect(mine.map((entry) => entry.repair.status)).toEqual([
        "timedOut",
        "cancelled",
        "assigned",
      ]);
      // 每条带上它自己的 Claim：整条读回（不只 id），且就是 repair.claimId 那张
      const newestFirst = [third, second, first];
      expect(mine.map((entry) => entry.claim)).toEqual(
        await Promise.all(
          newestFirst.map(({ claim }) => store.get(claim.id)),
        ),
      );
      expect(mine.map((entry) => entry.repair)).toEqual(
        await Promise.all(
          newestFirst.map(({ claim }) => store.getRepairByClaim(claim.id)),
        ),
      );

      // 别的 Worker 只拿到他自己那一张；原 Worker（只记在 Claim 上）和没有
      // 返修单的 Worker 都是空数组
      const theirs = await store.listRepairsByWorker("worker-x");
      expect(
        theirs.map((entry) => [entry.repair.id, entry.claim.id]),
      ).toEqual([[other.repair.id, other.claim.id]]);
      expect(await store.listRepairsByWorker("worker-1")).toEqual([]);
      expect(await store.listRepairsByWorker("worker-nobody")).toEqual([]);

      // 返回的是副本：调用方改返回值（含就地改 Date）不污染存储。
      // 期望值在改动之前先取好，改完再查一遍比对
      const before = await store.listRepairsByWorker("worker-2");
      const returned = await store.listRepairsByWorker("worker-2");
      returned[0]!.repair.status = "completed";
      returned[0]!.repair.assignedAt.setTime(0);
      returned[0]!.claim.description.text = "changed";
      returned[0]!.claim.status = "open";
      expect(await store.listRepairsByWorker("worker-2")).toEqual(before);
    });

    it("listByAssignment / listByWorker（#1568 验收标准 2）：id 形状合法但没有对应的 Claim 时返回 []，不抛错", async () => {
      // 先落数据，证明空数组不是「没数据」
      await store.insert(newClaim("assignment-1"));
      expect(await store.listByAssignment("assignment-1")).toHaveLength(1);
      expect(await store.listByWorker("worker-1")).toHaveLength(1);

      // 别的 Assignment、没有 Claim 的 Worker、不存在的 UUID
      expect(await store.listByAssignment("assignment-4")).toEqual([]);
      expect(await store.listByWorker("worker-nobody")).toEqual([]);
      expect(
        await store.listByAssignment("00000000-0000-4000-8000-000000000000"),
      ).toEqual([]);
      expect(
        await store.listByWorker("00000000-0000-4000-8000-000000000000"),
      ).toEqual([]);
    });

    // 非法形状的 id：用共用的恶意输入用例集，PG 上含 NUL 的串会冒成
    // invalid byte sequence 的 500——查库前就返回空数组才挡得住。
    // 返修单先落一张（#1594），证明空数组不是「没数据」。
    it.each(allMaliciousStrings)(
      "listByAssignment / listByWorker / listRepairsByWorker：非法形状的 id（$label）返回 []，不抛错（#1568 / #1594 验收标准 2）",
      async ({ value }) => {
        await store.insert(newClaim("assignment-1"));
        await seedRepaired("assignment-2", "worker-2");
        await expect(store.listByAssignment(value)).resolves.toEqual([]);
        await expect(store.listByWorker(value)).resolves.toEqual([]);
        await expect(store.listRepairsByWorker(value)).resolves.toEqual([]);
      },
    );

    it.each(nonStrings)(
      "listByAssignment / listByWorker / listRepairsByWorker：id 不是字符串（$label）返回 []，不抛错（#1568 / #1594 验收标准 2）",
      async ({ value }) => {
        await store.insert(newClaim("assignment-1"));
        await seedRepaired("assignment-2", "worker-2");
        const id = value as unknown as string;
        await expect(store.listByAssignment(id)).resolves.toEqual([]);
        await expect(store.listByWorker(id)).resolves.toEqual([]);
        await expect(store.listRepairsByWorker(id)).resolves.toEqual([]);
      },
    );

    // ---- 质保期 Dispute（#1334）----

    /**
     * 把 Claim 推到 refused（#1981）：Dispute 只能对 refused / timedOut 的
     * Claim 发起（验收标准 1），Dispute 一节的 fixture 一律从这里起步。
     */
    async function refusedClaim(assignmentId: string): Promise<WarrantyClaim> {
      const claim = await store.insert(newClaim(assignmentId));
      const refused = await store.transition(claim.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      if (refused === undefined) {
        throw new Error(`refusedClaim: transition of ${claim.id} failed`);
      }
      return refused;
    }

    it("insertDispute 分配 id，getDisputeByClaim 把整条 Dispute（含说明、照片与各时间）原样读回", async () => {
      const claim = await refusedClaim("assignment-1");
      const saved = await store.insertDispute(newDispute(claim));
      expect(typeof saved.id).toBe("string");
      expect(saved).toEqual({ ...newDispute(claim), id: saved.id });
      expect(await store.getDisputeByClaim(claim.id)).toEqual(saved);
    });

    it("insertDispute：同一 Claim 第二次发起抛 WarrantyDisputeAlreadyExistsError（每个 Claim 至多一次，#432 决定 2A）且不落库；别的 Claim 照常", async () => {
      const claim = await refusedClaim("assignment-1");
      const saved = await store.insertDispute(newDispute(claim));
      await expect(store.insertDispute(newDispute(claim))).rejects.toThrow(
        WarrantyDisputeAlreadyExistsError,
      );
      // 被拒的那次不落库：读回的还是原来那一条
      expect(await store.getDisputeByClaim(claim.id)).toEqual(saved);

      const other = await refusedClaim("assignment-2");
      expect((await store.insertDispute(newDispute(other))).claimId).toBe(
        other.id,
      );
    });

    it("insertDispute：Claim 不在可发起状态（open / reassigned）抛 WarrantyClaimStateError，不落库（验收标准 1，#1981）", async () => {
      const open = await store.insert(newClaim("assignment-1"));
      await expect(
        store.insertDispute(newDispute(open)),
      ).rejects.toThrow(WarrantyClaimStateError);
      expect(await store.getDisputeByClaim(open.id)).toBeUndefined();

      // reassigned 的也不行：另派返修后 Dispute 通道已关闭
      const cap: GuaranteeCap = { jobId: "job-assignment-2", limit: 10_000 };
      const reassigned = await refusedClaim("assignment-2");
      await store.assignRepair(
        reassigned.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(reassigned.id, cap.jobId, 5_000),
        cap,
      );
      await expect(
        store.insertDispute(newDispute(reassigned)),
      ).rejects.toThrow(WarrantyClaimStateError);
      expect(await store.getDisputeByClaim(reassigned.id)).toBeUndefined();
    });

    // ---- insertDispute 的引用完整性（#1979，#1334 验收留下的后续）----
    // PG 靠 claim_id / assignment_id 的外键拒绝：Claim 不存在（或形状
    // 不对，含 NUL 的串直接 invalid byte sequence）都抛原始错误、不落
    // 行；内存实现挡在写入前，同样拒绝。两种实现的公开行为一致：抛错、
    // 什么都不写。

    // 两边的错误在调用方眼里必须是同一类（#1979 验收「抛出的错误和 PG
    // 一致」）：PG 抛驱动的原始外键 / 编码错误，内存实现抛普通 Error，
    // 都是 Error 实例、都不是 WarrantyDisputeAlreadyExistsError（调用方
    // 唯一会区分的业务错误），上层一律按 500 处理。SQLSTATE 和消息是
    // 驱动细节，不在契约里比对（同 saveRating #975 的口径）。
    async function expectNonDomainRejection(
      promise: Promise<unknown>,
    ): Promise<void> {
      const error = await promise.then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(WarrantyDisputeAlreadyExistsError);
    }

    it("insertDispute：Claim 不存在（形状合法的未知 id）拒绝插入，不落数据（#1979）", async () => {
      const claim = await refusedClaim("assignment-1");
      const saved = await store.insertDispute(newDispute(claim));
      const ghostClaimId = "00000000-0000-4000-8000-000000000000";
      await expectNonDomainRejection(
        store.insertDispute({ ...newDispute(claim), claimId: ghostClaimId }),
      );
      // 被拒的那次不落库：已存的还是原来那一条，幽灵 Claim 下没有记录
      expect(
        (await store.listOpenDisputes()).map((dispute) => dispute.id),
      ).toEqual([saved.id]);
      expect(await store.getDisputeByClaim(ghostClaimId)).toBeUndefined();
    });

    it.each(allMaliciousStrings)(
      "insertDispute：claimId 形状不符合 isPlausibleId（$label）拒绝插入，不落数据（#1979）",
      async ({ value }) => {
        const claim = await refusedClaim("assignment-1");
        const saved = await store.insertDispute(newDispute(claim));
        await expectNonDomainRejection(
          store.insertDispute({
            ...newDispute(claim),
            claimId: value as unknown as string,
          }),
        );
        expect(
          (await store.listOpenDisputes()).map((dispute) => dispute.id),
        ).toEqual([saved.id]);
      },
    );

    it.each(nonStrings)(
      "insertDispute：claimId 不是字符串（$label）拒绝插入，不落数据（#1979）",
      async ({ value }) => {
        const claim = await refusedClaim("assignment-1");
        const saved = await store.insertDispute(newDispute(claim));
        await expectNonDomainRejection(
          store.insertDispute({
            ...newDispute(claim),
            claimId: value as unknown as string,
          }),
        );
        expect(
          (await store.listOpenDisputes()).map((dispute) => dispute.id),
        ).toEqual([saved.id]);
      },
    );

    it.each(allMaliciousStrings)(
      "insertDispute：assignmentId 形状不符合 isPlausibleId（$label）拒绝插入，不落数据（#1979）",
      async ({ value }) => {
        // 已有的 Dispute 挂在另一张 Claim 上：这张 Claim 还没有 Dispute，
        // 测的是 assignment_id 这一路，不会先撞 claim_id 唯一约束
        const other = await refusedClaim("assignment-2");
        const saved = await store.insertDispute(newDispute(other));
        const claim = await refusedClaim("assignment-1");
        await expectNonDomainRejection(
          store.insertDispute({
            ...newDispute(claim),
            assignmentId: value as unknown as string,
          }),
        );
        expect(
          (await store.listOpenDisputes()).map((dispute) => dispute.id),
        ).toEqual([saved.id]);
      },
    );

    it.each(nonStrings)(
      "insertDispute：assignmentId 不是字符串（$label）拒绝插入，不落数据（#1979）",
      async ({ value }) => {
        // 已有的 Dispute 挂在另一张 Claim 上：这张 Claim 还没有 Dispute，
        // 测的是 assignment_id 这一路，不会先撞 claim_id 唯一约束
        const other = await refusedClaim("assignment-2");
        const saved = await store.insertDispute(newDispute(other));
        const claim = await refusedClaim("assignment-1");
        await expectNonDomainRejection(
          store.insertDispute({
            ...newDispute(claim),
            assignmentId: value as unknown as string,
          }),
        );
        expect(
          (await store.listOpenDisputes()).map((dispute) => dispute.id),
        ).toEqual([saved.id]);
      },
    );

    it("insertDispute：Claim 已有 Dispute 时，assignmentId 形状不对也按重复发起报 WarrantyDisputeAlreadyExistsError（与 PG 唯一约束先于外键的次序一致，#1979）", async () => {
      // 并发下两次发起撞车时调用方看到的错误不能因实现而异：PG 的唯一
      // 约束在插行时检查，外键是行后触发器，所以先报 claim_id 重复
      const claim = await refusedClaim("assignment-1");
      const saved = await store.insertDispute(newDispute(claim));
      await expect(
        store.insertDispute({ ...newDispute(claim), assignmentId: "//" }),
      ).rejects.toBeInstanceOf(WarrantyDisputeAlreadyExistsError);
      expect(
        (await store.listOpenDisputes()).map((dispute) => dispute.id),
      ).toEqual([saved.id]);
    });

    it("getDisputeByClaim：未知 id 返回 undefined", async () => {
      const claim = await refusedClaim("assignment-1");
      await store.insertDispute(newDispute(claim));
      expect(
        await store.getDisputeByClaim(
          "00000000-0000-4000-8000-000000000000",
        ),
      ).toBeUndefined();
    });

    it.each(allMaliciousStrings)(
      "getDisputeByClaim：非法形状的 claimId（$label）返回 undefined，不抛错（#1334）",
      async ({ value }) => {
        const claim = await refusedClaim("assignment-1");
        await store.insertDispute(newDispute(claim));
        await expect(store.getDisputeByClaim(value)).resolves.toBeUndefined();
      },
    );

    it.each(nonStrings)(
      "getDisputeByClaim：claimId 不是字符串（$label）返回 undefined，不抛错（#1334）",
      async ({ value }) => {
        const claim = await refusedClaim("assignment-1");
        await store.insertDispute(newDispute(claim));
        const id = value as unknown as string;
        await expect(store.getDisputeByClaim(id)).resolves.toBeUndefined();
      },
    );

    it("listDisputesByAssignment：一次查回该 Assignment 下每张有 Dispute 的 Claim 及其 Dispute，按 Dispute 的插入顺序；别的 Assignment 与没有 Dispute 的 Claim 不出现", async () => {
      // 同一 Assignment 可以有多张 Claim（#432 Watch out）：第一张先发起
      // Dispute、再结案，第二张（refused）再发起——Dispute 只能对
      // refused / timedOut 的 Claim 发起，第一张结案后才能开第二张
      const first = await refusedClaim("assignment-1");
      const dispute1 = await store.insertDispute({
        ...newDispute(first),
        raisedAt: DISPUTE_RAISED_AT,
      });
      await store.transition(first.id, ["refused"], { status: "closed" });
      const second = await refusedClaim("assignment-1");
      const dispute2 = await store.insertDispute({
        ...newDispute(second),
        raisedAt: DISPUTE_RAISED_AT_2,
      });

      const rows = await store.listDisputesByAssignment("assignment-1");
      expect(rows.map((row) => row.dispute.id)).toEqual([
        dispute1.id,
        dispute2.id,
      ]);
      expect(rows.map((row) => row.claim.id)).toEqual([first.id, second.id]);

      // 别的 Assignment：有 Claim 没 Dispute 返回 []，有 Dispute 只出它的
      const other = await refusedClaim("assignment-2");
      expect(await store.listDisputesByAssignment("assignment-2")).toEqual([]);
      await store.insertDispute(newDispute(other));
      expect(
        (await store.listDisputesByAssignment("assignment-2")).map(
          (row) => row.dispute.claimId,
        ),
      ).toEqual([other.id]);
      expect(await store.listDisputesByAssignment("assignment-3")).toEqual([]);

      // 返回的是副本：调用方改返回值（含就地改 Date）不污染存储
      const before = await store.listDisputesByAssignment("assignment-1");
      const returned = await store.listDisputesByAssignment("assignment-1");
      returned[0]!.dispute.photoRefs.push("mutated");
      returned[0]!.dispute.statement.text = "changed";
      returned[0]!.dispute.raisedAt.setTime(0);
      returned[0]!.claim.status = "open";
      expect(await store.listDisputesByAssignment("assignment-1")).toEqual(
        before,
      );
    });

    it.each(allMaliciousStrings)(
      "listDisputesByAssignment：非法形状的 id（$label）返回 []，不抛错（#1334）",
      async ({ value }) => {
        const claim = await refusedClaim("assignment-1");
        await store.insertDispute(newDispute(claim));
        await expect(
          store.listDisputesByAssignment(value),
        ).resolves.toEqual([]);
      },
    );

    it.each(nonStrings)(
      "listDisputesByAssignment：id 不是字符串（$label）返回 []，不抛错（#1334）",
      async ({ value }) => {
        const claim = await refusedClaim("assignment-1");
        await store.insertDispute(newDispute(claim));
        const id = value as unknown as string;
        await expect(store.listDisputesByAssignment(id)).resolves.toEqual([]);
      },
    );

    it("findDisputeByPhotoRef：refs 完整相等才命中，子串 / 前缀 / 相似的 ref 不算；返回副本", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute({
        ...newDispute(claim),
        photoRefs: ["photo-1", "photo-2"],
      });
      expect((await store.findDisputeByPhotoRef("photo-2"))?.id).toBe(
        dispute.id,
      );
      expect(await store.findDisputeByPhotoRef("photo-")).toBeUndefined();
      expect(
        await store.findDisputeByPhotoRef("photo-2-extra"),
      ).toBeUndefined();
      expect(await store.findDisputeByPhotoRef("photo-9")).toBeUndefined();

      // 返回的是副本：改返回值不污染存储
      const returned = await store.findDisputeByPhotoRef("photo-1");
      returned!.photoRefs.push("mutated");
      returned!.statement.text = "changed";
      expect(await store.findDisputeByPhotoRef("photo-1")).toEqual(dispute);
    });

    it.each(allMaliciousStrings)(
      "findDisputeByPhotoRef：恶意 ref（$label）返回 undefined，不抛错（#1334）",
      async ({ value }) => {
        const claim = await refusedClaim("assignment-1");
        await store.insertDispute({
          ...newDispute(claim),
          photoRefs: ["photo-1", "photo-2"],
        });
        await expect(
          store.findDisputeByPhotoRef(value),
        ).resolves.toBeUndefined();
      },
    );

    it("listOpenDisputes：只列未结案（resolvedAt 为空）的，按插入顺序；结案的不列", async () => {
      const open1 = await refusedClaim("assignment-1");
      const open2 = await refusedClaim("assignment-2");
      const d1 = await store.insertDispute(newDispute(open1));
      const d2 = await store.insertDispute(newDispute(open2));
      const resolvedClaim = await refusedClaim("assignment-3");
      await store.insertDispute({
        ...newDispute(resolvedClaim),
        resolvedAt: DISPUTE_RESOLVED_AT,
      });

      expect((await store.listOpenDisputes()).map((d) => d.id)).toEqual([
        d1.id,
        d2.id,
      ]);
    });

    // ---- listOpenDisputesPage（#3627，运营 Dispute 列表服务端分页）----

    it("listOpenDisputesPage：按写入顺序切页、跨页不重不漏，total 是全部未结案数，已结案的不计入", async () => {
      const open1 = await refusedClaim("assignment-1");
      const open2 = await refusedClaim("assignment-2");
      const open3 = await refusedClaim("assignment-3");
      const d1 = await store.insertDispute(newDispute(open1));
      const d2 = await store.insertDispute(newDispute(open2));
      const d3 = await store.insertDispute(newDispute(open3));
      const resolvedClaim = await refusedClaim("assignment-4");
      await store.insertDispute({
        ...newDispute(resolvedClaim),
        resolvedAt: DISPUTE_RESOLVED_AT,
      });

      const first = await store.listOpenDisputesPage({ limit: 2, offset: 0 });
      expect(first.disputes.map((d) => d.id)).toEqual([d1.id, d2.id]);
      expect(first.total).toBe(3);
      const second = await store.listOpenDisputesPage({ limit: 2, offset: 2 });
      expect(second.disputes.map((d) => d.id)).toEqual([d3.id]);
      expect(second.total).toBe(3);
    });

    it("listOpenDisputesPage：越界空页行数为空，total 不变", async () => {
      const claim = await refusedClaim("assignment-1");
      await store.insertDispute(newDispute(claim));

      const beyond = await store.listOpenDisputesPage({ limit: 2, offset: 5 });
      expect(beyond.disputes).toEqual([]);
      expect(beyond.total).toBe(1);
    });

    it("listOpenDisputesPage：limit = 0 只回 total 不取行", async () => {
      const claim = await refusedClaim("assignment-1");
      await store.insertDispute(newDispute(claim));

      const totalOnly = await store.listOpenDisputesPage({
        limit: 0,
        offset: 0,
      });
      expect(totalOnly.disputes).toEqual([]);
      expect(totalOnly.total).toBe(1);
    });

    // 非法参数在碰存储之前挡下：空库上调用也抛 RangeError（去掉校验
    // 就变红——没有校验时会静默返回空页）。
    it.each([
      ["limit 是负数", { limit: -1, offset: 0 }],
      ["limit 超过上限", { limit: 201, offset: 0 }],
      ["limit 是小数", { limit: 1.5, offset: 0 }],
      ["offset 是负数", { limit: 1, offset: -1 }],
      ["offset 是小数", { limit: 1, offset: 0.5 }],
    ])("listOpenDisputesPage：%s 抛 RangeError，不碰存储", async (_label, params) => {
      await expect(
        store.listOpenDisputesPage(params),
      ).rejects.toBeInstanceOf(RangeError);
    });

    it("assignRepair：Claim 有未结案的 Dispute 返回 undefined，状态、返修单与账本都不动（验收标准 3，#432 决定 4）", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const target = await refusedClaim("assignment-1");
      await store.insertDispute(newDispute(target));
      const before = await handle.ledger();

      await expect(
        store.assignRepair(
          target.id,
          ["refused", "timedOut"],
          { status: "reassigned" },
          newRepair(target.id, cap.jobId, 5_000),
          cap,
        ),
      ).resolves.toBeUndefined();
      expect((await store.get(target.id))?.status).toBe("refused");
      expect(await store.getRepairByClaim(target.id)).toBeUndefined();
      expect(await handle.ledger()).toEqual(before);
    });

    it("assignRepair：Dispute 结案（resolvedAt 不为空）不拦，照常另派（验收标准 3，#1337 决定 2）", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const target = await refusedClaim("assignment-1");
      await store.insertDispute({
        ...newDispute(target),
        resolvedAt: DISPUTE_RESOLVED_AT,
      });

      const reassigned = await store.assignRepair(
        target.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(target.id, cap.jobId, 5_000),
        cap,
      );
      expect(reassigned?.status).toBe("reassigned");
      expect((await store.getRepairByClaim(target.id))?.status).toBe(
        "assigned",
      );
    });

    it("assignRepair：门禁按 Claim（#432 决定 2A）——别的 Claim 上未结案的 Dispute 不拦这张（验收标准 3）", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      // 别的 Claim 先发起 Dispute（未结案）再结案腾出同一 Assignment
      const other = await refusedClaim("assignment-1");
      await store.insertDispute(newDispute(other));
      await store.transition(other.id, ["refused"], { status: "closed" });
      const target = await refusedClaim("assignment-1");

      const reassigned = await store.assignRepair(
        target.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        newRepair(target.id, cap.jobId, 5_000),
        cap,
      );
      expect(reassigned?.status).toBe("reassigned");
      expect((await store.getRepairByClaim(target.id))?.status).toBe(
        "assigned",
      );
    });

    // ---- 质保期 Dispute 的裁决（#1337）：条件写入，只记裁决不动别的 ----

    it("submitDisputeVerdict：未提交且未结案的 Dispute 记下 refund 裁决（含金额、提交人与时刻）并读回", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      const updated = await store.submitDisputeVerdict(dispute.id, {
        kind: "refund",
        amountCents: 8_000,
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      expect(updated).toEqual({
        ...dispute,
        verdictKind: "refund",
        amountCents: 8_000,
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      expect(await store.getDisputeByClaim(claim.id)).toEqual(updated);
    });

    it("submitDisputeVerdict：reject 不落金额（amountCents 仍为空），其余裁决字段照记", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      const updated = await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      expect(updated).toEqual({
        ...dispute,
        verdictKind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      expect(updated?.amountCents).toBeUndefined();
    });

    it("submitDisputeVerdict：已提交再提交返回 undefined，原记录不变（验收标准 2）", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      const first = await store.submitDisputeVerdict(dispute.id, {
        kind: "refund",
        amountCents: 8_000,
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      if (first === undefined) {
        throw new Error("submitDisputeVerdict: first submission failed");
      }

      await expect(
        store.submitDisputeVerdict(dispute.id, {
          kind: "reject",
          submittedBy: "operator-2",
          submittedAt: DISPUTE_RAISED_AT_2,
        }),
      ).resolves.toBeUndefined();
      // 被拒的那次不落库：读回的还是第一条裁决
      expect(await store.getDisputeByClaim(claim.id)).toEqual(first);
    });

    it("submitDisputeVerdict：已结案（resolvedAt 已设）返回 undefined，原记录不变（验收标准 2）", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute({
        ...newDispute(claim),
        resolvedAt: DISPUTE_RESOLVED_AT,
      });

      await expect(
        store.submitDisputeVerdict(dispute.id, {
          kind: "reject",
          submittedBy: "operator-1",
          submittedAt: DISPUTE_SUBMITTED_AT,
        }),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.resolvedAt).toEqual(DISPUTE_RESOLVED_AT);
      expect(stored?.submittedAt).toBeUndefined();
    });

    it("submitDisputeVerdict：Dispute 不存在（形状合法的未知 id / 恶意形状）返回 undefined，不抛错", async () => {
      const claim = await refusedClaim("assignment-1");
      await store.insertDispute(newDispute(claim));
      await expect(
        store.submitDisputeVerdict("00000000-0000-4000-8000-000000000000", {
          kind: "reject",
          submittedBy: "operator-1",
          submittedAt: DISPUTE_SUBMITTED_AT,
        }),
      ).resolves.toBeUndefined();
      await expect(
        store.submitDisputeVerdict("no-such-dispute", {
          kind: "reject",
          submittedBy: "operator-1",
          submittedAt: DISPUTE_SUBMITTED_AT,
        }),
      ).resolves.toBeUndefined();
    });

    // WAR-015：带 cap 的提交按剩余 Guarantee 额度（上限 − 已占用）判，
    // 与 confirmDispute 的累计检查同一口径；占用来自进行中返修单或已
    // 出资的返修费账目。

    it("submitDisputeVerdict 带 cap：同 Job 进行中返修费占用下，超剩余额度抛 GuaranteeAmountError、Dispute 原记录不变；等于剩余额度可提交（WAR-015）", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      // 同 Job 另一张 Claim 另派返修费 60.00 占住额度（进行中，不记账）
      const first = await refusedClaim("assignment-1");
      expect(
        (
          await store.assignRepair(
            first.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(first.id, cap.jobId, 6_000),
            cap,
          )
        )?.status,
      ).toBe("reassigned");
      // 被测 Dispute 挂在同一 Job 的另一张 Claim 上（别的 Assignment，
      // 额度按 jobId 跨 Assignment 累计）
      const secondRow = await store.insert({
        ...newClaim("assignment-2"),
        jobId: cap.jobId,
      });
      const second = await store.transition(secondRow.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      if (second === undefined) {
        throw new Error("submitDisputeVerdict: second claim setup failed");
      }
      const dispute = await store.insertDispute(newDispute(second));
      const before = await store.getDisputeByClaim(second.id);

      // 60 占用 + 40.01 > 100 上限：抛错且 Dispute 没有裁决留下；
      // 剩余额度随错误带出（#3320）：100.00 − 占用 60.00 = 40.00
      const caught = await store
        .submitDisputeVerdict(
          dispute.id,
          {
            kind: "refund",
            amountCents: 4_001,
            submittedBy: "operator-1",
            submittedAt: DISPUTE_SUBMITTED_AT,
          },
          cap,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(caught).toBeInstanceOf(GuaranteeAmountError);
      expect((caught as GuaranteeAmountError).remainingCents).toBe(4_000);
      expect(await store.getDisputeByClaim(second.id)).toEqual(before);

      // 恰等于剩余额度（100 − 60 = 40.00）可提交
      const updated = await store.submitDisputeVerdict(
        dispute.id,
        {
          kind: "refund",
          amountCents: 4_000,
          submittedBy: "operator-1",
          submittedAt: DISPUTE_SUBMITTED_AT,
        },
        cap,
      );
      expect(updated?.verdictKind).toBe("refund");
      expect(updated?.amountCents).toBe(4_000);
    });

    it("submitDisputeVerdict 带 cap：已出资返修费（GUARANTEE → PAYABLE 账目）同样占用额度，超剩余额度抛错、账本与 Dispute 都不动（WAR-015）", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      // 第一张 Claim 平台出资 30.00 付新 Worker 返修费（4b 完成返修的
      // 账目形状：GUARANTEE → PAYABLE，Requester 确认另派时写入）
      const first = await refusedClaim("assignment-1");
      await store.transitionWithEntries(
        first.id,
        ["refused"],
        { status: "guaranteed" },
        [
          {
            at: RAISED_AT,
            from: "GUARANTEE",
            to: "PAYABLE:worker-2",
            amount: 3_000,
            jobId: cap.jobId,
            memo: `Guarantee repair ${first.id}`,
          },
        ],
        cap,
      );
      const before = await handle.ledger();
      const secondRow = await store.insert({
        ...newClaim("assignment-2"),
        jobId: cap.jobId,
      });
      const second = await store.transition(secondRow.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      if (second === undefined) {
        throw new Error("submitDisputeVerdict: second claim setup failed");
      }
      const dispute = await store.insertDispute(newDispute(second));

      // 30 已出资 + 70.01 > 100 上限：抛错且账本、Dispute 都不变；
      // 剩余额度随错误带出（#3320）：100.00 − 已出资 30.00 = 70.00
      const caught = await store
        .submitDisputeVerdict(
          dispute.id,
          {
            kind: "refund",
            amountCents: 7_001,
            submittedBy: "operator-1",
            submittedAt: DISPUTE_SUBMITTED_AT,
          },
          cap,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(caught).toBeInstanceOf(GuaranteeAmountError);
      expect((caught as GuaranteeAmountError).remainingCents).toBe(7_000);
      expect(await handle.ledger()).toEqual(before);
      expect(
        (await store.getDisputeByClaim(second.id))?.submittedAt,
      ).toBeUndefined();
    });

    it("submitDisputeVerdict 不带 cap 不判累计上限、reject 带 cap 照常写入（WAR-015）", async () => {
      const cap: GuaranteeCap = { jobId: "job-assignment-1", limit: 10_000 };
      const first = await refusedClaim("assignment-1");
      expect(
        (
          await store.assignRepair(
            first.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(first.id, cap.jobId, 6_000),
            cap,
          )
        )?.status,
      ).toBe("reassigned");
      const secondRow = await store.insert({
        ...newClaim("assignment-2"),
        jobId: cap.jobId,
      });
      const second = await store.transition(secondRow.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      if (second === undefined) {
        throw new Error("submitDisputeVerdict: second claim setup failed");
      }
      const dispute = await store.insertDispute(newDispute(second));

      // 不带 cap（兼容 #1337 既有调用）：单次上限内、超累计剩余额度的
      // 金额照常写入，累计判定仍归 confirmDispute
      const updated = await store.submitDisputeVerdict(dispute.id, {
        kind: "refund",
        amountCents: 9_999,
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      expect(updated?.amountCents).toBe(9_999);

      // reject 带 cap：不带金额、不占额度，不判累计上限
      const thirdRow = await store.insert({
        ...newClaim("assignment-3"),
        jobId: cap.jobId,
      });
      const third = await store.transition(thirdRow.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      if (third === undefined) {
        throw new Error("submitDisputeVerdict: third claim setup failed");
      }
      const otherDispute = await store.insertDispute(newDispute(third));
      const rejected = await store.submitDisputeVerdict(
        otherDispute.id,
        {
          kind: "reject",
          submittedBy: "operator-1",
          submittedAt: DISPUTE_SUBMITTED_AT,
        },
        cap,
      );
      expect(rejected?.verdictKind).toBe("reject");
      expect(rejected?.amountCents).toBeUndefined();
    });

    // ---- 财务确认（#1337 拆 4c-1）：条件写入，只记 confirmedBy / resolvedAt ----

    it("confirmDispute：已提交且未结案的 Dispute 记下确认（confirmedBy / resolvedAt），其余字段不变；账本不动", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      const ledgerBefore = await handle.ledger();

      const confirmed = await store.confirmDispute(dispute.id, {
        confirmedBy: "operator-2",
        expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
        resolvedAt: DISPUTE_RESOLVED_AT,
      });

      expect(confirmed).toEqual({
        ...dispute,
        verdictKind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
        confirmedBy: "operator-2",
        resolvedAt: DISPUTE_RESOLVED_AT,
      });
      expect(await store.getDisputeByClaim(claim.id)).toEqual(confirmed);
      // 确认只留痕：不写账
      expect(await handle.ledger()).toEqual(ledgerBefore);
    });

    it("confirmDispute：还没提交裁决返回 undefined，原记录不变", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));

      await expect(
        store.confirmDispute(dispute.id, {
          confirmedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          resolvedAt: DISPUTE_RESOLVED_AT,
        }),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.submittedAt).toBeUndefined();
      expect(stored?.confirmedBy).toBeUndefined();
    });

    it("confirmDispute：已结案（财务已确认过）再确认返回 undefined，原记录不变", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      const first = await store.confirmDispute(dispute.id, {
        confirmedBy: "operator-2",
        expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
        resolvedAt: DISPUTE_RESOLVED_AT,
      });
      if (first === undefined) {
        throw new Error("confirmDispute: first confirmation failed");
      }

      await expect(
        store.confirmDispute(dispute.id, {
          confirmedBy: "operator-3",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          resolvedAt: DISPUTE_RAISED_AT_2,
        }),
      ).resolves.toBeUndefined();
      expect(await store.getDisputeByClaim(claim.id)).toEqual(first);
    });

    it("confirmDispute：同一人（提交人 = 确认人）返回 undefined，确认留痕不落（四眼原则，#1512 / #1608）", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      const ledgerBefore = await handle.ledger();

      await expect(
        store.confirmDispute(dispute.id, {
          confirmedBy: "operator-1",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          resolvedAt: DISPUTE_RESOLVED_AT,
        }),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect(await handle.ledger()).toEqual(ledgerBefore);
    });

    it("confirmDispute：submitted_by 为空（submittedAt 已设、提交人不明）返回 undefined，fail-closed（四眼原则）", async () => {
      const claim = await refusedClaim("assignment-1");
      // 正常路径 submitDisputeVerdict 一定写提交人；「有提交时刻、没有
      // 提交人」只能走 insertDispute 直接落库造出来（防御非法状态）。
      const dispute = await store.insertDispute({
        ...newDispute(claim),
        submittedAt: DISPUTE_SUBMITTED_AT,
        // 带上驳回类型（4c-2b 起结案条件含裁决类型），让这条用例落在
        // 「提交人为空」这一分支上，而不是先被类型条件挡掉
        verdictKind: "reject",
      });

      await expect(
        store.confirmDispute(dispute.id, {
          confirmedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          resolvedAt: DISPUTE_RESOLVED_AT,
        }),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.submittedAt).toEqual(DISPUTE_SUBMITTED_AT);
      expect(stored?.submittedBy).toBeUndefined();
      expect(stored?.confirmedBy).toBeUndefined();
    });

    it("confirmDispute：Dispute 不存在（形状合法的未知 id / 恶意形状）返回 undefined，不抛错", async () => {
      const claim = await refusedClaim("assignment-1");
      await store.insertDispute(newDispute(claim));
      await expect(
        store.confirmDispute("00000000-0000-4000-8000-000000000000", {
          confirmedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          resolvedAt: DISPUTE_RESOLVED_AT,
        }),
      ).resolves.toBeUndefined();
      await expect(
        store.confirmDispute("no-such-dispute", {
          confirmedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          resolvedAt: DISPUTE_RESOLVED_AT,
        }),
      ).resolves.toBeUndefined();
    });

    it("confirmDispute：expectedSubmittedAt 与库里的提交时刻不一致（core 读完到确认之间被驳回并重新提交）返回 undefined，裁决保留、Claim 与账本不动（防 ABA，#3185 1/2）", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      const before = await store.getDisputeByClaim(claim.id);
      const ledgerBefore = await handle.ledger();

      await expect(
        store.confirmDispute(dispute.id, {
          confirmedBy: "operator-2",
          expectedSubmittedAt: new Date(DISPUTE_SUBMITTED_AT.getTime() + 1),
          resolvedAt: DISPUTE_RESOLVED_AT,
        }),
      ).resolves.toBeUndefined();
      // 记录各字段原样：裁决种类、金额、提交人、提交时刻都没被结案动过
      expect(await store.getDisputeByClaim(claim.id)).toEqual(before);
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
    });

    // ---- 财务驳回（#3122 1/3）：条件写入，清裁决四列回待提交 ----

    it("rejectDisputeVerdict：已提交且未结案的 Dispute 清掉裁决四列回待提交，被清掉的裁决连同驳回人、驳回时刻写进留痕；其余字段不变；账本不动，驳回后可重新提交", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "refund",
        amountCents: 1_000,
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      const ledgerBefore = await handle.ledger();

      const rejected = await store.rejectDisputeVerdict(dispute.id, {
        rejectedBy: "operator-2",
        expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
        rejectedAt: DISPUTE_REJECTED_AT,
      });

      expect(rejected).toEqual({
        ...dispute,
        verdictKind: undefined,
        amountCents: undefined,
        submittedBy: undefined,
        submittedAt: undefined,
      });
      expect(await store.getDisputeByClaim(claim.id)).toEqual(rejected);
      // 留痕恰好一条：被清掉的裁决原样照抄 + 驳回人与驳回时刻（#3242）
      expect(await handle.verdictRejections()).toEqual([
        {
          disputeId: dispute.id,
          claimId: claim.id,
          verdictKind: "refund",
          amountCents: 1_000,
          submittedBy: "operator-1",
          submittedAt: DISPUTE_SUBMITTED_AT,
          rejectedBy: "operator-2",
          rejectedAt: DISPUTE_REJECTED_AT,
        },
      ]);
      // 驳回只清裁决四列：不写账
      expect(await handle.ledger()).toEqual(ledgerBefore);
      // 回到待提交：原提交人可重新提交（GLOSSARY「Dispute」）；重提
      // 不动留痕（重提的新裁决没被驳回，留痕仍只有被驳回的那条）
      const resubmitted = await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_RAISED_AT_2,
      });
      expect(resubmitted?.verdictKind).toBe("reject");
      expect(resubmitted?.submittedAt).toEqual(DISPUTE_RAISED_AT_2);
      expect(await handle.verdictRejections()).toHaveLength(1);
    });

    it("rejectDisputeVerdict：还没提交裁决返回 undefined，原记录不变，也不留痕", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));

      await expect(
        store.rejectDisputeVerdict(dispute.id, {
          rejectedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          rejectedAt: DISPUTE_REJECTED_AT,
        }),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.submittedAt).toBeUndefined();
      expect(stored?.verdictKind).toBeUndefined();
      expect(await handle.verdictRejections()).toEqual([]);
    });

    it("rejectDisputeVerdict：已结案（财务已确认过）返回 undefined，结案记录不变，也不留痕", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      const first = await store.confirmDispute(dispute.id, {
        confirmedBy: "operator-2",
        expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
        resolvedAt: DISPUTE_RESOLVED_AT,
      });
      if (first === undefined) {
        throw new Error("rejectDisputeVerdict: setup confirmation failed");
      }

      await expect(
        store.rejectDisputeVerdict(dispute.id, {
          rejectedBy: "operator-3",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          rejectedAt: DISPUTE_REJECTED_AT,
        }),
      ).resolves.toBeUndefined();
      expect(await store.getDisputeByClaim(claim.id)).toEqual(first);
      expect(await handle.verdictRejections()).toEqual([]);
    });

    it("rejectDisputeVerdict：expectedSubmittedAt 与库里的提交时刻不一致（已被驳回后重新提交）返回 undefined，原裁决保留，也不留痕（防 ABA）", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      const before = await store.getDisputeByClaim(claim.id);

      await expect(
        store.rejectDisputeVerdict(dispute.id, {
          rejectedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_RAISED_AT_2,
          rejectedAt: DISPUTE_REJECTED_AT,
        }),
      ).resolves.toBeUndefined();
      expect(await store.getDisputeByClaim(claim.id)).toEqual(before);
      expect(await handle.verdictRejections()).toEqual([]);
    });

    it("rejectDisputeVerdict：提交人本人驳回返回 undefined，裁决保留，也不留痕（四眼原则，#1512 / #1608）", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      const before = await store.getDisputeByClaim(claim.id);

      await expect(
        store.rejectDisputeVerdict(dispute.id, {
          rejectedBy: "operator-1",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          rejectedAt: DISPUTE_REJECTED_AT,
        }),
      ).resolves.toBeUndefined();
      expect(await store.getDisputeByClaim(claim.id)).toEqual(before);
      expect(await handle.verdictRejections()).toEqual([]);
    });

    it("rejectDisputeVerdict：Dispute 不存在（形状合法的未知 id / 恶意形状）返回 undefined，不抛错，也不留痕", async () => {
      const claim = await refusedClaim("assignment-1");
      await store.insertDispute(newDispute(claim));
      await expect(
        store.rejectDisputeVerdict("00000000-0000-4000-8000-000000000000", {
          rejectedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          rejectedAt: DISPUTE_REJECTED_AT,
        }),
      ).resolves.toBeUndefined();
      await expect(
        store.rejectDisputeVerdict("no-such-dispute", {
          rejectedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          rejectedAt: DISPUTE_REJECTED_AT,
        }),
      ).resolves.toBeUndefined();
      expect(await handle.verdictRejections()).toEqual([]);
    });

    it("rejectDisputeVerdict：reject 裁决被驳回，留痕里没有金额（amountCents 只在 refund 时非空）", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });

      await expect(
        store.rejectDisputeVerdict(dispute.id, {
          rejectedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          rejectedAt: DISPUTE_REJECTED_AT,
        }),
      ).resolves.toBeDefined();
      expect(await handle.verdictRejections()).toEqual([
        {
          disputeId: dispute.id,
          claimId: claim.id,
          verdictKind: "reject",
          submittedBy: "operator-1",
          submittedAt: DISPUTE_SUBMITTED_AT,
          rejectedBy: "operator-2",
          rejectedAt: DISPUTE_REJECTED_AT,
        },
      ]);
      // 裁决四列照旧清空
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.verdictKind).toBeUndefined();
      expect(stored?.amountCents).toBeUndefined();
    });

    it("rejectDisputeVerdict：驳回 → 重提 → 再驳回，留痕两条且按发生顺序（seq）排列，各留各的提交与驳回字段", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "refund",
        amountCents: 1_000,
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      await expect(
        store.rejectDisputeVerdict(dispute.id, {
          rejectedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          rejectedAt: DISPUTE_REJECTED_AT,
        }),
      ).resolves.toBeDefined();
      // 原提交人重新提交（另一个财务提交也一样留痕，提交人照抄）
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-3",
        submittedAt: DISPUTE_RESUBMITTED_AT,
      });
      await expect(
        store.rejectDisputeVerdict(dispute.id, {
          rejectedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_RESUBMITTED_AT,
          rejectedAt: DISPUTE_RESOLVED_AT,
        }),
      ).resolves.toBeDefined();

      const rejections = await handle.verdictRejections();
      expect(rejections).toHaveLength(2);
      expect(rejections[0]).toMatchObject({
        disputeId: dispute.id,
        verdictKind: "refund",
        amountCents: 1_000,
        submittedBy: "operator-1",
        rejectedBy: "operator-2",
        rejectedAt: DISPUTE_REJECTED_AT,
      });
      expect(rejections[1]).toMatchObject({
        disputeId: dispute.id,
        verdictKind: "reject",
        submittedBy: "operator-3",
        rejectedBy: "operator-2",
        rejectedAt: DISPUTE_RESOLVED_AT,
      });
    });

    // ---- 退款裁决的财务确认（#1337 拆 4c-2a）：结案 + Claim 流转 +
    // 两条账 + Recovery 事件在同一原子写入里 ----

    /** 已提交 refund 裁决（5_000 分）的 Dispute 和它的 refused Claim（refund 用例的公共起点）。 */
    async function refundVerdictFor(assignmentId: string) {
      const claim = await refusedClaim(assignmentId);
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "refund",
        amountCents: 5_000,
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      return { claim, dispute };
    }

    /** refund 确认要写的两条账：金额 5_000 分（写法照门面 guarantee 的同一对）。 */
    function refundEntriesFor(claim: WarrantyClaim): NewLedgerEntry[] {
      return [
        {
          at: DISPUTE_RESOLVED_AT,
          from: "GUARANTEE",
          to: `REQUESTER:${claim.requesterId}`,
          amount: 5_000,
          jobId: claim.jobId,
          memo: `Guarantee payout for warranty claim ${claim.id}`,
        },
        {
          at: DISPUTE_RESOLVED_AT,
          from: `RECOVERY:${claim.workerId}`,
          to: "GUARANTEE",
          amount: 5_000,
          jobId: claim.jobId,
          memo: `Recovery for warranty claim ${claim.id}`,
        },
      ];
    }

    it("confirmDispute 带 refund：同一写入里 Dispute 结案、Claim 变 guaranteed、插 Guarantee 两条账、落一条 Recovery 事件", async () => {
      const { claim, dispute } = await refundVerdictFor("assignment-1");
      const ledgerBefore = await handle.ledger();

      const confirmed = await store.confirmDispute(
        dispute.id,
        { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
        {
          claimId: claim.id,
          expected: ["refused", "timedOut"],
          update: { status: "guaranteed" },
          entries: refundEntriesFor(claim),
          cap: { jobId: claim.jobId, limit: 10_000 },
          recoveryEvent: {
            cause: "refused",
            source: "guarantee",
            at: DISPUTE_RESOLVED_AT,
          },
        },
      );

      expect(confirmed).toEqual({
        ...dispute,
        verdictKind: "refund",
        amountCents: 5_000,
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
        confirmedBy: "operator-2",
        resolvedAt: DISPUTE_RESOLVED_AT,
      });
      // Claim 在同一写入里流转成 guaranteed
      expect((await store.get(claim.id))?.status).toBe("guaranteed");
      // 恰好多出两条账（from / to / 金额逐条）
      const ledger = await handle.ledger();
      expect(ledger).toHaveLength(ledgerBefore.length + 2);
      expect(ledger.slice(-2)).toEqual([
        expect.objectContaining({
          at: DISPUTE_RESOLVED_AT,
          from: "GUARANTEE",
          to: `REQUESTER:${claim.requesterId}`,
          amount: 5_000,
          jobId: claim.jobId,
        }),
        expect.objectContaining({
          at: DISPUTE_RESOLVED_AT,
          from: `RECOVERY:${claim.workerId}`,
          to: "GUARANTEE",
          amount: 5_000,
          jobId: claim.jobId,
        }),
      ]);
      // 恰好一条 Recovery 事件：workerId 是该 Claim 自己的原 Worker
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([
        {
          claimId: claim.id,
          workerId: claim.workerId,
          cause: "refused",
          source: "guarantee",
          at: DISPUTE_RESOLVED_AT,
        },
      ]);
    });

    it("confirmDispute 带 refund：Claim 不在 expected 里抛 WarrantyClaimStateError（直接调 store 的原子核对），Dispute 不结案、账本与事件都不动", async () => {
      // 契约账本按 assignment 隔离：成功用例在 assignment-1，这里用
      // assignment-2（同一 Job 已有 Guarantee 分录会占额度）
      const { claim, dispute } = await refundVerdictFor("assignment-2");
      const ledgerBefore = await handle.ledger();

      // 绕过门面直接调 store（权威路径）：expected 只收 timedOut，
      // refused 的 Claim 条件 UPDATE 不命中，必须抛错回滚——返回
      // undefined 会把 Dispute 的结案一起提交掉
      await expect(
        store.confirmDispute(
          dispute.id,
          { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
          {
            claimId: claim.id,
            expected: ["timedOut"],
            update: { status: "guaranteed" },
            entries: refundEntriesFor(claim),
            cap: { jobId: claim.jobId, limit: 10_000 },
            recoveryEvent: {
              cause: "refused",
              source: "guarantee",
              at: DISPUTE_RESOLVED_AT,
            },
          },
        ),
      ).rejects.toThrow(WarrantyClaimStateError);
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);
    });

    it("confirmDispute 带 refund：同一 Job 已有 Guarantee 占用，加上本次才超累计上限时抛 GuaranteeAmountError，Dispute 不结案、账本与事件都不动；剩余额度内成功", async () => {
      // 契约账本共享：成功用例在 assignment-1，这里用 assignment-2。
      // 先给同一 Assignment 的另一张 Claim 赔 60.00，占住同一 Job 的额度
      const earlier = await refusedClaim("assignment-2");
      const jobId = earlier.jobId;
      const occupiedEntries: NewLedgerEntry[] = [
        {
          at: RAISED_AT,
          from: "GUARANTEE",
          to: `REQUESTER:${earlier.requesterId}`,
          amount: 6_000,
          jobId,
          memo: `Guarantee ${earlier.id}`,
        },
        {
          at: RAISED_AT,
          from: `RECOVERY:${earlier.workerId}`,
          to: "GUARANTEE",
          amount: 6_000,
          jobId,
          memo: `Recovery ${earlier.id}`,
        },
      ];
      expect(
        (
          await store.transitionWithEntries(
            earlier.id,
            ["refused", "timedOut"],
            { status: "guaranteed" },
            occupiedEntries,
            { jobId, limit: 10_000 },
          )
        )?.status,
      ).toBe("guaranteed");

      // guaranteed 不算未结：同一 Assignment 再开一张并提交 50.00 的退款裁决
      const { claim, dispute } = await refundVerdictFor("assignment-2");
      expect(claim.jobId).toBe(jobId);
      const ledgerBefore = await handle.ledger();
      const refundWithLimit = (limit: number) => ({
        claimId: claim.id,
        expected: ["refused", "timedOut"] as const,
        update: { status: "guaranteed" as const },
        entries: refundEntriesFor(claim),
        cap: { jobId, limit },
        recoveryEvent: {
          cause: "refused" as const,
          source: "guarantee" as const,
          at: DISPUTE_RESOLVED_AT,
        },
      });

      // 本次 50.00 单独不超 100.00，加上已占用的 60.00 才超
      await expect(
        store.confirmDispute(
          dispute.id,
          { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
          refundWithLimit(10_000),
        ),
      ).rejects.toThrow(GuaranteeAmountError);
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
      // 占额度那笔没带 recoveryEvent，失败的确认也不能落事件
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);

      // 对照：上限 110.00 时 60.00 + 50.00 恰好用满，确认成功
      const confirmed = await store.confirmDispute(
        dispute.id,
        { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
        refundWithLimit(11_000),
      );
      expect(confirmed?.confirmedBy).toBe("operator-2");
      expect(confirmed?.resolvedAt).toEqual(DISPUTE_RESOLVED_AT);
      expect((await store.get(claim.id))?.status).toBe("guaranteed");
      expect(await handle.ledger()).toHaveLength(ledgerBefore.length + 2);
    });

    it("confirmDispute 带 refund：被驳回裁决的留痕金额不计入累计上限（#3242 留痕只存不读，WAR-015）——驳回 50.00 后重提 50.00，上限 50.00 恰好用满、确认成功", async () => {
      const { claim, dispute } = await refundVerdictFor("assignment-2");
      await expect(
        store.rejectDisputeVerdict(dispute.id, {
          rejectedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          rejectedAt: DISPUTE_REJECTED_AT,
        }),
      ).resolves.toBeDefined();
      expect(await handle.verdictRejections()).toHaveLength(1);
      await store.submitDisputeVerdict(dispute.id, {
        kind: "refund",
        amountCents: 5_000,
        submittedBy: "operator-1",
        submittedAt: DISPUTE_RESUBMITTED_AT,
      });
      // 留痕里的 5_000 若被计入占用，5_000 + 5_000 > 5_000 会抛 GuaranteeAmountError
      const confirmed = await store.confirmDispute(
        dispute.id,
        { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_RESUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
        {
          claimId: claim.id,
          expected: ["refused", "timedOut"] as const,
          update: { status: "guaranteed" as const },
          entries: refundEntriesFor(claim),
          cap: { jobId: claim.jobId, limit: 5_000 },
          recoveryEvent: {
            cause: "refused" as const,
            source: "guarantee" as const,
            at: DISPUTE_RESOLVED_AT,
          },
        },
      );
      expect(confirmed?.resolvedAt).toEqual(DISPUTE_RESOLVED_AT);
      expect((await store.get(claim.id))?.status).toBe("guaranteed");
    });

    it("confirmDispute 带 refund：同一 Job 进行中返修单占用的返修费计入累计上限，加上本次才超时抛 GuaranteeAmountError、Dispute 不结案；剩余额度内成功（#2083 代理验收）", async () => {
      // 退款的 Claim 在 assignment-3（Job 为 job-assignment-3）；另一张
      // Claim 挂在 assignment-4 但记到同一 Job，指派返修占 60.00（不记账，
      // 额度按 jobId 累计）
      const { claim, dispute } = await refundVerdictFor("assignment-3");
      const jobId = claim.jobId;
      const occupier = await store.insert({
        ...newClaim("assignment-4"),
        jobId,
      });
      await store.transition(occupier.id, ["open"], {
        status: "refused",
        respondedAt: RAISED_AT,
      });
      expect(
        (
          await store.assignRepair(
            occupier.id,
            ["refused", "timedOut"],
            { status: "reassigned" },
            newRepair(occupier.id, jobId, 6_000),
            { jobId, limit: 10_000 },
          )
        )?.status,
      ).toBe("reassigned");
      const ledgerBefore = await handle.ledger();
      const refundWithLimit = (limit: number) => ({
        claimId: claim.id,
        expected: ["refused", "timedOut"] as const,
        update: { status: "guaranteed" as const },
        entries: refundEntriesFor(claim),
        cap: { jobId, limit },
        recoveryEvent: {
          cause: "refused" as const,
          source: "guarantee" as const,
          at: DISPUTE_RESOLVED_AT,
        },
      });

      // 本次 50.00 单独不超 100.00，加上返修占用的 60.00 才超
      await expect(
        store.confirmDispute(
          dispute.id,
          { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
          refundWithLimit(10_000),
        ),
      ).rejects.toThrow(GuaranteeAmountError);
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);

      // 对照：上限 110.00 时 60.00 占用 + 50.00 恰好用满，确认成功
      const confirmed = await store.confirmDispute(
        dispute.id,
        { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
        refundWithLimit(11_000),
      );
      expect(confirmed?.resolvedAt).toEqual(DISPUTE_RESOLVED_AT);
      expect((await store.get(claim.id))?.status).toBe("guaranteed");
      expect(await handle.ledger()).toHaveLength(ledgerBefore.length + 2);
    });

    // 裁决类型把关（4c-2b）：refund 参数决定只结哪一类裁决，类型不符
    // 返回 undefined、什么都不写——防止绕过门面把退款裁决「无账结案」
    // 或给驳回裁决写账。

    it("confirmDispute 带 refund：裁决是 reject 时类型不符返回 undefined，不结案、Claim 与账本都不动", async () => {
      const claim = await refusedClaim("assignment-1");
      const dispute = await store.insertDispute(newDispute(claim));
      await store.submitDisputeVerdict(dispute.id, {
        kind: "reject",
        submittedBy: "operator-1",
        submittedAt: DISPUTE_SUBMITTED_AT,
      });
      const ledgerBefore = await handle.ledger();

      // refund 字面量完整照 refund 用例拼：缺字段测的是参数缺失，这里
      // 要测的是「reject 裁决不收 refund」本身
      await expect(
        store.confirmDispute(
          dispute.id,
          { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
          {
            claimId: claim.id,
            expected: ["refused", "timedOut"],
            update: { status: "guaranteed" },
            entries: refundEntriesFor(claim),
            cap: { jobId: claim.jobId, limit: 10_000 },
            recoveryEvent: {
              cause: "refused",
              source: "guarantee",
              at: DISPUTE_RESOLVED_AT,
            },
          },
        ),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);
    });

    it("confirmDispute 不带 refund：裁决是 refund 时类型不符返回 undefined，不结案、Claim 与账本都不动", async () => {
      const { claim, dispute } = await refundVerdictFor("assignment-2");
      const ledgerBefore = await handle.ledger();

      await expect(
        store.confirmDispute(dispute.id, {
          confirmedBy: "operator-2",
          expectedSubmittedAt: DISPUTE_SUBMITTED_AT,
          resolvedAt: DISPUTE_RESOLVED_AT,
        }),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);
    });

    // refund 参数与 Dispute 绑定（4d-2）：存储层确认退款前核对 refund
    // 确实属于这张 Dispute——claimId 一致、entries 非空、赔付合计等于
    // 裁决金额。不绑定返回 undefined、什么都不写（写法同上面的类型不
    // 符），防止绕过门面用退款裁决 X 流转 Claim Y 或无账结案。

    it("confirmDispute 带 refund：refund.claimId 不是这张 Dispute 的 Claim 返回 undefined，两张 Claim、Dispute 与账本都不动（4d-2）", async () => {
      const { claim, dispute } = await refundVerdictFor("assignment-1");
      // 另一张 refused 的 Claim：把它的 id 填进 refund.claimId，试图用
      // assignment-1 的退款裁决流转它
      const other = await refusedClaim("assignment-2");
      const ledgerBefore = await handle.ledger();

      await expect(
        store.confirmDispute(
          dispute.id,
          { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
          {
            claimId: other.id,
            expected: ["refused", "timedOut"],
            update: { status: "guaranteed" },
            entries: refundEntriesFor(claim),
            cap: { jobId: claim.jobId, limit: 10_000 },
            recoveryEvent: {
              cause: "refused",
              source: "guarantee",
              at: DISPUTE_RESOLVED_AT,
            },
          },
        ),
      ).resolves.toBeUndefined();
      // 两张 Claim 的状态都没变：裁决没被挪到别的 Claim 上
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect((await store.get(other.id))?.status).toBe("refused");
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect(await handle.ledger()).toEqual(ledgerBefore);
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);
    });

    it("confirmDispute 带 refund：entries 为空返回 undefined——不允许无账结案，Dispute 不结案、Claim 状态不变（4d-2）", async () => {
      const { claim, dispute } = await refundVerdictFor("assignment-2");
      const ledgerBefore = await handle.ledger();

      await expect(
        store.confirmDispute(
          dispute.id,
          { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
          {
            claimId: claim.id,
            expected: ["refused", "timedOut"],
            update: { status: "guaranteed" },
            entries: [],
            cap: { jobId: claim.jobId, limit: 10_000 },
            recoveryEvent: {
              cause: "refused",
              source: "guarantee",
              at: DISPUTE_RESOLVED_AT,
            },
          },
        ),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);
    });

    it("confirmDispute 带 refund：确认人 = 提交人返回 undefined（四眼由存储层把关，#1512 / #1608），不结案、Claim 与账本都不动（4d-2）", async () => {
      // refundVerdictFor 提交人是 operator-1，这里用同一人带 refund 确认
      const { claim, dispute } = await refundVerdictFor("assignment-4");
      const ledgerBefore = await handle.ledger();

      await expect(
        store.confirmDispute(
          dispute.id,
          { confirmedBy: "operator-1", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
          {
            claimId: claim.id,
            expected: ["refused", "timedOut"],
            update: { status: "guaranteed" },
            entries: refundEntriesFor(claim),
            cap: { jobId: claim.jobId, limit: 10_000 },
            recoveryEvent: {
              cause: "refused",
              source: "guarantee",
              at: DISPUTE_RESOLVED_AT,
            },
          },
        ),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);
    });

    it("confirmDispute 带 refund：赔付合计 ≠ 裁决金额返回 undefined，不结案、Claim 与账本都不动（4d-2）", async () => {
      const { claim, dispute } = await refundVerdictFor("assignment-3");
      const ledgerBefore = await handle.ledger();
      // 赔付 40.00（4_000 分）≠ 裁决金额 50.00（5_000 分）：少赔的确认
      const shortEntries = refundEntriesFor(claim).map((entry) => ({
        ...entry,
        amount: 4_000,
      }));

      await expect(
        store.confirmDispute(
          dispute.id,
          { confirmedBy: "operator-2", expectedSubmittedAt: DISPUTE_SUBMITTED_AT, resolvedAt: DISPUTE_RESOLVED_AT },
          {
            claimId: claim.id,
            expected: ["refused", "timedOut"],
            update: { status: "guaranteed" },
            entries: shortEntries,
            cap: { jobId: claim.jobId, limit: 10_000 },
            recoveryEvent: {
              cause: "refused",
              source: "guarantee",
              at: DISPUTE_RESOLVED_AT,
            },
          },
        ),
      ).resolves.toBeUndefined();
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);
    });

    it("confirmDispute 带 refund：expectedSubmittedAt 与库里的提交时刻不一致返回 undefined，Dispute、Claim、账本与 Recovery 事件都不动（防 ABA，#3185 1/2）", async () => {
      const { claim, dispute } = await refundVerdictFor("assignment-2");
      const ledgerBefore = await handle.ledger();

      await expect(
        store.confirmDispute(
          dispute.id,
          {
            confirmedBy: "operator-2",
            expectedSubmittedAt: new Date(DISPUTE_SUBMITTED_AT.getTime() + 1),
            resolvedAt: DISPUTE_RESOLVED_AT,
          },
          {
            claimId: claim.id,
            expected: ["refused", "timedOut"],
            update: { status: "guaranteed" },
            entries: refundEntriesFor(claim),
            cap: { jobId: claim.jobId, limit: 10_000 },
            recoveryEvent: {
              cause: "refused",
              source: "guarantee",
              at: DISPUTE_RESOLVED_AT,
            },
          },
        ),
      ).resolves.toBeUndefined();
      // 记录各字段原样：裁决种类、金额、提交人、提交时刻都没被结案动过
      const stored = await store.getDisputeByClaim(claim.id);
      expect(stored?.verdictKind).toBe("refund");
      expect(stored?.amountCents).toBe(5_000);
      expect(stored?.submittedBy).toBe("operator-1");
      expect(stored?.submittedAt).toEqual(DISPUTE_SUBMITTED_AT);
      expect(stored?.confirmedBy).toBeUndefined();
      expect(stored?.resolvedAt).toBeUndefined();
      expect((await store.get(claim.id))?.status).toBe("refused");
      expect(await handle.ledger()).toEqual(ledgerBefore);
      expect(await store.recoveryEventsForWorker(claim.workerId)).toEqual([]);
    });

    // ---- 返修凭证（#2802）----

    /**
     * 把 Claim 推到 repairSubmitted 并附上返修照片（#2802）：存储层不管
     * 状态机的前置（那是 core 的事），从 open 直接流转即可。
     */
    async function repairSubmittedClaim(
      assignmentId: string,
      photoRefs: string[],
    ): Promise<WarrantyClaim> {
      const claim = await store.insert(newClaim(assignmentId));
      const submitted = await store.transition(claim.id, ["open"], {
        status: "repairSubmitted",
        repairSubmittedAt: SUBMITTED_AT,
        repairPhotoRefs: photoRefs,
      });
      if (submitted === undefined) {
        throw new Error(`repairSubmittedClaim: transition of ${claim.id} failed`);
      }
      return submitted;
    }

    it("transition 写入 repairPhotoRefs / repairNote 后 get 读回；insert 不带时 repairPhotoRefs 默认 []、repairNote 没有", async () => {
      // insert 不带：默认空数组（PG 列默认 '[]' 同构），不回填
      const inserted = await store.insert(newClaim("assignment-1"));
      expect(inserted.repairPhotoRefs).toEqual([]);
      expect(inserted.repairNote).toBeUndefined();

      const submitted = await store.transition(inserted.id, ["open"], {
        status: "repairSubmitted",
        repairSubmittedAt: SUBMITTED_AT,
        repairPhotoRefs: ["repair-photo-1", "repair-photo-2"],
        repairNote: { text: "Replaced the tap washer.", lang: "en" },
      });
      expect(submitted?.repairPhotoRefs).toEqual([
        "repair-photo-1",
        "repair-photo-2",
      ]);
      expect(submitted?.repairNote).toEqual({
        text: "Replaced the tap washer.",
        lang: "en",
      });
      const readBack = await store.get(inserted.id);
      expect(readBack?.repairPhotoRefs).toEqual([
        "repair-photo-1",
        "repair-photo-2",
      ]);
      expect(readBack?.repairNote).toEqual({
        text: "Replaced the tap washer.",
        lang: "en",
      });

      // 说明选填：只带照片的流转 repairNote 仍是空（不会写出空对象）
      const noNote = await repairSubmittedClaim("assignment-2", ["photo-a"]);
      expect(noNote.repairNote).toBeUndefined();
      expect(noNote.repairPhotoRefs).toEqual(["photo-a"]);

      // 不带这两个字段的流转不改动已有值（PG 只写提供的列）：先提交
      // 凭证，再做一次普通流转（closed）
      const withEvidence = await repairSubmittedClaim("assignment-3", [
        "photo-b",
      ]);
      const closed = await store.transition(withEvidence.id, ["repairSubmitted"], {
        status: "closed",
        closedAt: COMPLETED_AT,
      });
      expect(closed?.repairPhotoRefs).toEqual(["photo-b"]);
      expect(closed?.repairNote).toBeUndefined();
    });

    it("findClaimByRepairPhotoRef：refs 完整相等才命中，子串 / 前缀 / 相似的 ref 不算；返回副本", async () => {
      const submitted = await repairSubmittedClaim("assignment-1", [
        "photo-1",
        "photo-2",
      ]);
      expect((await store.findClaimByRepairPhotoRef("photo-2"))?.id).toBe(
        submitted.id,
      );
      expect(await store.findClaimByRepairPhotoRef("photo-")).toBeUndefined();
      expect(
        await store.findClaimByRepairPhotoRef("photo-2-extra"),
      ).toBeUndefined();
      expect(await store.findClaimByRepairPhotoRef("photo-9")).toBeUndefined();

      // 返回的是副本：改返回值不污染存储
      const returned = await store.findClaimByRepairPhotoRef("photo-1");
      returned!.repairPhotoRefs.push("mutated");
      expect(await store.findClaimByRepairPhotoRef("photo-1")).toEqual(
        submitted,
      );
    });

    it.each(allMaliciousStrings)(
      "findClaimByRepairPhotoRef：恶意 ref（$label）返回 undefined，不抛错（#2802）",
      async ({ value }) => {
        await repairSubmittedClaim("assignment-1", ["photo-1", "photo-2"]);
        await expect(
          store.findClaimByRepairPhotoRef(value),
        ).resolves.toBeUndefined();
      },
    );
  });
}
