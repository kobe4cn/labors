// createJobListHub 的推送与清理分支（#2192）：注入假 LISTEN 工厂和手动
// 定时器，不连库、不靠真实等待（写法同 app/db/pg-listener.test.ts）。
// 帧按完整字节串断言：事件只是变化信号，多一个字节（比如透传 NOTIFY
// payload 里的 jobId）都算违背 PROJECT.md「推送连接」的边界。
import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { JOB_OPENED_CHANNEL } from "../db/job-events";
import type {
  ListenerClient,
  ListenerTimers,
  PgListener,
  createPgListener as CreatePgListenerFn,
} from "../db/pg-listener";
import { createPgListener } from "../db/pg-listener";
import {
  CHANGE_FRAME,
  EVICTED_RETRY_FRAME,
  CONNECTED_FRAME,
  HEARTBEAT_FRAME,
  HEARTBEAT_MS,
  MAX_CONNECTIONS_PER_USER,
  createJobListHub,
  getJobListHub,
  type CreatePgListener,
} from "./job-list-events.server";

type PgListenerOpts = Parameters<typeof CreatePgListenerFn>[0];

// 默认 listener 工厂走真的 createPgListener（锁 channel 名、onNotify 接线、
// 重连补发的全链路），只把它的 pg Client 和退避定时器换成假的：测试设
// pgOverride.current，不设时调用就是测试写错了（会去连 example.invalid）。
const pgOverride = vi.hoisted(() => ({
  current: undefined as
    { createClient: () => unknown; timers: unknown } | undefined,
}));
vi.mock("../db/pg-listener", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/pg-listener")>();
  return {
    ...actual,
    createPgListener: vi.fn((opts: PgListenerOpts) =>
      actual.createPgListener({
        ...opts,
        ...(pgOverride.current as Partial<PgListenerOpts> | undefined),
      }),
    ),
  };
});
vi.mock("../db/repository.server", () => ({
  getDatabaseUrl: () => "postgres://example.invalid/db",
}));

afterEach(() => {
  pgOverride.current = undefined;
  vi.mocked(createPgListener).mockClear();
  vi.unstubAllEnvs();
});

/** 假 LISTEN 工厂：数调用次数（N 条连接只建一条 LISTEN 靠它断言），
 * 记下 hub 给的 onNotify，stop 是 spy。 */
function fakeListenerFactory(ready: Promise<void> = Promise.resolve()) {
  let calls = 0;
  let onNotify: (() => void) | undefined;
  const stop = vi.fn(async () => {});
  const factory: CreatePgListener = (opts): PgListener => {
    calls += 1;
    onNotify = opts.onNotify;
    return { ready, stop };
  };
  return {
    factory,
    stop,
    calls: () => calls,
    notify: () => onNotify!(),
  };
}

/** 假的退出信号注册：记下 hub 注册的 handler，测试调用它模拟 SIGTERM。 */
function fakeOnExit() {
  const handlers: Array<() => void> = [];
  return {
    onExit: (handler: () => void) => {
      handlers.push(handler);
    },
    handlers,
  };
}

/** 手动定时器：记下挂起的回调与到期时刻，由测试决定过了多久。 */
function manualTimers() {
  let now = 0;
  let nextId = 0;
  const pending = new Map<number, { callback: () => void; due: number }>();
  const timers = {
    setTimeout(callback: () => void, ms: number) {
      nextId += 1;
      pending.set(nextId, { callback, due: now + ms });
      return nextId;
    },
    clearTimeout(handle: unknown) {
      pending.delete(handle as number);
    },
  };
  /** 推进时钟，按到期先后触发到点的回调（回调里可能再排新的）。 */
  function advance(byMs: number): void {
    const target = now + byMs;
    for (;;) {
      const due = [...pending.entries()]
        .filter(([, entry]) => entry.due <= target)
        .sort((a, b) => a[1].due - b[1].due);
      const next = due[0];
      if (next === undefined) break;
      const [id, entry] = next;
      pending.delete(id);
      now = entry.due;
      entry.callback();
    }
    now = target;
  }
  return {
    timers,
    advance,
    timerCount: () => pending.size,
    /** 挂起回调还有多久到期（心跳「25 秒一次」靠它断言）。 */
    dueInMs: () => [...pending.values()].map((entry) => entry.due - now),
  };
}

function setup(ready?: Promise<void>) {
  const listener = fakeListenerFactory(ready);
  const t = manualTimers();
  const exit = fakeOnExit();
  const logs: string[] = [];
  const hub = createJobListHub({
    createListener: listener.factory,
    timers: t.timers,
    onExit: exit.onExit,
    log: (line) => logs.push(line),
  });
  return { hub, listener, exit, ...t, logs };
}

const decoder = new TextDecoder();

/** 读下一帧并按 UTF-8 解码成完整串（每帧一次 enqueue，正好对齐）。 */
async function nextFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  const { value } = await reader.read();
  return decoder.decode(value);
}

/** 开一条连接并读掉开头那帧 CONNECTED_FRAME（断言它就是第一帧）。 */
async function open(hub: ReturnType<typeof createJobListHub>, userId: string) {
  const controller = new AbortController();
  const reader = hub.connect(userId, controller.signal).getReader();
  expect(await nextFrame(reader)).toBe(CONNECTED_FRAME);
  return { controller, reader };
}

/** 断言流已结束：read 立刻给 done。 */
async function expectEnded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  expect(await reader.read()).toEqual({ done: true, value: undefined });
}

/** 断言当前没有排队的帧（read 挂着不返回）。 */
async function expectNoFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  let settled = false;
  void reader.read().then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);
}

/** 等微任务和 pg-listener 的异步连接步骤跑完。 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createJobListHub（#2192）", () => {
  it("模块加载 / 建中枢时不开任何连接：第一次 connect 才建 LISTEN", () => {
    const t = setup();
    expect(t.listener.calls()).toBe(0);
    expect(t.exit.handlers).toHaveLength(0);
    expect(t.hub.connectionCount()).toBe(0);

    const controller = new AbortController();
    t.hub.connect("worker-1", controller.signal);
    expect(t.listener.calls()).toBe(1);
    expect(t.hub.connectionCount()).toBe(1);
    controller.abort();
  });

  it("broadcast 给每条已登记连接发固定一帧 data: changed（完整字节串，不带业务数据）", async () => {
    const t = setup();
    const a = await open(t.hub, "worker-1");
    const b = await open(t.hub, "worker-2");

    t.hub.broadcast();

    expect(new Uint8Array(await a.reader.read().then((r) => r.value!))).toEqual(
      new TextEncoder().encode(CHANGE_FRAME),
    );
    expect(await nextFrame(b.reader)).toBe(CHANGE_FRAME);
  });

  it("变化信号只有一帧：再读没有更多数据排队", async () => {
    const t = setup();
    const { controller, reader } = await open(t.hub, "worker-1");

    t.hub.broadcast();
    expect(await nextFrame(reader)).toBe(CHANGE_FRAME);

    await expectNoFrame(reader);
    controller.abort();
  });

  it("连接建立立即写一帧注释帧 `: connected`（#2193），25 秒前只有这一帧；25 秒时一帧心跳，之后每 25 秒再来一帧", async () => {
    const t = setup();
    const controller = new AbortController();
    const reader = t.hub.connect("worker-1", controller.signal).getReader();
    expect(await nextFrame(reader)).toBe(": connected\n\n");
    expect(t.dueInMs()).toEqual([HEARTBEAT_MS]);

    let frame: string | undefined;
    const pending = nextFrame(reader).then((text) => (frame = text));
    t.advance(HEARTBEAT_MS - 1);
    await Promise.resolve();
    expect(frame).toBeUndefined();
    expect(t.timerCount()).toBe(1);

    t.advance(1);
    expect(await pending).toBe(HEARTBEAT_FRAME);
    // 到点重排：下一轮心跳在整 25 秒后，不是固定时刻漂移。
    expect(t.dueInMs()).toEqual([HEARTBEAT_MS]);

    const second = nextFrame(reader);
    t.advance(HEARTBEAT_MS);
    expect(await second).toBe(HEARTBEAT_FRAME);
    controller.abort();
  });

  it("request.signal abort：流直接结束（读到的第一个结果就是 done，不写 retry 帧）、登记回到 0、心跳定时器被清，之后 advance / broadcast 也不抛错", async () => {
    const t = setup();
    const { controller, reader } = await open(t.hub, "worker-1");
    expect(t.hub.connectionCount()).toBe(1);
    expect(t.timerCount()).toBe(1);

    controller.abort();

    expect(t.hub.connectionCount()).toBe(0);
    expect(t.timerCount()).toBe(0);
    await expectEnded(reader);
    expect(() => {
      t.advance(HEARTBEAT_MS * 3);
      t.hub.broadcast();
    }).not.toThrow();
  });

  it("流 cancel()：不写任何帧（没有 retry 帧）、登记回到 0、心跳定时器被清", async () => {
    const t = setup();
    const { controller, reader } = await open(t.hub, "worker-1");
    expect(t.hub.connectionCount()).toBe(1);

    // cancel 后 reader 读不到帧，改为盯住 enqueue：清理路径一帧都不写。
    const enqueue = vi.spyOn(
      ReadableStreamDefaultController.prototype,
      "enqueue",
    );
    try {
      await reader.cancel("下游不要了");
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      enqueue.mockRestore();
    }

    expect(t.hub.connectionCount()).toBe(0);
    expect(t.timerCount()).toBe(0);
    controller.abort();
  });

  it("broadcast 写入出错：登记回到 0、心跳定时器被清、abort 监听摘掉，不抛错", () => {
    const t = setup();
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    t.hub.connect("worker-1", controller.signal);
    expect(t.hub.connectionCount()).toBe(1);
    expect(t.timerCount()).toBe(1);
    const enqueue = vi
      .spyOn(ReadableStreamDefaultController.prototype, "enqueue")
      .mockImplementation(() => {
        throw new TypeError("写不进去");
      });

    try {
      expect(() => t.hub.broadcast()).not.toThrow();
    } finally {
      enqueue.mockRestore();
    }

    expect(t.hub.connectionCount()).toBe(0);
    expect(t.timerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
    controller.abort();
  });

  it("心跳写入出错：登记回到 0、不再排下一轮心跳", () => {
    const t = setup();
    const controller = new AbortController();
    t.hub.connect("worker-1", controller.signal);
    const enqueue = vi
      .spyOn(ReadableStreamDefaultController.prototype, "enqueue")
      .mockImplementation(() => {
        throw new TypeError("写不进去");
      });

    try {
      expect(() => t.advance(HEARTBEAT_MS)).not.toThrow();
    } finally {
      enqueue.mockRestore();
    }

    expect(t.hub.connectionCount()).toBe(0);
    expect(t.timerCount()).toBe(0);
    controller.abort();
  });

  it("connect 时 signal 已 abort：不留登记、不排心跳（aborted 的 signal 不再补发 abort 事件）", () => {
    const t = setup();
    const controller = new AbortController();
    controller.abort();

    t.hub.connect("worker-1", controller.signal);

    expect(t.hub.connectionCount()).toBe(0);
    expect(t.timerCount()).toBe(0);
    // 已断开的连接不占 LISTEN 之外的资源，broadcast 也不抛错。
    expect(() => t.hub.broadcast()).not.toThrow();
  });

  it("同一用户开多条连接各占一条登记：一条 abort 只清它自己，别的照常收帧", async () => {
    const t = setup();
    const a = await open(t.hub, "worker-1");
    const b = await open(t.hub, "worker-1");
    expect(t.hub.connectionCount()).toBe(2);

    a.controller.abort();
    expect(t.hub.connectionCount()).toBe(1);

    t.hub.broadcast();
    expect(await nextFrame(b.reader)).toBe(CHANGE_FRAME);
    b.controller.abort();
  });

  it("开 N 条 SSE 连接只建一条 LISTEN：listener 工厂只被调用一次，连接全断也不重建、不 stop", () => {
    const t = setup();
    const controllers = ["worker-1", "worker-2", "worker-1"].map((userId) => {
      const controller = new AbortController();
      t.hub.connect(userId, controller.signal);
      return controller;
    });
    expect(t.listener.calls()).toBe(1);

    for (const controller of controllers) controller.abort();
    expect(t.hub.connectionCount()).toBe(0);
    expect(t.listener.stop).not.toHaveBeenCalled();

    const controller = new AbortController();
    t.hub.connect("worker-1", controller.signal);
    expect(t.listener.calls()).toBe(1);
    expect(t.listener.stop).not.toHaveBeenCalled();
    controller.abort();
  });

  it("LISTEN 首连失败（ready reject）：hub 接住、不另记日志（原因由监听器记），SSE 连接照常保持", async () => {
    const ready = Promise.reject(new Error("permission denied"));
    ready.catch(() => {}); // 测试自建的这份接住，未处理 rejection 由 hub 的 catch 负责验证
    const t = setup(ready);
    const { controller, reader } = await open(t.hub, "worker-1");

    await flush();
    expect(t.hub.connectionCount()).toBe(1);
    expect(t.logs).toEqual([]);

    t.hub.broadcast();
    expect(await nextFrame(reader)).toBe(CHANGE_FRAME);
    controller.abort();
  });

  it("listener 的 onNotify 接到 broadcast：调一次，每条连接各收一帧", async () => {
    const t = setup();
    const a = await open(t.hub, "worker-1");
    const b = await open(t.hub, "worker-2");

    t.listener.notify();

    expect(await nextFrame(a.reader)).toBe(CHANGE_FRAME);
    expect(await nextFrame(b.reader)).toBe(CHANGE_FRAME);
    await expectNoFrame(a.reader);
    a.controller.abort();
    b.controller.abort();
  });

  it("getJobListHub 是进程级单例：多次取同一实例（globalThis 挂载，热更新不重复建）", () => {
    expect(getJobListHub()).toBe(getJobListHub());
  });
});

describe(`每用户最多 ${MAX_CONNECTIONS_PER_USER} 条 SSE 连接（#2193）`, () => {
  it("同一 userId 开第 4 条：最旧的一条流结束、心跳被清，该用户登记数保持 3，别的用户不受影响", async () => {
    expect(MAX_CONNECTIONS_PER_USER).toBe(3);
    const t = setup();
    const a = await open(t.hub, "worker-1");
    const b = await open(t.hub, "worker-1");
    const c = await open(t.hub, "worker-1");
    const other = await open(t.hub, "worker-2");
    expect(t.timerCount()).toBe(4);

    const d = await open(t.hub, "worker-1");

    // 被挤掉的 a 先收到完整的 retry 帧（浏览器隔 60 秒才重连，#2251），再结束。
    expect(await nextFrame(a.reader)).toBe("retry: 60000\n\n");
    expect(EVICTED_RETRY_FRAME).toBe("retry: 60000\n\n");
    await expectEnded(a.reader);
    expect(t.hub.connectionCount("worker-1")).toBe(3);
    expect(t.hub.connectionCount("worker-2")).toBe(1);
    expect(t.hub.connectionCount()).toBe(4);
    // a 的心跳被清：仍是 4 个（b、c、d、other），不是 5 个。
    expect(t.timerCount()).toBe(4);

    // 没被挤掉的（同用户的 b、c、新连接 d，别的用户）都还活着，且读到的
    // 下一帧就是变化帧：帧按入队顺序送达，说明它们没有被排进 retry 帧。
    t.hub.broadcast();
    for (const live of [b, c, d, other]) {
      expect(await nextFrame(live.reader)).toBe(CHANGE_FRAME);
    }

    // 再开第 5 条：按登记先后关下一条最旧的（b），不是随便一条。
    const e = await open(t.hub, "worker-1");
    expect(await nextFrame(b.reader)).toBe(EVICTED_RETRY_FRAME);
    await expectEnded(b.reader);
    expect(t.hub.connectionCount("worker-1")).toBe(3);
    t.hub.broadcast();
    for (const live of [c, d, e, other]) {
      expect(await nextFrame(live.reader)).toBe(CHANGE_FRAME);
    }
    for (const conn of [a, b, c, d, e, other]) conn.controller.abort();
    expect(t.hub.connectionCount()).toBe(0);
    expect(t.timerCount()).toBe(0);
  });

  it("被挤掉的连接之后 abort 不影响新登记（幂等清理）", async () => {
    const t = setup();
    const conns = [];
    for (let i = 0; i < 4; i += 1) conns.push(await open(t.hub, "worker-1"));

    conns[0]!.controller.abort();

    expect(t.hub.connectionCount("worker-1")).toBe(3);
    for (const conn of conns) conn.controller.abort();
  });
});

describe("实例退出（#2193）", () => {
  it("退出处理只在第一次建 LISTEN 时注册一次；调用后关闭所有 SSE 流（直接结束，不写 retry 帧）、stop LISTEN、登记与心跳回到 0", async () => {
    const t = setup();
    const conns = [
      await open(t.hub, "worker-1"),
      await open(t.hub, "worker-1"),
      await open(t.hub, "worker-2"),
    ];
    expect(t.exit.handlers).toHaveLength(1);

    t.exit.handlers[0]!();

    for (const conn of conns) await expectEnded(conn.reader);
    expect(t.hub.connectionCount()).toBe(0);
    expect(t.timerCount()).toBe(0);
    expect(t.listener.stop).toHaveBeenCalledTimes(1);

    // SIGTERM 之后再来 SIGINT：不重复 stop。
    t.exit.handlers[0]!();
    expect(t.listener.stop).toHaveBeenCalledTimes(1);
  });

  it("退出后再来的连接：流立刻结束，不登记、不排心跳、不重建 LISTEN", async () => {
    const t = setup();
    const first = await open(t.hub, "worker-1");
    t.exit.handlers[0]!();
    await expectEnded(first.reader);

    const controller = new AbortController();
    const reader = t.hub.connect("worker-1", controller.signal).getReader();

    await expectEnded(reader);
    expect(t.hub.connectionCount()).toBe(0);
    expect(t.timerCount()).toBe(0);
    expect(t.listener.calls()).toBe(1);
  });

  it("stop() reject：记一条日志，不冒成未处理 rejection", async () => {
    const t = setup();
    t.listener.stop.mockRejectedValueOnce(new Error("boom"));
    await open(t.hub, "worker-1");

    t.exit.handlers[0]!();
    await flush();

    expect(t.logs).toEqual(["[job-list-events] 退出时停止 LISTEN 出错：boom"]);
  });

  it("默认的退出注册（生产）：process.once 注册 SIGTERM 与 SIGINT 各一次、同一个 handler，调用即关流并 stop", async () => {
    vi.stubEnv("PROD", false);
    vi.stubEnv("NODE_ENV", "production");
    const registered: Array<[string, () => void]> = [];
    const once = vi.spyOn(process, "once").mockImplementation(((
      event: string,
      handler: () => void,
    ) => {
      registered.push([event, handler]);
      return process;
    }) as typeof process.once);
    try {
      const listener = fakeListenerFactory();
      const t = manualTimers();
      const hub = createJobListHub({
        createListener: listener.factory,
        timers: t.timers,
        log: () => {},
      });
      const a = await open(hub, "worker-1");
      await open(hub, "worker-2");

      expect(registered.map(([event]) => event)).toEqual(["SIGTERM", "SIGINT"]);
      expect(registered[0]![1]).toBe(registered[1]![1]);

      registered[0]![1]();
      await expectEnded(a.reader);
      expect(hub.connectionCount()).toBe(0);
      expect(listener.stop).toHaveBeenCalledTimes(1);
    } finally {
      once.mockRestore();
    }
  });

  it("默认的退出注册（非生产）：不经 process.once 注册 SIGTERM / SIGINT，Ctrl-C 行为交给默认或 vite", async () => {
    vi.stubEnv("PROD", false);
    vi.stubEnv("NODE_ENV", "development");
    const registered: string[] = [];
    const once = vi.spyOn(process, "once").mockImplementation(((
      event: string,
    ) => {
      registered.push(event);
      return process;
    }) as typeof process.once);
    try {
      const listener = fakeListenerFactory();
      const t = manualTimers();
      const hub = createJobListHub({
        createListener: listener.factory,
        timers: t.timers,
        log: () => {},
      });
      await open(hub, "worker-1");

      expect(listener.calls()).toBe(1);
      expect(registered).not.toContain("SIGTERM");
      expect(registered).not.toContain("SIGINT");
    } finally {
      once.mockRestore();
    }
  });
});

/** 假 pg Client（写法同 app/db/pg-listener.test.ts）。 */
class FakeClient extends EventEmitter implements ListenerClient {
  constructor(private readonly failListen: boolean) {
    super();
  }
  connect(): Promise<unknown> {
    return Promise.resolve();
  }
  query(): Promise<unknown> {
    return this.failListen
      ? Promise.reject(new Error("permission denied"))
      : Promise.resolve();
  }
  ended = false;
  end(): Promise<void> {
    if (!this.ended) {
      this.ended = true;
      queueMicrotask(() => this.emit("end"));
    }
    return Promise.resolve();
  }
}

/** 默认 listener 工厂 + 真 createPgListener，pg Client 与退避定时器换假的。 */
function setupRealListener(
  failListen: (index: number) => boolean = () => false,
) {
  const clients: FakeClient[] = [];
  const retry = new Map<number, () => void>();
  let nextId = 0;
  const pgTimers: ListenerTimers = {
    setTimeout(callback) {
      nextId += 1;
      retry.set(nextId, callback);
      return nextId;
    },
    clearTimeout(handle) {
      retry.delete(handle as number);
    },
  };
  pgOverride.current = {
    createClient: () => {
      const client = new FakeClient(failListen(clients.length));
      clients.push(client);
      return client;
    },
    timers: pgTimers,
  };
  const t = manualTimers();
  const logs: string[] = [];
  const hub = createJobListHub({
    timers: t.timers,
    onExit: () => {},
    log: (line) => logs.push(line),
  });
  function runRetry(): void {
    const callbacks = [...retry.values()];
    retry.clear();
    for (const callback of callbacks) callback();
  }
  return { hub, clients, logs, runRetry, retry };
}

describe("默认 listener 工厂（createPgListener 接线，#2193）", () => {
  it("用 JOB_OPENED_CHANNEL 和 getDatabaseUrl 建 LISTEN，日志出口就是 hub 的 log", async () => {
    const r = setupRealListener();
    const conn = await open(r.hub, "worker-1");

    expect(createPgListener).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(createPgListener).mock.calls[0]![0];
    expect(opts.channel).toBe("job_opened");
    expect(opts.channel).toBe(JOB_OPENED_CHANNEL);
    expect(opts.connectionString).toBe("postgres://example.invalid/db");
    opts.log!("探针");
    expect(r.logs).toEqual(["探针"]);
    conn.controller.abort();
  });

  it("NOTIFY 到来：每条连接收到固定一帧，payload（jobId）不透传", async () => {
    const r = setupRealListener();
    const a = await open(r.hub, "worker-1");
    const b = await open(r.hub, "worker-2");
    await flush();

    r.clients[0]!.emit("notification", {
      channel: JOB_OPENED_CHANNEL,
      payload: "job-secret-123",
    });

    expect(await nextFrame(a.reader)).toBe(CHANGE_FRAME);
    expect(await nextFrame(b.reader)).toBe(CHANGE_FRAME);
    await expectNoFrame(a.reader);
    a.controller.abort();
    b.controller.abort();
  });

  it("LISTEN 断线后重连成功：本实例每条连接各收到一次 data: changed", async () => {
    const r = setupRealListener();
    const a = await open(r.hub, "worker-1");
    const b = await open(r.hub, "worker-1");
    const c = await open(r.hub, "worker-2");
    await flush();
    expect(r.clients).toHaveLength(1);

    r.clients[0]!.emit("end");
    await flush();
    expect(r.retry.size).toBe(1);
    // 断开期间没有信号：先挂上读，重连前它不应返回。
    const frames = [a, b, c].map((conn) => {
      const state: { frame?: string } = {};
      const read = nextFrame(conn.reader).then((text) => (state.frame = text));
      return { conn, state, read };
    });
    await flush();
    expect(frames.map(({ state }) => state.frame)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    r.runRetry();
    await flush();
    expect(r.clients).toHaveLength(2);

    for (const { conn, read } of frames) {
      expect(await read).toBe(CHANGE_FRAME);
      await expectNoFrame(conn.reader);
    }
    expect(r.logs).toEqual([
      "[pg-listen] job_opened 断线重连成功，补发一次变化信号",
    ]);
    for (const conn of [a, b, c]) conn.controller.abort();
  });

  it("LISTEN 首连失败：只记一条日志（监听器记，hub 不重复），SSE 连接照常保持", async () => {
    const r = setupRealListener((index) => index === 0);
    const conn = await open(r.hub, "worker-1");
    await flush();
    await flush();

    expect(r.logs).toEqual([
      "[pg-listen] job_opened 连接失败，稍后重试：permission denied",
    ]);
    expect(r.hub.connectionCount()).toBe(1);
    r.hub.broadcast();
    expect(await nextFrame(conn.reader)).toBe(CHANGE_FRAME);
    conn.controller.abort();
  });
});
