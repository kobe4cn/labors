// bench-worker-jobs 的纯函数单测（#2477、#3353）：压测脚本本身不跑进
// CI，只测纯计算：百分位与汇总、命令行参数解析、dump 归一与比对、
// 状态码计数、错误与耗时样本的分离。最近秩口径：第 ceil(p/100·n) 个（升序）。
import { describe, expect, it } from "vitest";

import {
  collectResults,
  compareDumps,
  firstPageTitles,
  formatStatusCounts,
  jobTitleOf,
  normalizeDump,
  parseArgs,
  percentile,
  poolMaxFromEnv,
  summarize,
  translatedOf,
} from "./bench-worker-jobs";

describe("percentile", () => {
  it("空数组返回 undefined", () => {
    expect(percentile([], 50)).toBeUndefined();
    expect(percentile([], 95)).toBeUndefined();
  });

  it("单个值时任何百分位都是它自己", () => {
    expect(percentile([42], 50)).toBe(42);
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([42], 100)).toBe(42);
  });

  it("p50 在偶数个样本时取中间偏后（第 n/2 个，升序）", () => {
    // ceil(0.5 * 4) = 2 → 升序第 2 个。
    expect(percentile([4, 2, 3, 1], 50)).toBe(2);
  });

  it("p95 按最近秩落在高位（不改传入数组）", () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(samples, 95)).toBe(95);
    expect(percentile(samples, 100)).toBe(100);
    expect(samples[0]).toBe(1);
  });

  it("p95 在 200 个样本时取第 190 个", () => {
    const samples = Array.from({ length: 200 }, (_, i) => i + 1);
    expect(percentile(samples, 95)).toBe(190);
    expect(percentile(samples, 50)).toBe(100);
  });

  it("p 不满 1 也不越过最大值（边界夹紧）", () => {
    expect(percentile([7, 8], 0.5)).toBe(7);
    expect(percentile([7, 8], 100)).toBe(8);
  });
});

describe("summarize", () => {
  it("空样本加错误：count 含错误数，各分位是 undefined", () => {
    expect(summarize([], 3)).toEqual({
      count: 3,
      p50: undefined,
      p95: undefined,
      max: undefined,
      errors: 3,
    });
  });

  it("全成功：count 是样本数，max 即最大值", () => {
    const summary = summarize([100, 200, 300], 0);
    expect(summary.count).toBe(3);
    expect(summary.max).toBe(300);
    expect(summary.p50).toBe(200);
    expect(summary.errors).toBe(0);
  });

  it("样本与错误混算：p50/p95 只按成功样本算，count 两者都含", () => {
    const summary = summarize([10, 20], 1);
    expect(summary.count).toBe(3);
    expect(summary.p95).toBe(20);
    expect(summary.errors).toBe(1);
  });

  it("字节数（#3089）：p95/max 只按成功响应算，不传或全错时是 undefined", () => {
    expect(summarize([10], 0).bytesP95).toBeUndefined();
    const summary = summarize([10, 20], 1, [300 * 1024, 200 * 1024]);
    // 最近秩：2 个样本的 p95 取第 ceil(0.95·2)=2 个（升序）。
    expect(summary.bytesP95).toBe(300 * 1024);
    expect(summary.bytesMax).toBe(300 * 1024);
  });
});

describe("firstPageTitles / jobTitleOf（#3089）", () => {
  it("jobTitleOf 按 index 从 1 起编号、补零到 3 位", () => {
    expect(jobTitleOf(0)).toBe("Bench job 001");
    expect(jobTitleOf(29)).toBe("Bench job 030");
  });

  it("期望文本只取第 1 页：种子 4000 张也只期望前 30 张的标题", () => {
    const titles = firstPageTitles(4000);
    expect(titles).toHaveLength(30);
    expect(titles[0]).toBe("Bench job 001");
    expect(titles[29]).toBe("Bench job 030");
  });

  it("种子不足一页时期望全量", () => {
    expect(firstPageTitles(3)).toEqual([
      "Bench job 001",
      "Bench job 002",
      "Bench job 003",
    ]);
  });
});

describe("translatedOf", () => {
  it("给原文加可区分的前缀，.data 里的译文与原文分得开", () => {
    expect(translatedOf("Bench job 001")).toBe("译 Bench job 001");
  });
});

describe("poolMaxFromEnv", () => {
  it("未设置或空串时用默认 10", () => {
    expect(poolMaxFromEnv(undefined)).toBe(10);
    expect(poolMaxFromEnv("")).toBe(10);
  });

  it("正整数原样返回", () => {
    expect(poolMaxFromEnv("25")).toBe(25);
  });

  it.each(["abc", "0", "-3", "1.5"])("值为 %s 时抛出说明 PG_POOL_MAX 不合法的错误", (raw) => {
    expect(() => poolMaxFromEnv(raw)).toThrow(/PG_POOL_MAX/);
  });
});

describe("parseArgs（#3353）", () => {
  it("无参数：200 workers、20 jobs、default 场景、单进程、PG_POOL_MAX 兜底", () => {
    expect(parseArgs([], undefined)).toEqual({
      workers: 200,
      jobs: 20,
      poolMax: 10,
      scenario: "default",
      servers: 1,
    });
    expect(parseArgs([], "25")).toMatchObject({ poolMax: 25 });
  });

  it("realistic 场景默认起 2 个服务进程（多实例）", () => {
    expect(parseArgs(["--scenario", "realistic"], undefined)).toMatchObject({
      scenario: "realistic",
      servers: 2,
    });
    expect(parseArgs(["--scenario", "default"], undefined).servers).toBe(1);
  });

  it("显式 --servers 覆盖场景默认值", () => {
    expect(
      parseArgs(["--scenario", "realistic", "--servers", "3"], undefined).servers,
    ).toBe(3);
    expect(parseArgs(["--servers", "4"], undefined).servers).toBe(4);
  });

  it("-w / -j / --pool-max 设数量与池上限", () => {
    const args = parseArgs(["-w", "50", "-j", "5", "--pool-max", "4"], "9");
    expect(args).toMatchObject({ workers: 50, jobs: 5, poolMax: 4 });
  });

  it("--dump / --compare 记录目录；不给时键不存在", () => {
    const withDirs = parseArgs(
      [
        "--scenario",
        "realistic",
        "--dump",
        "/tmp/bench-dump",
        "--compare",
        "/tmp/bench-base",
      ],
      undefined,
    );
    expect(withDirs.dumpDir).toBe("/tmp/bench-dump");
    expect(withDirs.compareDir).toBe("/tmp/bench-base");
    expect(parseArgs([], undefined)).not.toHaveProperty("dumpDir");
    expect(parseArgs([], undefined)).not.toHaveProperty("compareDir");
  });

  it("--dump / --compare 只用于 realistic：default 场景给了直接抛错（不静默跳过比对）", () => {
    expect(() => parseArgs(["--compare", "d"], undefined)).toThrow(
      /--dump \/ --compare 只用于 --scenario realistic/,
    );
    expect(() => parseArgs(["--dump", "d"], undefined)).toThrow(
      /--dump \/ --compare 只用于 --scenario realistic/,
    );
  });

  it("--dump / --compare 要求 workers 不少于 3（dump 取前 3 名工人）", () => {
    expect(() =>
      parseArgs(["--scenario", "realistic", "--workers", "2", "--dump", "d"], undefined),
    ).toThrow(/--workers 不能少于 3/);
    expect(
      parseArgs(["--scenario", "realistic", "--workers", "3", "--dump", "d"], undefined)
        .dumpDir,
    ).toBe("d");
  });

  it.each(["fast", "REALISTIC", ""])("--scenario 只认 default / realistic：%s 抛错", (value) => {
    expect(() => parseArgs(["--scenario", value], undefined)).toThrow(
      /--scenario 只认 default 或 realistic/,
    );
  });

  it("不认识的参数抛错（拼错静默忽略会跑错场景）", () => {
    expect(() => parseArgs(["--worker", "5"], undefined)).toThrow(/不认识的参数/);
  });

  it("缺值的参数抛错，值是下一个 flag 也算缺值", () => {
    expect(() => parseArgs(["--workers"], undefined)).toThrow(/缺少值/);
    expect(() => parseArgs(["--workers", "--jobs", "5"], undefined)).toThrow(/缺少值/);
    expect(() => parseArgs(["--dump"], undefined)).toThrow(/缺少值/);
  });

  it("数量类参数必须是正整数", () => {
    expect(() => parseArgs(["--workers", "0"], undefined)).toThrow(/正整数/);
    expect(() => parseArgs(["-j", "abc"], undefined)).toThrow(/正整数/);
    expect(() => parseArgs(["--pool-max", "1.5"], undefined)).toThrow(/正整数/);
  });
});

describe("normalizeDump（#3353）", () => {
  it("uuid 归一成 <uuid>", () => {
    expect(normalizeDump('{"id":"0d0e6b1a-2c3d-4e5f-6a7b-8c9d0e1f2a3b"}')).toBe(
      '{"id":"<uuid>"}',
    );
  });

  it("ISO 时间戳归一成 <ts>（带与不带毫秒都算）", () => {
    expect(normalizeDump('"opensAt":"2026-06-01T12:00:00.000Z"')).toBe(
      '"opensAt":"<ts>"',
    );
    expect(normalizeDump('"opensAt":"2026-06-01T12:00:00Z"')).toBe(
      '"opensAt":"<ts>"',
    );
  });

  it("13 位毫秒 epoch 归一成 <ms>，其他位数不动", () => {
    expect(normalizeDump('"at":1750000000000')).toBe('"at":<ms>');
    expect(normalizeDump('"at":175000000000')).toBe('"at":175000000000');
  });

  it("业务内容原样保留（标题、价格、排序）", () => {
    const body = '{"title":"Bench job 001","price":12000,"sort":"distance"}';
    expect(normalizeDump(body)).toBe(body);
  });
});

describe("compareDumps（#3353）", () => {
  it("完全一致返回空数组", () => {
    expect(compareDumps("同一份内容", "同一份内容")).toEqual([]);
  });

  it("长度不同：报长度差异 + 首个不同位置", () => {
    const diffs = compareDumps("page-1", "page-12");
    expect(diffs).toHaveLength(2);
    expect(diffs[0]).toContain("长度不同");
    // 前 6 个字符一致，a 在第 6 字符（0 起）处已到头。
    expect(diffs[1]).toContain("第 6 字符");
  });

  it("同长度：报首个不同字符及前后上下文", () => {
    const diffs = compareDumps("sort=distance&page=3", "sort=dtstance&page=3");
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toContain("第 6 字符");
    expect(diffs[0]).toContain("di");
    expect(diffs[0]).toContain("dt");
  });
});

describe("formatStatusCounts（#3353）", () => {
  it("按状态码升序，非 200 单独列出", () => {
    const counts = new Map<number, number>([
      [500, 3],
      [200, 197],
      [503, 1],
    ]);
    expect(formatStatusCounts(counts)).toBe("HTTP 200×197、HTTP 500×3、HTTP 503×1");
  });

  it("网络失败计为状态码 0，写成「网络错误×N」", () => {
    expect(formatStatusCounts(new Map([[0, 2]]))).toBe("网络错误×2");
  });
});

describe("collectResults（#3353 验收标准 3：错误单独计数，不混进耗时样本）", () => {
  const result = (overrides: Partial<{
    ok: boolean;
    latencyMs: number;
    status: number;
    bytes: number;
    problem: string;
  }>) => ({
    latencyMs: 0,
    ok: true,
    problem: "",
    bytes: 0,
    status: 200,
    body: "",
    ...overrides,
  });

  it("200 且内容正确 → 进耗时样本；错误只进状态码计数", () => {
    const round = collectResults([
      result({ latencyMs: 100, bytes: 10 }),
      result({ ok: false, problem: "HTTP 500", status: 500 }),
      result({ latencyMs: 300, bytes: 30 }),
      result({ ok: false, problem: "连接被拒", status: 0 }),
    ]);
    expect(round.samples).toEqual([100, 300]);
    expect(round.bytes).toEqual([10, 30]);
    expect(round.errors).toBe(2);
    expect(round.statusCounts.get(200)).toBe(2);
    expect(round.statusCounts.get(500)).toBe(1);
    expect(round.statusCounts.get(0)).toBe(1);
    expect(round.problems).toEqual(["HTTP 500", "连接被拒"]);
  });

  it("200 但缺期望文本算错误，计进 HTTP 200 那一档", () => {
    const round = collectResults([
      result({ ok: false, problem: "响应体里没有期望文本", status: 200 }),
    ]);
    expect(round.samples).toEqual([]);
    expect(round.errors).toBe(1);
    expect(round.statusCounts.get(200)).toBe(1);
  });
});
