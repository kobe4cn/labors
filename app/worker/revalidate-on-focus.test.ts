// Job 详情页重新获得焦点时重新拉取 loader 的纯逻辑测试（#3061，#3031
// 部分 2b）：vitest 是 node 环境没有 DOM，document、window 全部注入假件
//（写法照 job-list-live.test.ts）。去重用微任务做，await Promise.resolve()
// 排在去重微任务之后，回来再断言 revalidate 调用次数：visible / focus
// 各触发一次、hidden 不触发、两事件同时只触发一次、revalidating 时跳过、
// 卸载后不再触发。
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

function createDeps(visibilityState = "visible") {
  const revalidate = vi.fn();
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

/** 冲掉去重微任务：它先排队（先执行），await 的续体排在它后面。 */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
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
