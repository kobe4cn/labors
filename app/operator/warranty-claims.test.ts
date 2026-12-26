// listWarrantyClaimRows / loadWarrantyClaimDetail 的契约（#1544，质保
// 4a/6；「全部」视图在 #2950）：行按提出时间倒序、queue 视图只有队列内的
// 三种状态（all 视图九种都有）、标题取不到回落 jobId；查库次数固定，不随
// Claim 数量增长（#1544 验收标准 3，写法照
// app/operator/disputes.test.ts 的「查库次数固定」）。
import { describe, expect, it } from "vitest";

import type {
  WarrantyClaim,
  WarrantyClaimStatus,
  WarrantyRepair,
} from "../core/warranty-claim";
import { ALL_WARRANTY_CLAIM_STATUSES } from "../core/warranty-claim";
import {
  claimStatusLabelKey,
  listWarrantyClaimRows,
  loadWarrantyClaimDetail,
  parseClaimView,
  repairStatusLabelKey,
  supportedLang,
} from "./warranty-claims";

const T0 = new Date("2026-12-08T08:00:00.000Z");

function claim(
  id: string,
  overrides: Partial<WarrantyClaim> = {},
): WarrantyClaim {
  return {
    id,
    assignmentId: `asg-${id}`,
    jobId: `job-${id}`,
    requesterId: "requester-1",
    workerId: "worker-1",
    description: { text: "Tap is leaking again after the repair.", lang: "en" },
    status: "refused",
    raisedAt: T0,
    // 没提交返修凭证的 Claim 就是空数组（#2802）
    repairPhotoRefs: [],
    ...overrides,
  };
}

/** 计数替身：记下每次调用的次数与入参（写法同 disputes.test.ts）。 */
function countingDeps(claims: readonly WarrantyClaim[]) {
  const calls = {
    listOperatorQueue: 0,
    listAllForOperator: 0,
    getForOperator: 0,
    getJobTitles: 0,
  };
  const titleIdBatches: string[][] = [];
  return {
    calls,
    titleIdBatches,
    repo: {
      async getJobTitles(ids: readonly string[]) {
        calls.getJobTitles += 1;
        titleIdBatches.push([...ids]);
        // job-orphan 没有标题（Job 已删等脏数据）。
        return new Map(
          ids
            .filter((id) => id !== "job-orphan")
            .map((id) => [id, `title-${id}`]),
        );
      },
    },
    claims: {
      async listOperatorQueue() {
        calls.listOperatorQueue += 1;
        return [...claims];
      },
      async listAllForOperator() {
        calls.listAllForOperator += 1;
        return [...claims];
      },
      async getForOperator(claimId: string) {
        calls.getForOperator += 1;
        const found = claims.find((item) => item.id === claimId);
        if (found === undefined) {
          return undefined;
        }
        const repair = REPAIR_BY_CLAIM.get(claimId);
        return repair === undefined
          ? { claim: found }
          : { claim: found, repair };
      },
    },
  };
}

const REPAIR_BY_CLAIM = new Map<string, WarrantyRepair>([
  [
    "c-reassigned",
    {
      id: "repair-1",
      claimId: "c-reassigned",
      jobId: "job-c-reassigned",
      workerId: "worker-2",
      fee: 8000,
      status: "assigned" as const,
      assignedBy: "operator-1",
      assignedAt: T0,
    },
  ],
]);

describe("listWarrantyClaimRows（view=queue，默认）", () => {
  it("行字段齐、按提出时间倒序；listOperatorQueue 与 getJobTitles 各 1 次", async () => {
    const claims = [
      claim("c-old", { raisedAt: new Date(T0.getTime() + 60_000) }),
      claim("c-refused", {
        raisedAt: new Date(T0.getTime() + 3_600_000),
        status: "refused",
      }),
      claim("c-timedOut", { status: "timedOut" }),
      claim("c-reassigned", {
        jobId: "job-orphan",
        status: "reassigned",
        requesterId: "requester-9",
        workerId: "worker-9",
      }),
    ];
    const { calls, titleIdBatches, repo, claims: facade } =
      countingDeps(claims);

    const rows = await listWarrantyClaimRows(repo, facade, "queue");

    expect(calls).toEqual({
      listOperatorQueue: 1,
      listAllForOperator: 0,
      getForOperator: 0,
      getJobTitles: 1,
    });
    // 标题一次查齐：每行的 jobId 都在同一批入参里（排序之前查，按传入顺序）
    expect(titleIdBatches).toEqual([
      ["job-c-old", "job-c-refused", "job-c-timedOut", "job-orphan"],
    ]);
    expect(rows).toEqual([
      {
        claimId: "c-refused",
        jobId: "job-c-refused",
        title: "title-job-c-refused",
        requesterId: "requester-1",
        workerId: "worker-1",
        status: "refused",
        raisedAt: new Date(T0.getTime() + 3_600_000),
      },
      // raisedAt 相同的三张保持传入顺序（稳定排序）
      {
        claimId: "c-old",
        jobId: "job-c-old",
        title: "title-job-c-old",
        requesterId: "requester-1",
        workerId: "worker-1",
        status: "refused",
        raisedAt: new Date(T0.getTime() + 60_000),
      },
      {
        claimId: "c-timedOut",
        jobId: "job-c-timedOut",
        title: "title-job-c-timedOut",
        requesterId: "requester-1",
        workerId: "worker-1",
        status: "timedOut",
        raisedAt: T0,
      },
      // Job 已删等脏数据：标题回落 jobId，不让整页 500
      {
        claimId: "c-reassigned",
        jobId: "job-orphan",
        title: "job-orphan",
        requesterId: "requester-9",
        workerId: "worker-9",
        status: "reassigned",
        raisedAt: T0,
      },
    ]);
  });

  it("队列外的状态（open / closed 等）不出行", async () => {
    const claims = [
      claim("c-open", { status: "open" }),
      claim("c-closed", { status: "closed" }),
      claim("c-refused"),
    ];
    const { repo, claims: facade } = countingDeps(claims);

    const rows = await listWarrantyClaimRows(repo, facade, "queue");

    // 先断言恰好一行，下面的「不出现」才有定位（#1101）
    expect(rows).toHaveLength(1);
    expect(rows[0]?.claimId).toBe("c-refused");
  });

  it("数据量变大（1 条 → 60 条）：查库次数不变", async () => {
    const one = countingDeps([claim("c-1")]);
    const many = countingDeps(
      Array.from({ length: 60 }, (_, i) =>
        claim(`c-${i}`, { raisedAt: new Date(T0.getTime() + i * 1000) }),
      ),
    );

    const oneRows = await listWarrantyClaimRows(one.repo, one.claims, "queue");
    const manyRows = await listWarrantyClaimRows(many.repo, many.claims, "queue");

    expect(oneRows).toHaveLength(1);
    expect(manyRows).toHaveLength(60);
    expect(one.calls).toEqual({
      listOperatorQueue: 1,
      listAllForOperator: 0,
      getForOperator: 0,
      getJobTitles: 1,
    });
    expect(many.calls).toEqual({
      listOperatorQueue: 1,
      listAllForOperator: 0,
      getForOperator: 0,
      getJobTitles: 1,
    });
    // 多条时仍按提出时间倒序：最新的在最上
    expect(manyRows[0]?.claimId).toBe("c-59");
    expect(manyRows.at(-1)?.claimId).toBe("c-0");
  });

  it("没有行时不查标题", async () => {
    const { calls, repo, claims } = countingDeps([]);

    const rows = await listWarrantyClaimRows(repo, claims, "queue");

    expect(rows).toEqual([]);
    expect(calls).toEqual({
      listOperatorQueue: 1,
      listAllForOperator: 0,
      getForOperator: 0,
      getJobTitles: 0,
    });
  });
});

describe("listWarrantyClaimRows（view=all，#2950）", () => {
  it("九种状态的 Claim 都出行、状态原样带出，按提出时间倒序；listAllForOperator 与 getJobTitles 各 1 次、不走 listOperatorQueue", async () => {
    const raisedAts: WarrantyClaimStatus[] = [
      "open",
      "accepted",
      "repairSubmitted",
      "closed",
      "refused",
      "timedOut",
      "guaranteed",
      "recoveryEscalated",
      "reassigned",
    ];
    const claims = raisedAts.map((status, index) =>
      claim(`c-${status}`, {
        status,
        raisedAt: new Date(T0.getTime() + index * 60_000),
      }),
    );
    const { calls, repo, claims: facade } = countingDeps(claims);

    const rows = await listWarrantyClaimRows(repo, facade, "all");

    expect(calls).toEqual({
      listOperatorQueue: 0,
      listAllForOperator: 1,
      getForOperator: 0,
      getJobTitles: 1,
    });
    expect(rows).toHaveLength(9);
    // 队列外的状态也在行里，状态原样带出（页面按它出文案）。
    expect(rows.map((row) => [row.claimId, row.status])).toEqual(
      raisedAts
        .map((status, index) => [`c-${status}`, status])
        .reverse(),
    );
  });

  it("没有行时不查标题", async () => {
    const { calls, repo, claims } = countingDeps([]);

    const rows = await listWarrantyClaimRows(repo, claims, "all");

    expect(rows).toEqual([]);
    expect(calls).toEqual({
      listOperatorQueue: 0,
      listAllForOperator: 1,
      getForOperator: 0,
      getJobTitles: 0,
    });
  });
});

describe("loadWarrantyClaimDetail", () => {
  it("Claim 与返修单原样带出，标题一次查齐；没有返修单时不带 repair", async () => {
    const reassigned = claim("c-reassigned", { status: "reassigned" });
    const refused = claim("c-refused");
    const { calls, titleIdBatches, repo, claims } = countingDeps([
      reassigned,
      refused,
    ]);

    const withRepair = await loadWarrantyClaimDetail(repo, claims, "c-reassigned");
    const withoutRepair = await loadWarrantyClaimDetail(repo, claims, "c-refused");

    expect(withRepair?.claim).toEqual(reassigned);
    expect(withRepair?.title).toBe("title-job-c-reassigned");
    expect(withRepair?.repair).toEqual(REPAIR_BY_CLAIM.get("c-reassigned"));
    expect(withoutRepair).toEqual({
      claim: refused,
      title: "title-job-c-refused",
    });
    expect(calls).toEqual({
      listOperatorQueue: 0,
      listAllForOperator: 0,
      getForOperator: 2,
      getJobTitles: 2,
    });
    expect(titleIdBatches).toEqual([["job-c-reassigned"], ["job-c-refused"]]);
  });

  it("Claim 不存在：返回 undefined，不查标题", async () => {
    const { calls, repo, claims } = countingDeps([claim("c-refused")]);

    const detail = await loadWarrantyClaimDetail(repo, claims, "no-such-claim");

    expect(detail).toBeUndefined();
    expect(calls).toEqual({
      listOperatorQueue: 0,
      listAllForOperator: 0,
      getForOperator: 1,
      getJobTitles: 0,
    });
  });
});

describe("claimStatusLabelKey / repairStatusLabelKey（状态文案键）", () => {
  it("队列的三种状态各有文案键", () => {
    expect(claimStatusLabelKey("refused")).toBe(
      "operator.warranty.claimStatus.refused",
    );
    expect(claimStatusLabelKey("timedOut")).toBe(
      "operator.warranty.claimStatus.timedOut",
    );
    expect(claimStatusLabelKey("reassigned")).toBe(
      "operator.warranty.claimStatus.reassigned",
    );
  });

  // #2950 起九种状态全覆盖（全部视图与详情页都要出文案）：每种状态有键、
  // 且键互不相同。ALL_WARRANTY_CLAIM_STATUSES 与 WarrantyClaimStatus 的
  // 一致性在 core 用类型断言守住；这里运行时再核一遍两处（键表与状态
  // 清单）都没有漏。
  it("九种状态各有文案键，键互不相同，与 core 的全状态清单一致", () => {
    const keys = ALL_WARRANTY_CLAIM_STATUSES.map(claimStatusLabelKey);
    expect(new Set(ALL_WARRANTY_CLAIM_STATUSES).size).toBe(9);
    expect(new Set(keys).size).toBe(9);
    for (const key of keys) {
      expect(key).toMatch(/^operator\.warranty\.claimStatus\./);
    }
    // 队列三种状态的键名与状态同名（detailStatus 之外的老约定）。
    expect(claimStatusLabelKey("refused")).toBe(
      "operator.warranty.claimStatus.refused",
    );
    expect(claimStatusLabelKey("timedOut")).toBe(
      "operator.warranty.claimStatus.timedOut",
    );
    expect(claimStatusLabelKey("reassigned")).toBe(
      "operator.warranty.claimStatus.reassigned",
    );
  });

  it("返修单的五种状态各有文案键", () => {
    expect(repairStatusLabelKey("assigned")).toBe(
      "operator.warranty.repair.status.assigned",
    );
    expect(repairStatusLabelKey("submitted")).toBe(
      "operator.warranty.repair.status.submitted",
    );
    expect(repairStatusLabelKey("completed")).toBe(
      "operator.warranty.repair.status.completed",
    );
    expect(repairStatusLabelKey("timedOut")).toBe(
      "operator.warranty.repair.status.timedOut",
    );
    expect(repairStatusLabelKey("cancelled")).toBe(
      "operator.warranty.repair.status.cancelled",
    );
  });
});

describe("parseClaimView（?view= 白名单）", () => {
  it("只认 all：返回 all", () => {
    expect(parseClaimView("all")).toBe("all");
  });

  // 白名单外的值一律回落默认队列，不回 400（写法照 parseStatusFilter 的
  // 用例口径）。
  it.each([
    ["缺省（null）", null],
    ["空串", ""],
    ["只有空白", " all "],
    ["大小写不对", "ALL"],
    ["别的词", "history"],
    ["数字", 1],
    ["数组", ["all"]],
    ["对象", {}],
  ])("%s：回落 queue", (_label, value) => {
    expect(parseClaimView(value)).toBe("queue");
  });
});

describe("supportedLang（用户内容的原文语言）", () => {
  it("只认 en / zh-CN：返回该语言", () => {
    expect(supportedLang("en")).toBe("en");
    expect(supportedLang("zh-CN")).toBe("zh-CN");
  });

  // 与 resolveLang 不同：未知语言不回落 en，免得把未知语言的说明标成
  // 英文；大小写、空白、区域变体都不做归一。
  it.each([
    ["fr（不支持的语言）", "fr"],
    ["EN（大小写不对）", "EN"],
    ["zh-cn（大小写不对）", "zh-cn"],
    ["\" en \"（带空白）", " en "],
    ["en-US（区域变体）", "en-US"],
    ["空串", ""],
    ["zh-TW（已下线的界面语言）", "zh-TW"],
  ])("%s：返回 undefined，不回落 en", (_label, value) => {
    expect(supportedLang(value)).toBeUndefined();
  });
});
