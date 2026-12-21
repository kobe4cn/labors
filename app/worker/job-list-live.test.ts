// 抢单列表实时更新的纯逻辑测试（#2194，#1108 拆 4/5）：vitest 是 node
// 环境没有 DOM，EventSource、document、定时器全部注入假件，用 fake
// timers + advanceTimersByTime 断言 revalidate 调用次数——1 秒尾沿防抖、
// 首次 open 不触发、重连成功与切回前台各补一次、环境不支持时不动；
// 切到后台关连接、回到前台重连（#2250）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createJobListLive,
  debounceDelayMs,
  DEBOUNCE_BASE_MS,
  DEBOUNCE_JITTER_MS,
  type EventSourceLike,
  globalTimers,
} from "./job-list-live";

/** 假 EventSource：记录构造（次数与 URL）、可手动派发事件、记录 close。 */
class FakeEventSource implements EventSourceLike {
  static constructed: FakeEventSource[] = [];

  readonly url: string;
  closeCount = 0;
  private readonly listeners = new Map<string, Array<() => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.constructed.push(this);
  }

  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  close(): void {
    this.closeCount += 1;
  }

  emit(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener();
    }
  }
}

/** 假 document：visibilityState 可改、可派发 visibilitychange。 */
function createFakeDocument(visibilityState: string) {
  const listeners = new Map<string, Array<() => void>>();
  const doc = {
    visibilityState,
    addEventListener(type: string, listener: () => void): void {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    removeEventListener(type: string, listener: () => void): void {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((entry) => entry !== listener),
      );
    },
    setVisibility(next: string): void {
      doc.visibilityState = next;
    },
    emit(type: string): void {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener();
      }
    },
  };
  return doc;
}

function createDeps(options?: {
  createEventSource?: (url: string) => EventSourceLike | undefined;
  visibilityState?: string;
  /** 缺省注入固定 0：抖动窗口落在下沿，原有时刻断言不变。 */
  random?: () => number;
}) {
  const revalidate = vi.fn();
  const document = createFakeDocument(options?.visibilityState ?? "visible");
  return {
    ...(options?.createEventSource === undefined
      ? {}
      : { createEventSource: options.createEventSource }),
    revalidate,
    random: options?.random ?? (() => 0),
    timers: { setTimeout, clearTimeout },
    document,
  };
}

describe("createJobListLive", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.constructed = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("start 后连 /worker/job-list-events：只构造一个 EventSource", () => {
    const deps = createDeps({
      createEventSource: (url) => new FakeEventSource(url),
    });
    const live = createJobListLive(deps);
    live.start();

    expect(FakeEventSource.constructed).toHaveLength(1);
    expect(FakeEventSource.constructed[0].url).toBe("/worker/job-list-events");
    expect(deps.revalidate).not.toHaveBeenCalled();
  });

  it("首次 open（第一次连上）不触发重新加载", () => {
    const deps = createDeps({
      createEventSource: (url) => new FakeEventSource(url),
    });
    const live = createJobListLive(deps);
    live.start();

    FakeEventSource.constructed[0].emit("open");
    vi.advanceTimersByTime(DEBOUNCE_BASE_MS * 2);

    expect(deps.revalidate).toHaveBeenCalledTimes(0);
  });

  it("验收标准 1：1 秒内连续 3 个变化信号只触发一次重新加载（999ms 时为 0）", () => {
    const revalidate = vi.fn();
    const live = createJobListLive({
      createEventSource: (url) => new FakeEventSource(url),
      revalidate,
      timers: { setTimeout, clearTimeout },
      random: () => 0,
    });
    live.start();
    FakeEventSource.constructed[0].emit("open");
    expect(revalidate).not.toHaveBeenCalled();

    const source = FakeEventSource.constructed[0];
    source.emit("message");
    source.emit("message");
    source.emit("message");
    expect(revalidate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(999);
    expect(revalidate).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);
    expect(revalidate).toHaveBeenCalledTimes(1);
  });

  it("验收标准 1：防抖尾沿重置——1 秒内来了第二个信号，窗口从头再等", () => {
    const revalidate = vi.fn();
    const live = createJobListLive({
      createEventSource: (url) => new FakeEventSource(url),
      revalidate,
      timers: { setTimeout, clearTimeout },
      random: () => 0,
    });
    live.start();
    const source = FakeEventSource.constructed[0];

    source.emit("message");
    vi.advanceTimersByTime(DEBOUNCE_BASE_MS - 1);
    source.emit("message");
    vi.advanceTimersByTime(DEBOUNCE_BASE_MS - 1);
    expect(revalidate).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);
    expect(revalidate).toHaveBeenCalledTimes(1);
  });

  it("验收标准 1：刷新时刻落在抖动区间内——random 固定 0.5 时 1500ms 才重新加载", () => {
    const revalidate = vi.fn();
    const live = createJobListLive({
      createEventSource: (url) => new FakeEventSource(url),
      revalidate,
      timers: { setTimeout, clearTimeout },
      random: () => 0.5,
    });
    live.start();
    const source = FakeEventSource.constructed[0];

    source.emit("message");
    vi.advanceTimersByTime(1499);
    expect(revalidate).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);
    expect(revalidate).toHaveBeenCalledTimes(1);
  });

  it("验收标准 1：尾沿重置重新取随机数——第二个信号按新抽到的时长等待", () => {
    const revalidate = vi.fn();
    const draws = [0.5, 0];
    const live = createJobListLive({
      createEventSource: (url) => new FakeEventSource(url),
      revalidate,
      timers: { setTimeout, clearTimeout },
      random: () => draws.shift() ?? 0,
    });
    live.start();
    const source = FakeEventSource.constructed[0];

    // 第一个信号抽到 0.5：窗口 1500ms；窗口里来了第二个信号，重新抽到
    // 0：从重置点起等 1000ms，而不是沿用原来的 1500ms。
    source.emit("message");
    vi.advanceTimersByTime(1499);
    source.emit("message");
    vi.advanceTimersByTime(999);
    expect(revalidate).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);
    expect(revalidate).toHaveBeenCalledTimes(1);
  });

  it("验收标准 2：断线重连成功（第二次 open）触发一次，第三次再触发一次", () => {
    const revalidate = vi.fn();
    const live = createJobListLive({
      createEventSource: (url) => new FakeEventSource(url),
      revalidate,
      timers: { setTimeout, clearTimeout },
    });
    live.start();
    const source = FakeEventSource.constructed[0];
    source.emit("open");
    expect(revalidate).toHaveBeenCalledTimes(0);

    source.emit("open");
    expect(revalidate).toHaveBeenCalledTimes(1);

    source.emit("open");
    expect(revalidate).toHaveBeenCalledTimes(2);
  });

  it("验收标准 2：切回前台（visibilitychange → visible）触发一次，hidden 不触发", () => {
    const deps = createDeps({
      createEventSource: (url) => new FakeEventSource(url),
    });
    const live = createJobListLive(deps);
    live.start();

    deps.document.setVisibility("hidden");
    deps.document.emit("visibilitychange");
    expect(deps.revalidate).toHaveBeenCalledTimes(0);

    deps.document.setVisibility("visible");
    deps.document.emit("visibilitychange");
    expect(deps.revalidate).toHaveBeenCalledTimes(1);

    deps.document.emit("visibilitychange");
    expect(deps.revalidate).toHaveBeenCalledTimes(2);
  });

  it("#2250：hidden 时关闭 EventSource，不重新加载，排着的防抖也不再触发", () => {
    const deps = createDeps({
      createEventSource: (url) => new FakeEventSource(url),
    });
    const live = createJobListLive(deps);
    live.start();
    const source = FakeEventSource.constructed[0];
    source.emit("open");

    // 防抖窗口里切到后台：关连接的同时清掉定时器，否则后台标签页仍会重新加载。
    source.emit("message");
    deps.document.setVisibility("hidden");
    deps.document.emit("visibilitychange");

    expect(source.closeCount).toBe(1);
    expect(deps.revalidate).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(DEBOUNCE_BASE_MS * 5);
    expect(deps.revalidate).toHaveBeenCalledTimes(0);
    expect(FakeEventSource.constructed).toHaveLength(1);

    // 已关的旧连接即使再派发事件也不再引起重新加载。
    source.emit("open");
    source.emit("message");
    vi.advanceTimersByTime(DEBOUNCE_BASE_MS * 5);
    expect(deps.revalidate).toHaveBeenCalledTimes(0);
  });

  it("#2250：hidden → visible 新建第 2 个 EventSource 并补一次重新加载；新连接首次 open 不再加载，第二次 open 才加载", () => {
    const createEventSource = vi.fn((url: string) => new FakeEventSource(url));
    const deps = createDeps({ createEventSource });
    const live = createJobListLive(deps);
    live.start();
    const first = FakeEventSource.constructed[0];
    first.emit("open");

    deps.document.setVisibility("hidden");
    deps.document.emit("visibilitychange");
    expect(first.closeCount).toBe(1);

    deps.document.setVisibility("visible");
    deps.document.emit("visibilitychange");
    expect(createEventSource).toHaveBeenCalledTimes(2);
    expect(FakeEventSource.constructed).toHaveLength(2);
    expect(FakeEventSource.constructed[1].url).toBe("/worker/job-list-events");
    expect(deps.revalidate).toHaveBeenCalledTimes(1);

    const second = FakeEventSource.constructed[1];
    second.emit("open");
    expect(deps.revalidate).toHaveBeenCalledTimes(1);
    second.emit("open");
    expect(deps.revalidate).toHaveBeenCalledTimes(2);

    // 新连接的变化信号照常走防抖。
    second.emit("message");
    vi.advanceTimersByTime(DEBOUNCE_BASE_MS);
    expect(deps.revalidate).toHaveBeenCalledTimes(3);
    expect(second.closeCount).toBe(0);
  });

  it("#2250：连续两次 visible（中间没有 hidden）不建第二个 EventSource，各重新加载一次", () => {
    const createEventSource = vi.fn((url: string) => new FakeEventSource(url));
    const deps = createDeps({ createEventSource });
    const live = createJobListLive(deps);
    live.start();

    deps.document.setVisibility("visible");
    deps.document.emit("visibilitychange");
    deps.document.emit("visibilitychange");

    expect(createEventSource).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.constructed[0].closeCount).toBe(0);
    expect(deps.revalidate).toHaveBeenCalledTimes(2);
  });

  it("#2250：在后台打开的页面仍先建连接（首次进入不变）", () => {
    const deps = createDeps({
      createEventSource: (url) => new FakeEventSource(url),
      visibilityState: "hidden",
    });
    const live = createJobListLive(deps);
    live.start();

    expect(FakeEventSource.constructed).toHaveLength(1);
    expect(deps.revalidate).toHaveBeenCalledTimes(0);
  });

  it("#2250：hidden 后 stop 不抛错、不重复 close；stop 后再 visible 不建连接", () => {
    const deps = createDeps({
      createEventSource: (url) => new FakeEventSource(url),
    });
    const live = createJobListLive(deps);
    live.start();
    const source = FakeEventSource.constructed[0];

    deps.document.setVisibility("hidden");
    deps.document.emit("visibilitychange");
    expect(source.closeCount).toBe(1);

    expect(() => live.stop()).not.toThrow();
    expect(source.closeCount).toBe(1);

    deps.document.setVisibility("visible");
    deps.document.emit("visibilitychange");
    expect(FakeEventSource.constructed).toHaveLength(1);
    expect(deps.revalidate).toHaveBeenCalledTimes(0);
  });

  it("验收标准 3：环境没有 EventSource 时不建连接、不报错、不触发重新加载", () => {
    const deps = createDeps();
    const live = createJobListLive(deps);

    expect(() => live.start()).not.toThrow();
    expect(FakeEventSource.constructed).toHaveLength(0);
    expect(deps.revalidate).toHaveBeenCalledTimes(0);

    // 等过防抖窗口也不会有变化（没有任何信号来源）。
    vi.advanceTimersByTime(DEBOUNCE_BASE_MS * 5);
    expect(deps.revalidate).toHaveBeenCalledTimes(0);
  });

  it("验收标准 3：连接出错不抛错、不 close（保留浏览器自带重连）、不触发重新加载", () => {
    const revalidate = vi.fn();
    const live = createJobListLive({
      createEventSource: (url) => new FakeEventSource(url),
      revalidate,
      timers: { setTimeout, clearTimeout },
    });
    live.start();
    const source = FakeEventSource.constructed[0];

    expect(() => source.emit("error")).not.toThrow();
    expect(source.closeCount).toBe(0);
    expect(revalidate).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(DEBOUNCE_BASE_MS * 5);
    expect(revalidate).toHaveBeenCalledTimes(0);
  });

  it("stop：关 EventSource、清防抖定时器、移除 visibilitychange 监听", () => {
    const deps = createDeps({
      createEventSource: (url) => new FakeEventSource(url),
    });
    const live = createJobListLive(deps);
    live.start();
    const source = FakeEventSource.constructed[0];

    // stop 前先确认 visibilitychange 监听确实生效过，后面「不再触发」才有区分度。
    deps.document.setVisibility("visible");
    deps.document.emit("visibilitychange");
    expect(deps.revalidate).toHaveBeenCalledTimes(1);

    // 防抖定时器挂起中 stop：定时器必须被清掉，否则窗口过后仍会重新加载。
    source.emit("message");
    live.stop();

    expect(source.closeCount).toBe(1);
    vi.advanceTimersByTime(DEBOUNCE_BASE_MS * 5);
    expect(deps.revalidate).toHaveBeenCalledTimes(1);

    deps.document.setVisibility("visible");
    deps.document.emit("visibilitychange");
    expect(deps.revalidate).toHaveBeenCalledTimes(1);
  });

  it("常量锁定：防抖基准 1 秒、抖动上限 1 秒（刷新窗口 [1000, 2000) 毫秒）", () => {
    expect(DEBOUNCE_BASE_MS).toBe(1000);
    expect(DEBOUNCE_JITTER_MS).toBe(1000);
  });
});

describe("debounceDelayMs", () => {
  it.each([
    { label: "random 取 0：窗口下沿", random: 0, expected: 1000 },
    { label: "random 取 0.5：窗口中点", random: 0.5, expected: 1500 },
    { label: "random 取 0.999999：窗口上沿之内", random: 0.999999, expected: 1999 },
    { label: "random 取 1（random() 正常取不到，越界也不超上沿）", random: 1, expected: 2000 },
  ])("$label：等待 $expected 毫秒", ({ random, expected }) => {
    expect(debounceDelayMs(() => random)).toBe(expected);
  });
});

describe("globalTimers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("不把原生 setTimeout/clearTimeout 当包装对象的方法调用（浏览器会抛 Illegal invocation）", () => {
    // 模拟浏览器原生定时器：this 不是全局对象（或 undefined）时抛错。
    const calls: string[] = [];
    function strictSetTimeout(this: unknown, cb: () => void, ms: number) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      calls.push(`set:${ms}`);
      void cb;
      return 42;
    }
    function strictClearTimeout(this: unknown, handle: unknown) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      calls.push(`clear:${String(handle)}`);
    }
    vi.stubGlobal("setTimeout", strictSetTimeout);
    vi.stubGlobal("clearTimeout", strictClearTimeout);

    const timers = globalTimers();
    const live = createJobListLive({
      createEventSource: (url) => new FakeEventSource(url),
      revalidate: () => undefined,
      timers,
      // 抖动不参与本用例的断言：固定抽 0，落点才是基准 1 秒。
      random: () => 0,
    });
    live.start();
    const es = FakeEventSource.constructed.at(-1)!;
    expect(() => {
      es.emit("message");
      es.emit("message");
    }).not.toThrow();
    expect(calls).toEqual([
      `set:${DEBOUNCE_BASE_MS}`,
      "clear:42",
      `set:${DEBOUNCE_BASE_MS}`,
    ]);
    live.stop();
  });
});
