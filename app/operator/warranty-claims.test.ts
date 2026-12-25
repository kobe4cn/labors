// listWarrantyClaimRows / loadWarrantyClaimDetail 的契约（#1544，质保
// 4a/6）：行按提出时间倒序、只有队列内的三种状态、标题取不到回落 jobId；
// 查库次数固定，不随 Claim 数量增长（#1544 验收标准 3，写法照
// app/operator/disputes.test.ts 的「查库次数固定」）。
import { describe, expect, it } from "vitest";

import type {
  OperatorQueueClaimStatus,
  WarrantyClaim,
  WarrantyRepair,
} from "../core/warranty-claim";
import {
  claimStatusLabelKey,
  listWarrantyClaimRows,
  loadWarrantyClaimDetail,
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
  const calls = { listOperatorQueue: 0, getForOperator: 0, getJobTitles: 0 };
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

describe("listWarrantyClaimRows", () => {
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

    const rows = await listWarrantyClaimRows(repo, facade);

    expect(calls).toEqual({
      listOperatorQueue: 1,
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

    const rows = await listWarrantyClaimRows(repo, facade);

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

    const oneRows = await listWarrantyClaimRows(one.repo, one.claims);
    const manyRows = await listWarrantyClaimRows(many.repo, many.claims);

    expect(oneRows).toHaveLength(1);
    expect(manyRows).toHaveLength(60);
    expect(one.calls).toEqual({ listOperatorQueue: 1, getForOperator: 0, getJobTitles: 1 });
    expect(many.calls).toEqual({ listOperatorQueue: 1, getForOperator: 0, getJobTitles: 1 });
    // 多条时仍按提出时间倒序：最新的在最上
    expect(manyRows[0]?.claimId).toBe("c-59");
    expect(manyRows.at(-1)?.claimId).toBe("c-0");
  });

  it("没有行时不查标题", async () => {
    const { calls, repo, claims } = countingDeps([]);

    const rows = await listWarrantyClaimRows(repo, claims);

    expect(rows).toEqual([]);
    expect(calls).toEqual({ listOperatorQueue: 1, getForOperator: 0, getJobTitles: 0 });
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
    expect(calls).toEqual({ listOperatorQueue: 0, getForOperator: 2, getJobTitles: 2 });
    expect(titleIdBatches).toEqual([["job-c-reassigned"], ["job-c-refused"]]);
  });

  it("Claim 不存在：返回 undefined，不查标题", async () => {
    const { calls, repo, claims } = countingDeps([claim("c-refused")]);

    const detail = await loadWarrantyClaimDetail(repo, claims, "no-such-claim");

    expect(detail).toBeUndefined();
    expect(calls).toEqual({ listOperatorQueue: 0, getForOperator: 1, getJobTitles: 0 });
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

  // 详情页用 store.get 取，可能拿到队列外的 Claim：那几种状态没有文案，
  // 返回 undefined，页面不出状态行（不自己造词，留给 #1546 / #1337）。
  // satisfies 逼着这张表列全：以后 Claim 加了新状态而没归进队列，这里
  // 类型报错。
  const OUTSIDE_QUEUE = {
    open: true,
    accepted: true,
    repairSubmitted: true,
    closed: true,
    guaranteed: true,
    recoveryEscalated: true,
  } as const satisfies Record<
    Exclude<WarrantyClaim["status"], OperatorQueueClaimStatus>,
    true
  >;

  it("队列外的六种状态没有文案键", () => {
    for (const status of Object.keys(OUTSIDE_QUEUE) as WarrantyClaim["status"][]) {
      expect(claimStatusLabelKey(status)).toBeUndefined();
    }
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
