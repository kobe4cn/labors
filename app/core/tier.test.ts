// Tier 规则计算与校验的单元测试（#481）：tierOf 只做纯计算（卡线
// 用例对应验收标准），validateTierRules 逐类挡非法输入。

import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import type { TierRule, WorkerCredential, WorkerTierStats } from "./ports";
import {
  DEFAULT_TIER_RULES,
  TIERS,
  TierRulesInvalidError,
  tierForWorker,
  tierOf,
  validateTierRules,
} from "./tier";

const RULES: TierRule[] = DEFAULT_TIER_RULES.map((rule) => ({ ...rule }));

it("TIERS 按低到高排列，默认规则与之同序", () => {
  expect(TIERS).toEqual(["newcomer", "skilled", "senior", "certified"]);
  expect(DEFAULT_TIER_RULES.map((rule) => rule.tier)).toEqual([...TIERS]);
});

function stats(partial: Partial<WorkerTierStats> = {}): WorkerTierStats {
  return { completedJobs: 0, averageRating: null, ratingCount: 0, ...partial };
}

describe("tierOf（条件全部满足的最高一档）", () => {
  it("完成单数卡线：差一单不升（9 单是 newcomer），刚好达到就升（10 单是 skilled）", () => {
    expect(tierOf(stats({ completedJobs: 9, averageRating: 4 }), RULES, false).tier).toBe("newcomer");
    expect(
      tierOf(stats({ completedJobs: 10, averageRating: 4 }), RULES, false).tier,
    ).toBe("skilled");
  });

  it("平均分卡在 skilled 门槛：差 0.1 分不升（3.9 分是 newcomer），刚好 4.0 升 skilled", () => {
    expect(
      tierOf(stats({ completedJobs: 10, averageRating: 3.9 }), RULES, false)
        .tier,
    ).toBe("newcomer");
    expect(
      tierOf(stats({ completedJobs: 10, averageRating: 4.0 }), RULES, false)
        .tier,
    ).toBe("skilled");
  });

  it("平均分卡线：4.4 分停在 skilled，刚好 4.5 升 senior", () => {
    expect(
      tierOf(stats({ completedJobs: 50, averageRating: 4.4 }), RULES, false)
        .tier,
    ).toBe("skilled");
    expect(
      tierOf(stats({ completedJobs: 50, averageRating: 4.5 }), RULES, false)
        .tier,
    ).toBe("senior");
  });

  it("要求 Credential 的档在 hasCredential=false 时达不到：50 单 4.5 分仍是 senior，true 才到 certified", () => {
    const reached = stats({ completedJobs: 50, averageRating: 4.5 });
    expect(tierOf(reached, RULES, false).tier).toBe("senior");
    expect(tierOf(reached, RULES, true).tier).toBe("certified");
  });

  it("平均分为 null 时只能拿到不要求平均分的档（默认规则下是 newcomer）", () => {
    expect(
      tierOf(stats({ completedJobs: 60, averageRating: null }), RULES, true)
        .tier,
    ).toBe("newcomer");
  });

  it("返回所用统计原样，并给出下一档的条件；已是最高档时没有 next", () => {
    const current = stats({ completedJobs: 5, averageRating: 4.8, ratingCount: 5 });
    expect(tierOf(current, RULES, false)).toEqual({
      tier: "newcomer",
      stats: current,
      next: {
        tier: "skilled",
        minCompletedJobs: 10,
        minAverageRating: 4,
        requiresCredential: false,
      },
    });
    const top = stats({ completedJobs: 50, averageRating: 4.5, ratingCount: 60 });
    expect(tierOf(top, RULES, true)).toEqual({
      tier: "certified",
      stats: top,
    });
  });
});

describe("validateTierRules（非法规则一律拒绝）", () => {
  it("默认规则通过，按档位从低到高返回副本", () => {
    expect(validateTierRules(RULES)).toEqual(RULES);
    // 乱序传入也归一化成从低到高
    expect(validateTierRules([...RULES].reverse())).toEqual(RULES);
    // 返回的是副本：改它不动入参
    const input = RULES.map((rule) => ({ ...rule }));
    validateTierRules(input)[0].minCompletedJobs = 99;
    expect(input[0].minCompletedJobs).toBe(RULES[0].minCompletedJobs);
  });

  it.each([
    ["缺一档", RULES.slice(0, 3)],
    ["档位重复（skilled 出现两次、缺 senior）", [RULES[0], RULES[1], RULES[1], RULES[3]]],
    ["minCompletedJobs 非整数", withRule(RULES, "skilled", { minCompletedJobs: 10.5 })],
    ["minCompletedJobs 为负数", withRule(RULES, "newcomer", { minCompletedJobs: -1 })],
    ["并发上限小于 1", withRule(RULES, "newcomer", { maxConcurrentAssignments: 0 })],
    ["并发上限非整数", withRule(RULES, "newcomer", { maxConcurrentAssignments: 1.5 })],
    ["minCompletedJobs 超出 int32", withRule(RULES, "certified", { minCompletedJobs: 2 ** 31 })],
    ["并发上限超出 int32", withRule(RULES, "certified", { maxConcurrentAssignments: 2 ** 31 })],
    ["平均分高于 5", withRule(RULES, "skilled", { minAverageRating: 5.5 })],
    ["平均分低于 1", withRule(RULES, "skilled", { minAverageRating: 0.5 })],
    ["平均分不是数字也不是 null", withRule(RULES, "skilled", { minAverageRating: "4.0" as unknown as number })],
    ["requiresCredential 非布尔", withRule(RULES, "skilled", { requiresCredential: "yes" as unknown as boolean })],
    ["高一档完成单数门槛低于低一档", withRule(RULES, "senior", { minCompletedJobs: 9 })],
    ["高一档平均分门槛低于低一档", withRule(RULES, "senior", { minAverageRating: 3.9 })],
    ["低一档有平均分门槛、高一档取消（null）", withRule(RULES, "senior", { minAverageRating: null })],
    ["高一档 requiresCredential 降为 false 而低一档为 true", withRule(RULES, "skilled", { requiresCredential: true })],
    ["newcomer 完成单数门槛非 0", withRule(RULES, "newcomer", { minCompletedJobs: 1 })],
    ["newcomer 平均分门槛非 null", withRule(RULES, "newcomer", { minAverageRating: 3.5 })],
    ["newcomer 要求 Credential", withRule(RULES, "newcomer", { requiresCredential: true })],
  ])("%s：抛错", (_label, input) => {
    expect(() => validateTierRules(input)).toThrow(TierRulesInvalidError);
  });

  it("requiresCredential 单调不减：低一档要求、高一档也要求，仍通过", () => {
    // 默认只有 certified 要求；把 skilled、senior 也提上来是抬高门槛，
    // 不降，合法。
    const lifted = RULES.map((rule) =>
      rule.tier === "newcomer" ? rule : { ...rule, requiresCredential: true },
    );
    expect(validateTierRules(lifted)).toEqual(lifted);
  });

  it("非数组输入（null、对象、字符串）抛错", () => {
    expect(() => validateTierRules(null)).toThrow();
    expect(() => validateTierRules({})).toThrow();
    expect(() => validateTierRules("newcomer")).toThrow();
  });

  it("规则条数不是四条（多一条未知档）抛错", () => {
    expect(() =>
      validateTierRules([...RULES, { ...RULES[0], tier: "gold" as never }]),
    ).toThrow();
  });

  // 平均分列是 numeric(2,1)：两位小数在 PG 会被悄悄四舍五入、内存 fake
  // 原样存，两边会分叉，校验层直接挡掉。
  it("平均分多于一位小数抛错（列是 numeric(2,1)，挡 fake 与 PG 的静默分叉）", () => {
    expect(() =>
      validateTierRules(withRule(RULES, "skilled", { minAverageRating: 4.25 })),
    ).toThrow();
  });

  // tier 是唯一的字符串字段，外部输入（Operator 配置页，后续子票）经
  // 它进来：共用的恶意输入类别逐个挡（都按「未知档位」拒绝）。
  describe("tier 字段挡恶意输入", () => {
    it.each(controlChars)("控制字符（$label）", ({ value }) => {
      expect(() =>
        validateTierRules(withRule(RULES, "skilled", { tier: value as never })),
      ).toThrow();
    });
    it.each(slashBackslash)("斜杠与反斜杠（$label）", ({ value }) => {
      expect(() =>
        validateTierRules(withRule(RULES, "skilled", { tier: value as never })),
      ).toThrow();
    });
    it.each(protocolAndAt)("协议与 @（$label）", ({ value }) => {
      expect(() =>
        validateTierRules(withRule(RULES, "skilled", { tier: value as never })),
      ).toThrow();
    });
    it.each(nonAsciiLookalikes)("非 ASCII 近形字符（$label）", ({ value }) => {
      expect(() =>
        validateTierRules(withRule(RULES, "skilled", { tier: value as never })),
      ).toThrow();
    });
    it.each(emptyAndLong)("空串与超长串（$label）", ({ value }) => {
      expect(() =>
        validateTierRules(withRule(RULES, "skilled", { tier: value as never })),
      ).toThrow();
    });
    it.each(nonStrings)("非字符串（$label）", ({ value }) => {
      expect(() =>
        validateTierRules(withRule(RULES, "skilled", { tier: value as never })),
      ).toThrow();
    });
  });
});

describe("tierForWorker", () => {
  // 判定时刻固定：Credential 的有效性在读取时按传入的 now 判定
  //（#14 决定 3），过期与否只随 now 变化，不改写记录。
  const NOW = new Date("2026-12-08T08:00:00.000Z");
  const DAY_MS = 24 * 3600_000;

  /** 一条 Credential（照 credential.test.ts 的 verifiedCredential，那个
   * helper 没导出，这里放本地的）：partial 覆盖用例关心的字段。 */
  function credential(
    partial: Partial<WorkerCredential> = {},
  ): WorkerCredential {
    return {
      id: "wc-1",
      workerId: "worker-1",
      typeId: "electrician",
      licenceNumber: "EW-1234567",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + DAY_MS),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
      ...partial,
    };
  }

  /** 桩仓库：worker-1 的统计满足默认规则下 senior / certified 的门槛
   *（50 单、4.5 分），差别只在 Credential。 */
  function repoWith(credentials: WorkerCredential[]) {
    return {
      listTierRules: async () => RULES,
      workerTierStats: async (workerId: string) =>
        workerId === "worker-1"
          ? stats({ completedJobs: 50, averageRating: 4.5, ratingCount: 60 })
          : stats(),
      listWorkerCredentials: async (workerId: string) =>
        workerId === "worker-1" ? credentials : [],
    };
  }

  it("从仓库取规则、统计与 Credential 合成判定：无 Credential 时 50 单 4.5 分停在 senior", async () => {
    const repo = repoWith([]);
    expect(await tierForWorker(repo, "worker-1", NOW)).toEqual({
      tier: "senior",
      stats: { completedJobs: 50, averageRating: 4.5, ratingCount: 60 },
      // #978：顺带带回当前档的规则，Grab 不再单独读一次 listTierRules
      rule: RULES.find((rule) => rule.tier === "senior"),
      next: {
        tier: "certified",
        minCompletedJobs: 50,
        minAverageRating: 4.5,
        requiresCredential: true,
      },
    });
    expect((await tierForWorker(repo, "worker-2", NOW)).tier).toBe("newcomer");
  });

  it("有效 Credential（verified 且未过期）：同样的统计升到 certified，结果不带 Credential 明细", async () => {
    const repo = repoWith([credential()]);
    // toEqual 全量比对：licenceNumber、photoRef 等隐私字段混进结果会红
    expect(await tierForWorker(repo, "worker-1", NOW)).toEqual({
      tier: "certified",
      stats: { completedJobs: 50, averageRating: 4.5, ratingCount: 60 },
      rule: RULES.find((rule) => rule.tier === "certified"),
    });
  });

  it("Credential 过期回落到下一档：到期那一刻（expiresAt === now）即失效，早于 now 同样", async () => {
    const atDeadline = repoWith([credential({ expiresAt: NOW })]);
    expect((await tierForWorker(atDeadline, "worker-1", NOW)).tier).toBe(
      "senior",
    );
    const expired = repoWith([
      credential({ expiresAt: new Date(NOW.getTime() - DAY_MS) }),
    ]);
    expect((await tierForWorker(expired, "worker-1", NOW)).tier).toBe("senior");
  });

  it.each(["pending", "rejected"] as const)(
    "未核验（%s）回落 senior：故意带上未到的 expiresAt，证明挡它的是状态检查",
    async (status) => {
      const repo = repoWith([credential({ status })]);
      expect((await tierForWorker(repo, "worker-1", NOW)).tier).toBe("senior");
    },
  );

  it("同一 Worker 既有过期记录又有有效记录：按有效的算 certified", async () => {
    const repo = repoWith([
      credential({ id: "wc-expired", expiresAt: new Date(NOW.getTime() - DAY_MS) }),
      credential({ id: "wc-valid", expiresAt: new Date(NOW.getTime() + DAY_MS) }),
    ]);
    expect((await tierForWorker(repo, "worker-1", NOW)).tier).toBe("certified");
  });
});

/** 替换一档规则的部分字段，其余照抄（测试构造非法输入用）。 */
function withRule(
  rules: TierRule[],
  tier: string,
  patch: Partial<TierRule>,
): TierRule[] {
  return rules.map((rule) =>
    rule.tier === tier ? { ...rule, ...patch } : rule,
  );
}
