// createJobListHub 的推送与清理分支（#2192）：注入假 LISTEN 工厂和手动
// 定时器，不连库、不靠真实等待（写法同 app/db/pg-listener.test.ts）。
// 帧按完整字节串断言：事件只是变化信号，多一个字节（比如透传 NOTIFY
// payload 里的 jobId）都算违背 PROJECT.md「推送连接」的边界。
import { describe, expect, it, vi } from "vitest";

import type { PgListener } from "../db/pg-listener";
import {
  CHANGE_FRAME,
  HEARTBEAT_FRAME,
  HEARTBEAT_MS,
  createJobListHub,
  getJobListHub,
} from "./job-list-events.server";

/** 假 LISTEN 工厂：数调用次数（N 条连接只建一条 LISTEN 靠它断言）。 */
function fakeListenerFactory(ready: Promise<void> = Promise.resolve()) {
  let calls = 0;
  const factory = (): PgListener => {
    calls += 1;
    return { ready, stop: async () => {} };
  };
  return { factory, calls: () => calls };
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
  const logs: string[] = [];
  const hub = createJobListHub({
    createListener: listener.factory,
    timers: t.timers,
    log: (line) => logs.push(line),
  });
  return { hub, listener, ...t, logs };
}

const decoder = new TextDecoder();

/** 读下一帧并按 UTF-8 解码成完整串（每帧一次 enqueue，正好对齐）。 */
async function nextFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  const { value } = await reader.read();
  return decoder.decode(value);
}

describe("createJobListHub（#2192）", () => {
  it("模块加载 / 建中枢时不开任何连接：第一次 connect 才建 LISTEN", () => {
    const t = setup();
    expect(t.listener.calls()).toBe(0);
    expect(t.hub.connectionCount()).toBe(0);

    const controller = new AbortController();
    t.hub.connect("worker-1", controller.signal);
    expect(t.listener.calls()).toBe(1);
    expect(t.hub.connectionCount()).toBe(1);
    controller.abort();
  });

  it("broadcast 给每条已登记连接发固定一帧 data: changed（完整字节串，不带业务数据）", async () => {
    const t = setup();
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const readerA = t.hub.connect("worker-1", controllerA.signal).getReader();
    const readerB = t.hub.connect("worker-2", controllerB.signal).getReader();

    t.hub.broadcast();

    expect(new Uint8Array(await readerA.read().then((r) => r.value!))).toEqual(
      new TextEncoder().encode(CHANGE_FRAME),
    );
    expect(await nextFrame(readerB)).toBe(CHANGE_FRAME);
  });

  it("变化信号只有一帧：再读没有更多数据排队，NOTIFY payload（jobId）也不透传", async () => {
    const t = setup();
    const controller = new AbortController();
    const reader = t.hub.connect("worker-1", controller.signal).getReader();

    t.hub.broadcast();
    expect(await nextFrame(reader)).toBe(CHANGE_FRAME);

    let settled = false;
    void reader.read().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    controller.abort();
  });

  it("心跳：连接后 25 秒前没有帧，25 秒时一帧注释帧，之后每 25 秒再来一帧", async () => {
    const t = setup();
    const controller = new AbortController();
    const reader = t.hub.connect("worker-1", controller.signal).getReader();
    expect(t.dueInMs()).toEqual([HEARTBEAT_MS]);

    let frame: string | undefined;
    const pending = nextFrame(reader).then((text) => (frame = text));
    t.advance(HEARTBEAT_MS - 1);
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

  it("request.signal abort：登记回到 0、心跳定时器被清，之后 advance 也不再发帧", async () => {
    const t = setup();
    const controller = new AbortController();
    const reader = t.hub.connect("worker-1", controller.signal).getReader();
    expect(t.hub.connectionCount()).toBe(1);
    expect(t.timerCount()).toBe(1);

    controller.abort();

    expect(t.hub.connectionCount()).toBe(0);
    expect(t.timerCount()).toBe(0);
    let settled = false;
    void reader.read().then(() => {
      settled = true;
    });
    t.advance(HEARTBEAT_MS * 3);
    t.hub.broadcast();
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  it("流 cancel()：登记回到 0、心跳定时器被清", async () => {
    const t = setup();
    const controller = new AbortController();
    const stream = t.hub.connect("worker-1", controller.signal);
    const reader = stream.getReader();
    expect(t.hub.connectionCount()).toBe(1);

    await reader.cancel("下游不要了");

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
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const readerA = t.hub.connect("worker-1", controllerA.signal).getReader();
    const readerB = t.hub.connect("worker-1", controllerB.signal).getReader();
    expect(t.hub.connectionCount()).toBe(2);

    controllerA.abort();
    expect(t.hub.connectionCount()).toBe(1);

    t.hub.broadcast();
    expect(await nextFrame(readerB)).toBe(CHANGE_FRAME);
    controllerB.abort();
  });

  it("开 N 条 SSE 连接只建一条 LISTEN：listener 工厂只被调用一次，连接全断也不重建", () => {
    const t = setup();
    const controllers = ["worker-1", "worker-2", "worker-1"].map((userId) => {
      const controller = new AbortController();
      t.hub.connect(userId, controller.signal);
      return controller;
    });
    expect(t.listener.calls()).toBe(1);

    for (const controller of controllers) controller.abort();
    expect(t.hub.connectionCount()).toBe(0);

    const controller = new AbortController();
    t.hub.connect("worker-1", controller.signal);
    expect(t.listener.calls()).toBe(1);
    controller.abort();
  });

  it("LISTEN 首连失败（ready reject）：被 .catch 接住成日志，SSE 连接照常保持", async () => {
    const ready = Promise.reject(new Error("permission denied"));
    ready.catch(() => {}); // 测试自建的这份接住，未处理 rejection 由 hub 的 catch 负责验证
    const t = setup(ready);
    const controller = new AbortController();
    const reader = t.hub.connect("worker-1", controller.signal).getReader();

    await Promise.resolve();
    await Promise.resolve();
    expect(t.hub.connectionCount()).toBe(1);
    expect(t.logs.some((line) => line.includes("LISTEN 连接失败"))).toBe(true);

    t.hub.broadcast();
    expect(await nextFrame(reader)).toBe(CHANGE_FRAME);
    controller.abort();
  });

  it("getJobListHub 是进程级单例：多次取同一实例（globalThis 挂载，热更新不重复建）", () => {
    expect(getJobListHub()).toBe(getJobListHub());
  });
});
