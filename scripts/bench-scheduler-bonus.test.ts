// bench-scheduler-bonus 的纯函数单测（#3622）：压测脚本本身不跑进 CI、
// 要真库才能起，这里只锁参数解析与目标核对的边界——脚本重跑一遍很贵，
// 参数与达标判定的坑要在单测里挡住。
import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  assertBonusCandidatesPresent,
  evaluateTargets,
  firstErrorReport,
  parseBenchArgs,
  type BenchArgs,
  type BenchVerdict,
} from "./bench-scheduler-bonus";
import type { RoundSummary } from "./bench-worker-jobs";

/** RoundSummary 的测试固定件：p50 / p95 / max 都给达标值，单测按需覆盖。 */
function bonusSummary(overrides: Partial<RoundSummary> = {}): RoundSummary {
  return {
    count: 60,
    p50: 300,
    p95: 900,
    max: 1_200,
    errors: 0,
    bytesP95: undefined,
    bytesMax: undefined,
    ...overrides,
  };
}

describe("parseBenchArgs", () => {
  it("无参数时用默认值：5 轮、并发 60", () => {
    expect(parseBenchArgs([])).toEqual<BenchArgs>({
      rounds: 5,
      concurrency: 60,
    });
  });

  it("--rounds / --concurrency 都吃", () => {
    expect(
      parseBenchArgs(["--rounds", "3", "--concurrency", "20"]),
    ).toEqual<BenchArgs>({ rounds: 3, concurrency: 20 });
  });

  it.each([
    { label: "缺值", argv: ["--rounds"] },
    { label: "值是另一个旗标", argv: ["--rounds", "--concurrency"] },
    { label: "零", argv: ["--rounds", "0"] },
    { label: "负数", argv: ["--rounds", "-1"] },
    { label: "小数", argv: ["--concurrency", "1.5"] },
    { label: "非数字", argv: ["--concurrency", "many"] },
    { label: "前导零", argv: ["--rounds", "05"] },
    { label: "未知旗标", argv: ["--jobs", "10"] },
  ])("非法参数 $label → 抛错", ({ argv }) => {
    expect(() => parseBenchArgs(argv)).toThrow();
  });
});

describe("evaluateTargets", () => {
  it("全部达标 → pass，problems 为空", () => {
    const verdict = evaluateTargets(800, bonusSummary());
    expect(verdict).toEqual<BenchVerdict>({ pass: true, problems: [] });
  });

  it("空闲一轮中位数正好 1 秒 → 不达标（目标严格小于）", () => {
    const verdict = evaluateTargets(1_000, bonusSummary());
    expect(verdict.pass).toBe(false);
    expect(verdict.problems.some((p) => p.includes("1 秒") || p.includes("1000ms"))).toBe(
      true,
    );
  });

  it("p95 正好 2 秒 → 不达标（目标严格小于）", () => {
    const verdict = evaluateTargets(900, bonusSummary({ p95: 2_000 }));
    expect(verdict.pass).toBe(false);
    expect(verdict.problems).toHaveLength(1);
    expect(verdict.problems[0]).toContain("p95");
  });

  it("有错误 → 不达标，错误数为 0 才算过", () => {
    const verdict = evaluateTargets(900, bonusSummary({ errors: 2 }));
    expect(verdict.pass).toBe(false);
    expect(verdict.problems).toHaveLength(1);
    expect(verdict.problems[0]).toContain("2 次错误");
  });

  it("没有样本（rounds 0 / 全错）→ 逐项报缺样本", () => {
    const verdict = evaluateTargets(undefined, bonusSummary({ p95: undefined }));
    expect(verdict.pass).toBe(false);
    expect(verdict.problems).toHaveLength(2);
  });

  it("多项不达标时 problems 全列出", () => {
    const verdict = evaluateTargets(1_500, bonusSummary({ p95: 3_000, errors: 1 }));
    expect(verdict.pass).toBe(false);
    expect(verdict.problems).toHaveLength(3);
  });
});

describe("assertBonusCandidatesPresent（防空过，review 意见 1）", () => {
  it("候选 0 行 → 抛错，不让压测在空名单上测出漂亮数字", () => {
    expect(() => assertBonusCandidatesPresent(0)).toThrow(
      "奖金候选名单为 0 行：造数没让任何 Worker 成为候选，奖金页的耗时测不到 getReliabilities 那条路径，压测中止",
    );
  });

  it.each([1, 400])("候选 %i 行 → 放行", (rows) => {
    expect(() => assertBonusCandidatesPresent(rows)).not.toThrow();
  });
});

describe("firstErrorReport（首个错误带栈帧、不带参数，review 意见 2）", () => {
  it("Drizzle 查询失败：有 cause 原因与 `    at ` 栈帧，没有查询参数", () => {
    const error = new DrizzleQueryError(
      'select "id" from "jobs" where "jobs"."id" in ($1, $2)',
      ["bench-secret-00001", "bench-secret-00002"],
      new Error("timeout exceeded when trying to connect"),
    );
    const report = firstErrorReport(error);
    expect(report).toContain('select "id" from "jobs"');
    expect(report).toContain("timeout exceeded when trying to connect");
    expect(report).toMatch(/\n {4}at /);
    expect(report).not.toContain("bench-secret");
    expect(report).not.toContain("params:");
  });

  it("普通 Error：带 message、cause 链与栈帧", () => {
    const error = new Error("outer", { cause: new Error("inner reason") });
    const report = firstErrorReport(error);
    expect(report).toContain("outer");
    expect(report).toContain("inner reason");
    expect(report).toMatch(/\n {4}at /);
  });
});
