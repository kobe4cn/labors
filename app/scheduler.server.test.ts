import { afterEach, describe, expect, it, vi } from "vitest";

import type { AdvanceScheduler } from "./advance-scheduler.server";
import { JOB_OPENED_CHANNEL } from "./db/job-events";
import { createServerPool } from "./db/repository.server";
import {
  applyBootResult,
  awaitListenerReady,
  bootScheduler,
  bootSchedulerWithListener,
  checkDatabase,
  createShutdown,
  parseAdvanceIntervalMs,
  SCHEDULER_DB_CHECK_TIMEOUT_MS,
  startScheduler,
} from "./scheduler.server";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  slashBackslash,
} from "./test/malicious-inputs";

// 调度进程入口（#662）纯函数部分的单元测试：间隔变量解析规则 + startScheduler
// 的启动日志与按间隔触发 + checkDatabase（#788）的启动连库检查。CLI 入口
// （scheduler-cli.ts）有顶层副作用不进测试，启动分支抽在 bootScheduler 里测；定时行为
// 复用 #559 的 createAdvanceScheduler，这里只测接线（启动日志、启动即跑、
// 传参）。

/** 断言解析抛错，且错误信息含变量名、不回显原值。 */
function expectRejectedInterval(raw: unknown, echoed: string) {
  let message = "";
  try {
    parseAdvanceIntervalMs(raw);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message, `输入 ${echoed} 应抛错`).toMatch(/ADVANCE_INTERVAL_MS/);
  // 空串是任何串的子串，跳过回显检查（抛错 + 变量名已覆盖）。
  if (echoed !== "") {
    expect(message).not.toContain(echoed);
  }
}

describe("parseAdvanceIntervalMs", () => {
  it("未设置（undefined）返回默认 60000", () => {
    expect(parseAdvanceIntervalMs(undefined)).toBe(60000);
  });

  it.each([
    { label: "默认值写法 60000", raw: "60000" },
    { label: "最小正整数 1", raw: "1" },
    { label: "五分钟 300000", raw: "300000" },
    { label: "定时器上限 2147483647", raw: "2147483647" },
  ])("合法值 $label：解析成毫秒数", ({ raw }) => {
    expect(parseAdvanceIntervalMs(raw)).toBe(Number(raw));
  });

  it.each([
    { label: "负数 -1", raw: "-1" },
    { label: "小数 1.5", raw: "1.5" },
    { label: "0（已决定算非法）", raw: "0" },
    { label: "非数字 abc", raw: "abc" },
    { label: "空串", raw: "" },
    { label: "带空白「 60000」", raw: " 60000" },
    { label: "科学计数 1e3", raw: "1e3" },
    { label: "超出安全整数范围 99999999999999999999", raw: "99999999999999999999" },
    { label: "前导零 060000", raw: "060000" },
    // #781 审查：超过 2^31-1 时 Node 会把间隔改成 1 毫秒，变成忙循环
    { label: "超出定时器上限 2147483648", raw: "2147483648" },
    { label: "最大安全整数 9007199254740991", raw: "9007199254740991" },
    { label: "带加号 +60000", raw: "+60000" },
  ])("$label：抛错且错误信息只含变量名、不回显原值", ({ raw }) => {
    expectRejectedInterval(raw, raw);
  });

  // 票里点名的两种非字符串：数字 60000、数组 ["60000"]（Number 强转后
  // 正好是合法值，最容易被误放行）。
  it.each([
    { label: "数字 60000", value: 60000 as unknown },
    { label: '数组 ["60000"]', value: ["60000"] as unknown },
  ])("$label：非字符串一律抛错", ({ value }) => {
    expectRejectedInterval(value, "60000");
  });

  // 以下三类复用共用恶意输入用例集（#119），只断言抛错：环境变量理应是
  // string，但解析函数不做类型检查就会把这些值强转后放行（如 [\"60000\"]）。
  it.each(controlChars)("$label：一律抛错", ({ value }) => {
    expectRejectedInterval(value, value);
  });

  // 反斜杠 / 非 ASCII 近形字符（全角数字等）同样过不了 ASCII 数字正则。
  it.each(slashBackslash)("$label：一律抛错", ({ value }) => {
    expectRejectedInterval(value, value);
  });

  it.each(nonAsciiLookalikes)("$label：一律抛错", ({ value }) => {
    expectRejectedInterval(value, value);
  });

  it.each(emptyAndLong)("$label：一律抛错", ({ value }) => {
    expectRejectedInterval(value, value);
  });

  // nonStrings 里的 undefined 是「未设置」，走默认值分支（上面已单独测），
  // 这里剔除后断言其余非字符串一律抛错、不抛 TypeError。
  it.each(nonStrings.filter(({ value }) => value !== undefined))(
    "$label：一律抛错，不抛 TypeError",
    ({ value }) => {
      expectRejectedInterval(value, String(value));
    },
  );
});

describe("startScheduler", () => {
  let scheduler: AdvanceScheduler | undefined;

  afterEach(async () => {
    await scheduler?.stop();
    scheduler = undefined;
    vi.useRealTimers();
  });

  it("启动时先打一行含间隔毫秒数的日志，再按间隔调用 advance", async () => {
    vi.useFakeTimers();
    const advance = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();
    scheduler = startScheduler({ advance, intervalMs: 30000, log });

    expect(scheduler.isRunning()).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0] ?? "").toContain("30000");

    await vi.advanceTimersByTimeAsync(90000);
    expect(advance).toHaveBeenCalledTimes(3);
  });

  it("启动后过一个间隔才跑第一轮（已决定：不立即 advance）", async () => {
    vi.useFakeTimers();
    const advance = vi.fn().mockResolvedValue(undefined);
    scheduler = startScheduler({ advance, intervalMs: 60000, log: vi.fn() });

    expect(advance).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(59999);
    expect(advance).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(advance).toHaveBeenCalledTimes(1);
  });

  it("单轮出错只记日志并继续下一轮：日志沿用 formatErrorForLog 脱敏", async () => {
    vi.useFakeTimers();
    const advance = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom\nparams: +6421555123,12345"))
      .mockResolvedValueOnce(undefined);
    const log = vi.fn();
    scheduler = startScheduler({ advance, intervalMs: 60000, log });

    await vi.advanceTimersByTimeAsync(120000);
    expect(advance).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(2); // 启动日志 + 一条错误日志
    const errorLine = log.mock.calls[1]?.[0] ?? "";
    expect(errorLine).toContain("boom");
    expect(errorLine).not.toContain("+6421555123");
    expect(errorLine).not.toContain("12345");
  });

  it("stop() 停表：不再触发 advance", async () => {
    vi.useFakeTimers();
    const advance = vi.fn().mockResolvedValue(undefined);
    scheduler = startScheduler({ advance, intervalMs: 60000, log: vi.fn() });
    scheduler.stop();

    await vi.advanceTimersByTimeAsync(180000);
    expect(advance).not.toHaveBeenCalled();
    expect(scheduler.isRunning()).toBe(false);
  });
});

describe("checkDatabase", () => {
  // 沙箱里的 PG 可能是 trust 认证，密码错误也能连上，所以失败的用例不能
  // 只靠它——这条不依赖 PG：端口 1 上没有服务，连接被立刻拒绝。用
  // 127.0.0.1 不用 localhost：后者可能得到 message 为空的 AggregateError。
  it("连不上数据库（端口拒绝）：返回 false，只记一行、文案固定、恰好 1 次", async () => {
    const url = "postgres://u:p@127.0.0.1:1/x";
    const pool = createServerPool(url);
    const log = vi.fn();
    try {
      await expect(checkDatabase(pool, log)).resolves.toBe(false);
      // 一行日志（#1742）：整条文案固定、恰好 1 次、不含换行。固定文案
      // 本身只含 name 和 message——连接串和密码（p@…）都进不来。
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0] ?? "");
      expect(line).toBe("[scheduler] 连库检查失败：Error: connect ECONNREFUSED 127.0.0.1:1");
      expect(line).not.toContain("\n");
    } finally {
      await pool.end();
    }
  });

  it("SELECT 1 带查询超时：默认取 SCHEDULER_DB_CHECK_TIMEOUT_MS，可用第 3 个参数覆盖", async () => {
    const query = vi.fn().mockResolvedValue(undefined);
    await expect(checkDatabase({ query }, vi.fn())).resolves.toBe(true);
    expect(query).toHaveBeenNthCalledWith(1, {
      text: "SELECT 1",
      query_timeout: SCHEDULER_DB_CHECK_TIMEOUT_MS,
    });
    await expect(checkDatabase({ query }, vi.fn(), 123)).resolves.toBe(true);
    expect(query).toHaveBeenNthCalledWith(2, { text: "SELECT 1", query_timeout: 123 });
  });

  // 连真实 PG 的三条（连接成功 / 密码错误 / 查询卡住）按 #129 的守卫放在
  // db/postgres-repository.test.ts。
});

describe("applyBootResult（#1742：CLI 的启动结果接线）", () => {
  /** 形状照 applyBootResult 参数的最小接口：注入假 proc，不用真 process。 */
  function makeProc(): {
    proc: {
      exitCode?: number | string | null;
      on(signal: "SIGTERM" | "SIGINT", fn: (signal: string) => unknown): unknown;
    };
    on: ReturnType<typeof vi.fn>;
  } {
    const on = vi.fn();
    return { proc: { exitCode: undefined, on }, on };
  }

  it("结果带 exitCode：设 proc.exitCode，不注册信号", () => {
    const { proc, on } = makeProc();
    applyBootResult({ exitCode: 1 }, proc);
    expect(proc.exitCode).toBe(1);
    expect(on).not.toHaveBeenCalled();
  });

  it("结果带 shutdown：SIGTERM 和 SIGINT 都注册到同一个 shutdown", () => {
    const { proc, on } = makeProc();
    const shutdown = async (_signal: string): Promise<void> => {};
    applyBootResult({ shutdown }, proc);
    expect(on).toHaveBeenCalledTimes(2);
    expect(on).toHaveBeenNthCalledWith(1, "SIGTERM", shutdown);
    expect(on).toHaveBeenNthCalledWith(2, "SIGINT", shutdown);
    // 两次拿到的是同一个引用：第二个信号由 createShutdown 的幂等标志挡。
    expect(on.mock.calls[0]?.[1]).toBe(shutdown);
    expect(on.mock.calls[1]?.[1]).toBe(shutdown);
  });
});

describe("bootScheduler（#788：CLI 的启动分支）", () => {
  it("连库检查失败：关连接池、返回退出码 1、不启动定时器", async () => {
    const calls: string[] = [];
    const code = await bootScheduler({
      check: () => {
        calls.push("check");
        return Promise.resolve(false);
      },
      close: () => {
        calls.push("close");
        return Promise.resolve();
      },
      start: () => calls.push("start"),
    });
    expect(code).toBe(1);
    expect(calls).toEqual(["check", "close"]);
  });

  it("连库检查成功：启动定时器、不关池、不设退出码", async () => {
    const calls: string[] = [];
    const code = await bootScheduler({
      check: () => {
        calls.push("check");
        return Promise.resolve(true);
      },
      close: () => {
        calls.push("close");
        return Promise.resolve();
      },
      start: () => calls.push("start"),
    });
    expect(code).toBeUndefined();
    expect(calls).toEqual(["check", "start"]);
  });

  it("等检查结果出来才决定：检查未完成前不启动定时器", async () => {
    let resolveCheck: (ok: boolean) => void = () => {};
    const start = vi.fn();
    const booting = bootScheduler({
      check: () =>
        new Promise<boolean>((resolve) => {
          resolveCheck = resolve;
        }),
      close: () => Promise.resolve(),
      start,
    });
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    resolveCheck(false);
    await expect(booting).resolves.toBe(1);
    expect(start).not.toHaveBeenCalled();
  });
});

describe("awaitListenerReady（#1167：首次 LISTEN 失败的退出分支）", () => {
  function deps(ready: Promise<void>) {
    const calls: string[] = [];
    const record = (name: string) => () => {
      calls.push(name);
      return Promise.resolve();
    };
    return {
      calls,
      deps: {
        ready,
        stopListener: record("stopListener"),
        stopScheduler: record("stopScheduler"),
        close: record("close"),
      },
    };
  }

  it("首次 LISTEN 失败：停 listener、停调度器、关连接池，返回退出码 1", async () => {
    const { calls, deps: d } = deps(Promise.reject(new Error("连不上")));
    const code = await awaitListenerReady(d);
    expect(code).toBe(1);
    // 先停 listener（清掉它排的重连 setTimeout），再停调度器的 setInterval，
    // 最后关池：三者都不停，事件循环一直活着，进程退不出去。
    expect(calls).toEqual(["stopListener", "stopScheduler", "close"]);
  });

  it("首次 LISTEN 成功：什么都不停，返回 undefined（进程常驻）", async () => {
    const { calls, deps: d } = deps(Promise.resolve());
    const code = await awaitListenerReady(d);
    expect(code).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("bootSchedulerWithListener（#1167：CLI 的 LISTEN 接线）", () => {
  function setup(opts: { ready?: Promise<void>; check?: boolean } = {}) {
    const calls: string[] = [];
    const record = (name: string) => () => {
      calls.push(name);
      return Promise.resolve();
    };
    const scheduler = {
      start: vi.fn(),
      trigger: vi.fn(() => {
        calls.push("trigger");
      }),
      stop: vi.fn(record("scheduler.stop")),
      isRunning: () => true,
    } satisfies AdvanceScheduler;
    const startScheduler = vi.fn(
      (_opts: { advance: () => Promise<void>; intervalMs: number }) => {
        calls.push("startScheduler");
        return scheduler;
      },
    );
    const listenerOpts: { channel: string; onNotify: () => void }[] = [];
    const advance = vi.fn(() => Promise.resolve());
    const exit = vi.fn((code: number) => {
      calls.push(`exit(${code})`);
    });
    const deps = {
      intervalMs: 12345,
      advance,
      check: () => Promise.resolve(opts.check ?? true),
      close: record("close"),
      createListener: (o: { channel: string; onNotify: () => void }) => {
        listenerOpts.push(o);
        calls.push("createListener");
        return {
          ready: opts.ready ?? Promise.resolve(),
          stop: record("listener.stop"),
        };
      },
      exit,
      timeoutMs: 25_000,
      startScheduler,
      log: () => {},
    };
    return { calls, deps, scheduler, startScheduler, listenerOpts, advance };
  }

  it("intervalMs 与 advance 原样传给 startScheduler（定时扫描兜底不被关掉）", async () => {
    const t = setup();
    await bootSchedulerWithListener(t.deps);
    expect(t.startScheduler).toHaveBeenCalledTimes(1);
    const passed = t.startScheduler.mock.calls[0][0];
    expect(passed.intervalMs).toBe(12345);
    await passed.advance();
    expect(t.advance).toHaveBeenCalledTimes(1);
  });

  it("LISTEN 的 channel 是 JOB_OPENED_CHANNEL，onNotify 触发调度器 trigger", async () => {
    const t = setup();
    const result = await bootSchedulerWithListener(t.deps);
    expect("shutdown" in result).toBe(true);
    expect(t.listenerOpts).toHaveLength(1);
    expect(t.listenerOpts[0].channel).toBe(JOB_OPENED_CHANNEL);
    expect(t.scheduler.trigger).not.toHaveBeenCalled();
    t.listenerOpts[0].onNotify();
    expect(t.scheduler.trigger).toHaveBeenCalledTimes(1);
  });

  it("shutdown 先停 listener、再停调度器、关池，exit(0)", async () => {
    const t = setup();
    const result = await bootSchedulerWithListener(t.deps);
    if (!("shutdown" in result)) throw new Error("应启动成功");
    t.calls.length = 0;
    await result.shutdown("SIGTERM");
    expect(t.calls).toEqual([
      "listener.stop",
      "scheduler.stop",
      "close",
      "exit(0)",
    ]);
  });

  it("连库检查失败：关池、退出码 1，不启动调度器也不 LISTEN", async () => {
    const t = setup({ check: false });
    const result = await bootSchedulerWithListener(t.deps);
    expect(result).toEqual({ exitCode: 1 });
    expect(t.calls).toEqual(["close"]);
  });

  it("首次 LISTEN 失败：停 listener、停调度器、关池，退出码 1", async () => {
    const t = setup({ ready: Promise.reject(new Error("连不上")) });
    const result = await bootSchedulerWithListener(t.deps);
    expect(result).toEqual({ exitCode: 1 });
    expect(t.calls).toEqual([
      "startScheduler",
      "createListener",
      "listener.stop",
      "scheduler.stop",
      "close",
    ]);
  });
});

describe("createShutdown（#789）", () => {
  let scheduler: AdvanceScheduler | undefined;

  afterEach(async () => {
    await scheduler?.stop();
    scheduler = undefined;
    vi.useRealTimers();
  });

  /**
   * 用真的 startScheduler 起表并推进到第一轮挂起（advance 已调 1 次、等
   * resolveRound 放行），同时备好记录顺序的 close / exit 和干净的 log，
   * 返回 createShutdown 用的全套依赖。超时统一用票面默认的 25000 毫秒。
   */
  async function bootWithHangingRound() {
    vi.useFakeTimers();
    let resolveRound!: () => void;
    const advance = vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => (resolveRound = resolve)),
    );
    scheduler = startScheduler({ advance, intervalMs: 60000, log: vi.fn() });
    await vi.advanceTimersByTimeAsync(60000);
    expect(advance).toHaveBeenCalledTimes(1);
    const calls: string[] = [];
    const close = vi.fn((): Promise<void> => {
      calls.push("close");
      return Promise.resolve();
    });
    const exit = vi.fn((code: number) => {
      calls.push(`exit:${code}`);
    });
    const log = vi.fn();
    const shutdown = createShutdown({ scheduler, close, timeoutMs: 25000, exit, log });
    return { advance, calls, close, exit, log, resolveRound, shutdown };
  }

  it("收到 SIGTERM 后停表：本轮结束后再推进几个间隔，advance 不再被调用", async () => {
    const { advance, resolveRound, shutdown } = await bootWithHangingRound();

    const handling = shutdown("SIGTERM");
    resolveRound();
    await handling;
    await vi.advanceTimersByTimeAsync(180000);
    expect(advance).toHaveBeenCalledTimes(1);
  });

  it("本轮结束前不 close 不 exit；结束后按 close → exit(0) 的顺序退出", async () => {
    const { calls, close, exit, resolveRound, shutdown } = await bootWithHangingRound();

    const handling = shutdown("SIGTERM");
    // 推进到 10 秒（未到 25 秒超时），本轮仍挂起：什么都不该发生。
    await vi.advanceTimersByTimeAsync(10000);
    expect(close).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    resolveRound();
    await handling;
    expect(calls).toEqual(["close", "exit:0"]);
  });

  it("本轮超过 25 秒未结束：只记一行日志（信号名 + 毫秒数）后 exit(1)，不 close", async () => {
    const { close, exit, log, resolveRound, shutdown } = await bootWithHangingRound();

    const handling = shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(25000);
    // 超时回调在 25000 毫秒触发：exit(1)、一行日志、不 close。此时 handler
    // 还挂在 stop() 上（本轮未结束），断言不需要等它。
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(close).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0] ?? "");
    expect(line).toContain("SIGTERM");
    expect(line).toContain("25000");
    expect(line).not.toContain("\n");

    // 放行挂起的一轮：handler 从 stop() 返回后不再 close / exit(0)。
    resolveRound();
    await handling;
  });

  it("连续两次信号（SIGTERM 再 SIGINT）：close 和 exit 各只调用一次", async () => {
    const { close, exit, resolveRound, shutdown } = await bootWithHangingRound();

    const first = shutdown("SIGTERM");
    const second = shutdown("SIGINT");
    resolveRound();
    await first;
    await second;
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("按时退出后超时定时器已清：再推进 25000 毫秒不会二次 exit，也不补日志", async () => {
    vi.useFakeTimers();
    // 这一轮立即 resolve：shutdown 时没有在飞的一轮，走「按时结束」分支。
    const advance = vi.fn().mockResolvedValue(undefined);
    const calls: string[] = [];
    const close = vi.fn((): Promise<void> => {
      calls.push("close");
      return Promise.resolve();
    });
    const exit = vi.fn((code: number) => {
      calls.push(`exit:${code}`);
    });
    const log = vi.fn();
    scheduler = startScheduler({ advance, intervalMs: 60000, log: vi.fn() });
    await vi.advanceTimersByTimeAsync(60000);
    const shutdown = createShutdown({ scheduler, close, timeoutMs: 25000, exit, log });

    const handling = shutdown("SIGTERM");
    await handling;
    expect(calls).toEqual(["close", "exit:0"]);

    // 超时定时器若没清，这里会触发 exit(1) 的分支。
    await vi.advanceTimersByTimeAsync(25000);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });
});
