// Job 详情页重新获得焦点时重新拉取 loader 的纯逻辑测试（#3061，#3031
// 部分 2b）：vitest 是 node 环境没有 DOM，document、window 全部注入假件
//（写法照 job-list-live.test.ts）。visible / focus 各触发一次、hidden 不
// 触发、两事件同时只触发一次、两事件隔一个宏任务（真实切回标签页时是两个
// 独立任务）而上一次 revalidate 的 promise 未决时仍只触发一次、promise
// resolve / reject 后都能再次触发、revalidating 时跳过、卸载后不再触发。
import { describe, expect, it, vi } from "vitest";

import { createRevalidateOnFocus } from "./revalidate-on-focus";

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

/** 假 window：可派发 focus。 */
function createFakeWindow() {
  const listeners = new Map<string, Array<() => void>>();
  return {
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
    emit(type: string): void {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener();
      }
    },
  };
}

function createDeps(
  visibilityState = "visible",
  revalidate = vi.fn((): Promise<void> => Promise.resolve()),
) {
  const document = createFakeDocument(visibilityState);
  const window = createFakeWindow();
  let state = "idle";
  return {
    document,
    window,
    revalidate,
    setState(next: string): void {
      state = next;
    },
    deps: {
      document,
      window,
      revalidate,
      state: (): string => state,
    },
  };
}

/** 冲掉微任务（revalidate promise settle 后复位 inFlight 的回调）。 */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
}

/** 跨一个宏任务：途中微任务队列被清空，模拟两个独立的浏览器事件任务。 */
async function nextMacrotask(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 手动控制 settle 的 promise。 */
function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createRevalidateOnFocus", () => {
  it("visibilitychange 变 visible 触发一次重新加载", async () => {
    const { deps, document } = createDeps("hidden");
    const focus = createRevalidateOnFocus(deps);
    focus.start();

    document.setVisibility("visible");
    document.emit("visibilitychange");
    await flushMicrotasks();

    expect(deps.revalidate).toHaveBeenCalledTimes(1);
  });

  it("visibilitychange 变 hidden 不触发", async () => {
    const { deps, document } = createDeps();
    const focus = createRevalidateOnFocus(deps);
    focus.start();

    document.setVisibility("hidden");
    document.emit("visibilitychange");
    await flushMicrotasks();

    expect(deps.revalidate).not.toHaveBeenCalled();
  });

  it("window focus 触发一次重新加载", async () => {
    const { deps, window } = createDeps();
    const focus = createRevalidateOnFocus(deps);
    focus.start();

    window.emit("focus");
    await flushMicrotasks();

    expect(deps.revalidate).toHaveBeenCalledTimes(1);
  });

  it("focus 与 visibilitychange 同时发生只触发一次（合并去重）", async () => {
    const { deps, document, window } = createDeps("hidden");
    const focus = createRevalidateOnFocus(deps);
    focus.start();

    // 切回标签页时两个事件几乎同时到达：去重窗口内只重新加载一次。
    document.setVisibility("visible");
    document.emit("visibilitychange");
    window.emit("focus");
    await flushMicrotasks();

    expect(deps.revalidate).toHaveBeenCalledTimes(1);
  });

  it("两事件隔一个宏任务到达、上一次 revalidate 未决时只触发一次；resolve 后再 focus 才再触发", async () => {
    const pending = deferred();
    const revalidate = vi.fn((): Promise<void> => pending.promise);
    const { deps, document, window } = createDeps("hidden", revalidate);
    const focus = createRevalidateOnFocus(deps);
    focus.start();

    // 真实浏览器里 visibilitychange 与 focus 是两个任务，中间清空一次微
    // 任务队列；state() 仍是 "idle"（React 还没重渲染）。
    document.setVisibility("visible");
    document.emit("visibilitychange");
    await nextMacrotask();
    window.emit("focus");
    await nextMacrotask();
    expect(revalidate).toHaveBeenCalledTimes(1);

    pending.resolve();
    await nextMacrotask();
    window.emit("focus");
    await flushMicrotasks();
    expect(revalidate).toHaveBeenCalledTimes(2);
  });

  it("revalidate 的 promise reject 后标志也复位，下次焦点事件再触发", async () => {
    const pending = deferred();
    const revalidate = vi.fn((): Promise<void> => pending.promise);
    const { deps, window } = createDeps("visible", revalidate);
    const focus = createRevalidateOnFocus(deps);
    focus.start();

    window.emit("focus");
    await nextMacrotask();
    window.emit("focus");
    await nextMacrotask();
    expect(revalidate).toHaveBeenCalledTimes(1);

    pending.reject(new Error("network"));
    await nextMacrotask();
    window.emit("focus");
    await flushMicrotasks();
    expect(revalidate).toHaveBeenCalledTimes(2);
  });

  it("正在 revalidating（state 非 idle）时跳过", async () => {
    const { deps, document, window, setState } = createDeps();
    setState("loading");
    const focus = createRevalidateOnFocus(deps);
    focus.start();

    document.emit("visibilitychange");
    window.emit("focus");
    await flushMicrotasks();

    expect(deps.revalidate).not.toHaveBeenCalled();
  });

  it("stop（卸载）后不再触发", async () => {
    const { deps, document, window } = createDeps();
    const focus = createRevalidateOnFocus(deps);
    focus.start();
    focus.stop();

    document.emit("visibilitychange");
    window.emit("focus");
    await flushMicrotasks();

    expect(deps.revalidate).not.toHaveBeenCalled();
  });
});
