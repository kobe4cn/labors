// bench-scheduler-bonus 的纯函数单测（#3622）：压测脚本本身不跑进 CI、
// 要真库才能起，这里只锁参数解析与目标核对的边界——脚本重跑一遍很贵，
// 参数与达标判定的坑要在单测里挡住。
import { readFileSync } from "node:fs";
import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  assertBonusCandidatesPresent,
  evaluateTargets,
  firstErrorReport,
  formatMethodTimings,
  parseBenchArgs,
  timingProxy,
  type BenchArgs,
  type BenchVerdict,
  type MethodTiming,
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

  it("并发不是 60 时按同一组阈值判定，不要求凑满 60（判定随 --concurrency 走，#3865）", () => {
    const five = (overrides: Partial<RoundSummary> = {}): RoundSummary =>
      bonusSummary({ count: 5, ...overrides });
    expect(evaluateTargets(53, five({ p50: 1_613, p95: 1_896, max: 1_896 }))).toEqual<
      BenchVerdict
    >({ pass: true, problems: [] });
    const verdict = evaluateTargets(53, five({ p50: 1_658, p95: 2_145, max: 2_145 }));
    expect(verdict.pass).toBe(false);
    expect(verdict.problems).toHaveLength(1);
    expect(verdict.problems[0]).toContain("p95");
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

// 逐方法计时（#3860，#3789 拆 1）：串行预检那张表是后面几个子议题把耗时
// 对到数据源方法上的依据，调用次数、累计耗时和降序都要锁住。
describe("timingProxy（逐方法计时）", () => {
  /** 每读一次走 1ms 的假时钟：计时不依赖真实耗时。 */
  function fakeClock(): () => number {
    let now = 0;
    return () => {
      now += 1;
      return now;
    };
  }

  it("按数据源 + 方法累加调用次数与耗时；调用照常透传参数、以原对象为 this", async () => {
    class Source {
      #base = 100;
      label = "repo";
      async add(n: number): Promise<number> {
        return this.#base + n;
      }
      syncBase(): number {
        return this.#base;
      }
    }
    const stats: MethodTiming[] = [];
    const proxy = timingProxy("repo", new Source(), stats, fakeClock());

    expect(await proxy.add(1)).toBe(101);
    expect(await proxy.add(2)).toBe(102);
    // 同步方法照常同步返回（不变成 Promise）。
    expect(proxy.syncBase()).toBe(100);
    // 不是函数的属性原样读，不计数。
    expect(proxy.label).toBe("repo");

    expect(stats).toEqual([
      { source: "repo", method: "add", calls: 2, ms: 2 },
      { source: "repo", method: "syncBase", calls: 1, ms: 1 },
    ]);
  });

  it("不注入时钟时用 performance.now：调用照常返回，耗时是非负的有限数", async () => {
    const stats: MethodTiming[] = [];
    const proxy = timingProxy("repo", { read: async () => "ok" }, stats);

    expect(await proxy.read()).toBe("ok");
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ source: "repo", method: "read", calls: 1 });
    expect(Number.isFinite(stats[0].ms)).toBe(true);
    expect(stats[0].ms).toBeGreaterThanOrEqual(0);
  });

  it("失败的那次也计时：同步抛错照常抛、异步拒绝照常拒绝", async () => {
    class Source {
      async reject(): Promise<never> {
        throw new Error("async boom");
      }
      throwSync(): never {
        throw new TypeError("sync boom");
      }
    }
    const stats: MethodTiming[] = [];
    const proxy = timingProxy("disputes", new Source(), stats, fakeClock());

    await expect(proxy.reject()).rejects.toThrow("async boom");
    expect(() => proxy.throwSync()).toThrow("sync boom");

    expect(stats).toEqual([
      { source: "disputes", method: "reject", calls: 1, ms: 1 },
      { source: "disputes", method: "throwSync", calls: 1, ms: 1 },
    ]);
  });

  it("几个数据源各记各的：同名方法不串账", async () => {
    const stats: MethodTiming[] = [];
    const repo = timingProxy("repo", { read: async () => 1 }, stats, fakeClock());
    const marketplace = timingProxy(
      "marketplace",
      { read: async () => 2 },
      stats,
      fakeClock(),
    );
    await repo.read();
    await repo.read();
    await marketplace.read();

    expect(stats).toEqual([
      { source: "repo", method: "read", calls: 2, ms: 2 },
      { source: "marketplace", method: "read", calls: 1, ms: 1 },
    ]);
  });
});

describe("formatMethodTimings", () => {
  it("每行一个 数据源.方法：调用次数与累计耗时（一位小数），按累计耗时降序", () => {
    const lines = formatMethodTimings([
      { source: "repo", method: "getJobsByIds", calls: 2, ms: 12.34 },
      { source: "marketplace", method: "getReliabilities", calls: 1, ms: 1_500 },
      { source: "disputes", method: "overturnedNoShowAssignmentIds", calls: 1, ms: 300.5 },
    ]);
    expect(lines).toBe(
      [
        "  marketplace.getReliabilities：1 次，累计 1500.0ms",
        "  disputes.overturnedNoShowAssignmentIds：1 次，累计 300.5ms",
        "  repo.getJobsByIds：2 次，累计 12.3ms",
      ].join("\n"),
    );
  });

  it("累计耗时相同的按 数据源.方法 排，输出稳定；没有调用时是空串", () => {
    expect(
      formatMethodTimings([
        { source: "repo", method: "b", calls: 1, ms: 5 },
        { source: "disputes", method: "z", calls: 1, ms: 5 },
        { source: "repo", method: "a", calls: 3, ms: 5 },
      ]),
    ).toBe(
      [
        "  disputes.z：1 次，累计 5.0ms",
        "  repo.a：3 次，累计 5.0ms",
        "  repo.b：1 次，累计 5.0ms",
      ].join("\n"),
    );
    expect(formatMethodTimings([])).toBe("");
  });
});

// runbook「奖金候选页的性能与已知缺口（#3789）」（#3865 验收标准 3）：
// 并发 60 不再是目标，现状、为什么不要调连接池、什么时候重新立项都靠这
// 一节交代。这一节被删、或者其中哪一条被拿掉时这里变红。
describe("docs/runbook.md 的「奖金候选页的性能与已知缺口」（#3789）", () => {
  const RUNBOOK_BONUS_HEADING = "## 奖金候选页的性能与已知缺口（#3789）";
  const RERUN_COMMAND =
    "npm run bench:scheduler-bonus -- --rounds 5 --concurrency 5";
  const runbook = readFileSync(
    new URL("../docs/runbook.md", import.meta.url),
    "utf8",
  );
  // 中文段落按固定宽度硬换行，比对前把换行和缩进去掉（同
  // deploy-workflow.test.ts 的做法）。
  const unwrapped = runbook.replace(/\n\s*/g, "");

  it("有这一节，标题只出现一次", () => {
    expect(
      runbook.split("\n").filter((line) => line === RUNBOOK_BONUS_HEADING),
    ).toHaveLength(1);
  });

  it.each([
    {
      label: "当前验收口径（并发 5）",
      text: "并发 5 时 0 错误、p95 < 2 秒，调度空闲一轮的中位数 < 1 秒",
    },
    {
      label: "复测命令",
      text: RERUN_COMMAND,
    },
    { label: "单实例处理能力", text: "单实例约 2.5 次/秒" },
    { label: "并发 60 的 p95", text: "`--concurrency 60` 下 p95 约 21 秒" },
    {
      label: "并发 60 占满连接池时对同实例别的请求的影响",
      text: "同一个实例上别的请求也会取连接超时",
    },
    { label: "重新立项的时机", text: "运营人数或调用频率明显上升" },
    { label: "重新立项的方向：在 SQL 里按候选人计算", text: "在 SQL 里按候选人计算" },
    {
      label: "重新立项的方向：由调度进程预先算好落表",
      text: "由调度进程预先算好落表",
    },
    {
      label: "并发 5 的 p95 贴着 2 秒的线（不是稳定达标）",
      text: "10 次里 9 次达标",
    },
  ])("写了$label", ({ text }) => {
    expect(unwrapped).toContain(text);
  });

  // #3913 验收标准 2：复测命令后面要交代这个脚本带清库护栏。只在这一节里
  // 找（unwrapped 是整份 runbook），并且要在复测命令之后。
  it("复测命令后面交代了脚本带的清库护栏（主机不是本机或沙箱服务时拒绝运行）", () => {
    const start = runbook.indexOf(`${RUNBOOK_BONUS_HEADING}\n`);
    expect(start, "runbook 里没有这一节的标题行").toBeGreaterThan(-1);
    const nextHeading = runbook.indexOf("\n## ", start + 1);
    const section = runbook
      .slice(start, nextHeading === -1 ? undefined : nextHeading)
      .replace(/\n\s*/g, "");
    const command = section.indexOf(RERUN_COMMAND);
    expect(command, "这一节里要有复测命令").toBeGreaterThan(-1);
    const note = section.indexOf("脚本带「清库护栏」");
    expect(note, "复测命令后面要有一句指向清库护栏").toBeGreaterThan(command);
    expect(section).toContain(
      "连接串的主机不是本机或沙箱里的数据库服务时拒绝运行、不连库",
    );
  });
});
