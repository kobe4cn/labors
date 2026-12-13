import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdvanceScheduler } from "./advance-scheduler.server";

// 到期规则调度器（#559）的单元测试：假定时器验证按间隔触发、同一进程内
// 不重入、单轮出错只记脱敏日志且下一轮照常执行、intervalMs <= 0 的关闭
// 开关、重复 start 不叠加、stop 停表并等在飞的那一轮结束，以及 trigger()
// 的即时开轮、连续触发合并成一次补跑、不重入（#1107）。

// resolve 之后 runRound → .finally → 补跑那条链要几跳微任务才跑完；
// 假定时器不动时钟，这里手动让出微任务队列把它冲完。
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe("createAdvanceScheduler", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("按间隔触发：间隔 60000ms，推进 180000ms 调用 3 次，isRunning() 为 true", async () => {
    vi.useFakeTimers();
    const advance = vi.fn().mockResolvedValue(undefined);
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 60000 });

    scheduler.start();
    expect(scheduler.isRunning()).toBe(true);

    await vi.advanceTimersByTimeAsync(180000);
    expect(advance).toHaveBeenCalledTimes(3);
  });

  it("不重入：上一轮未结束时跨两个间隔只调用 1 次，resolve 后下一个间隔再调", async () => {
    vi.useFakeTimers();
    let resolveRound!: () => void;
    const advance = vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => (resolveRound = resolve)),
    );
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 60000 });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(120000);
    expect(advance).toHaveBeenCalledTimes(1);

    resolveRound();
    await vi.advanceTimersByTimeAsync(60000);
    expect(advance).toHaveBeenCalledTimes(2);
  });

  it("单轮出错只记一条日志：截掉 \\nparams: 之后的内容，下一轮照常执行", async () => {
    vi.useFakeTimers();
    const advance = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom\nparams: +6421555123,12345"))
      .mockResolvedValueOnce(undefined);
    const log = vi.fn();
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 60000, log });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(120000);

    expect(log).toHaveBeenCalledTimes(1);
    const line = log.mock.calls[0]?.[0] ?? "";
    expect(line).toContain("boom");
    expect(line).not.toContain("+6421555123");
    expect(line).not.toContain("12345");
    expect(advance).toHaveBeenCalledTimes(2);
  });

  it("advance 同步抛错也只记日志，下一轮照常执行", async () => {
    vi.useFakeTimers();
    let first = true;
    const advance = vi.fn((): Promise<void> => {
      if (first) {
        first = false;
        throw new Error("sync boom");
      }
      return Promise.resolve();
    });
    const log = vi.fn();
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 60000, log });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(180000);

    expect(advance).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain("sync boom");
  });

  it("reject 非 Error 值：日志只报类型，不含对象里的金额和手机号", async () => {
    vi.useFakeTimers();
    const advance = vi
      .fn()
      .mockRejectedValueOnce({ amount: 12345, phone: "+6421555123" });
    const log = vi.fn();
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 60000, log });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(60000);

    expect(log).toHaveBeenCalledTimes(1);
    const line = log.mock.calls[0]?.[0] ?? "";
    expect(line).toContain("非 Error 值（object）");
    expect(line).not.toContain("12345");
    expect(line).not.toContain("+6421555123");
  });

  it("intervalMs 为 0 或负数时 start() 是关闭开关：不触发、isRunning() 为 false", async () => {
    vi.useFakeTimers();
    for (const intervalMs of [0, -60000]) {
      const advance = vi.fn().mockResolvedValue(undefined);
      const scheduler = createAdvanceScheduler({ advance, intervalMs });

      scheduler.start();
      await vi.advanceTimersByTimeAsync(600000);

      expect(advance).not.toHaveBeenCalled();
      expect(scheduler.isRunning()).toBe(false);
    }
  });

  it("重复 start() 不新建第二个 interval：推进 60000ms 只调用 1 次", async () => {
    vi.useFakeTimers();
    const advance = vi.fn().mockResolvedValue(undefined);
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 60000 });

    scheduler.start();
    scheduler.start();

    await vi.advanceTimersByTimeAsync(60000);
    expect(advance).toHaveBeenCalledTimes(1);
  });

  it("stop()：停表后不再触发，且等在飞的那一轮 resolve 后 stop 才 resolve", async () => {
    vi.useFakeTimers();
    let resolveRound!: () => void;
    const advance = vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => (resolveRound = resolve)),
    );
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 60000 });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(60000);
    expect(advance).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopPromise = scheduler.stop().then(() => (stopped = true));
    expect(scheduler.isRunning()).toBe(false);

    await vi.advanceTimersByTimeAsync(120000);
    expect(advance).toHaveBeenCalledTimes(1);
    expect(stopped).toBe(false);

    resolveRound();
    await stopPromise;
    expect(stopped).toBe(true);
  });

  it("stop() 时在飞的一轮出错也 resolve 不 reject，错误照常记日志", async () => {
    vi.useFakeTimers();
    let rejectRound!: (reason: unknown) => void;
    const advance = vi.fn().mockImplementation(
      () => new Promise<void>((_resolve, reject) => (rejectRound = reject)),
    );
    const log = vi.fn();
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 60000, log });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(60000);

    const stopPromise = scheduler.stop();
    rejectRound(new Error("late boom"));
    await expect(stopPromise).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0] ?? "").toContain("late boom");
  });

  it("trigger()：空闲时立即开一轮，不等定时 tick，结束后不追加", async () => {
    vi.useFakeTimers();
    const resolvers: Array<() => void> = [];
    const advance = vi.fn(
      () => new Promise<void>((resolve) => resolvers.push(resolve)),
    );
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 3_600_000 });

    scheduler.trigger();
    expect(advance).toHaveBeenCalledTimes(1);

    resolvers[0]?.();
    await flushMicrotasks();
    expect(advance).toHaveBeenCalledTimes(1);
  });

  it("trigger() 合并：轮次在跑时连续 trigger 5 次，本轮结束后只补跑恰好 1 次", async () => {
    vi.useFakeTimers();
    const resolvers: Array<() => void> = [];
    const advance = vi.fn(
      () => new Promise<void>((resolve) => resolvers.push(resolve)),
    );
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 3_600_000 });

    scheduler.trigger();
    for (let i = 0; i < 4; i += 1) scheduler.trigger();
    expect(advance).toHaveBeenCalledTimes(1);

    resolvers[0]?.();
    await flushMicrotasks();
    expect(advance).toHaveBeenCalledTimes(2);

    resolvers[1]?.();
    await flushMicrotasks();
    expect(advance).toHaveBeenCalledTimes(2);
  });

  it("补跑的那一轮 advance 抛错只记一条日志，之后 trigger() 仍然有效", async () => {
    vi.useFakeTimers();
    const resolvers: Array<() => void> = [];
    const rejecters: Array<(reason: unknown) => void> = [];
    const advance = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          resolvers.push(resolve);
          rejecters.push(reject);
        }),
    );
    const log = vi.fn();
    const scheduler = createAdvanceScheduler({
      advance,
      intervalMs: 3_600_000,
      log,
    });

    scheduler.trigger();
    scheduler.trigger();
    resolvers[0]?.();
    await flushMicrotasks();
    expect(advance).toHaveBeenCalledTimes(2);

    rejecters[1]?.(new Error("makeup boom"));
    await flushMicrotasks();
    expect(advance).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0] ?? "").toContain("makeup boom");

    scheduler.trigger();
    expect(advance).toHaveBeenCalledTimes(3);
    resolvers[2]?.();
    await flushMicrotasks();
    expect(advance).toHaveBeenCalledTimes(3);
  });

  it("stop() 之后 trigger() 不再开轮，stop 期间置上的 pending 也不补跑", async () => {
    vi.useFakeTimers();
    const resolvers: Array<() => void> = [];
    const advance = vi.fn(
      () => new Promise<void>((resolve) => resolvers.push(resolve)),
    );
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 3_600_000 });

    scheduler.trigger();
    scheduler.trigger();
    const stopPromise = scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
    resolvers[0]?.();
    await stopPromise;
    expect(advance).toHaveBeenCalledTimes(1);

    await flushMicrotasks();
    expect(advance).toHaveBeenCalledTimes(1);

    scheduler.trigger();
    expect(advance).toHaveBeenCalledTimes(1);
  });

  it("stop() 会等 trigger 补跑的那一轮结束", async () => {
    vi.useFakeTimers();
    const resolvers: Array<() => void> = [];
    const advance = vi.fn(
      () => new Promise<void>((resolve) => resolvers.push(resolve)),
    );
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 3_600_000 });

    scheduler.trigger();
    scheduler.trigger();
    resolvers[0]?.();
    await flushMicrotasks();
    expect(advance).toHaveBeenCalledTimes(2);

    let stopped = false;
    const stopPromise = scheduler.stop().then(() => (stopped = true));
    await flushMicrotasks();
    expect(stopped).toBe(false);

    resolvers[1]?.();
    await stopPromise;
    expect(stopped).toBe(true);
    expect(advance).toHaveBeenCalledTimes(2);
  });

  it("定时 tick 遇到 trigger 开出的在飞轮次照旧跳过，轮次结束后的下一个 tick 正常开轮", async () => {
    vi.useFakeTimers();
    const resolvers: Array<() => void> = [];
    const advance = vi.fn(
      () => new Promise<void>((resolve) => resolvers.push(resolve)),
    );
    const scheduler = createAdvanceScheduler({ advance, intervalMs: 60000 });
    scheduler.start();

    scheduler.trigger();
    await vi.advanceTimersByTimeAsync(120000);
    expect(advance).toHaveBeenCalledTimes(1);

    resolvers[0]?.();
    await vi.advanceTimersByTimeAsync(60000);
    expect(advance).toHaveBeenCalledTimes(2);
  });
});
