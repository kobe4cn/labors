// bench-worker-jobs 的纯函数单测（#2477）：压测脚本本身不跑进 CI，
// 只测百分位与汇总的计算。最近秩口径：第 ceil(p/100·n) 个（升序）。
import { describe, expect, it } from "vitest";

import {
  firstPageTitles,
  jobTitleOf,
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
