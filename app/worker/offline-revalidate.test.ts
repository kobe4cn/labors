// offlineDeferredRevalidate 的单测（#3133，R6 GRAB-028）：在线直接刷新、
// 离线只记标记、恢复后补刷一次。假对象写法照 job-list-live.test.ts：
// revalidate 是 vi.fn，onlineTarget 记下监听器、emit 手动触发 online。
import { describe, expect, it, vi } from "vitest";

import {
  offlineDeferredRevalidate,
  type OnlineEventTarget,
} from "./offline-revalidate";

/** 记下 online 监听器、手动 emit 的假目标（真实浏览器是 window）。 */
function createFakeTarget() {
  const listeners: Array<() => void> = [];
  const target: OnlineEventTarget = {
    addEventListener(type, listener) {
      if (type === "online") listeners.push(listener);
    },
    removeEventListener(type, listener) {
      if (type === "online") {
        const index = listeners.indexOf(listener);
        if (index !== -1) listeners.splice(index, 1);
      }
    },
  };
  return {
    target,
    emitOnline() {
      for (const listener of [...listeners]) listener();
    },
    listenerCount() {
      return listeners.length;
    },
  };
}

describe("offlineDeferredRevalidate", () => {
  it("在线时 trigger 直接刷新（原有行为不变），online 事件不额外刷新", () => {
    const revalidate = vi.fn();
    const { target, emitOnline } = createFakeTarget();
    const deferred = offlineDeferredRevalidate({
      revalidate,
      isOnline: () => true,
      onlineTarget: target,
    });

    deferred.trigger();
    deferred.trigger();
    expect(revalidate).toHaveBeenCalledTimes(2);

    // 在线期间攒不下标记：online 事件来了也不能多刷一次。
    emitOnline();
    expect(revalidate).toHaveBeenCalledTimes(2);

    deferred.dispose();
  });

  it("离线时 trigger 跳过刷新，online 后补刷一次且只一次", () => {
    const revalidate = vi.fn();
    const { target, emitOnline } = createFakeTarget();
    let online = false;
    const deferred = offlineDeferredRevalidate({
      revalidate,
      isOnline: () => online,
      onlineTarget: target,
    });

    deferred.trigger();
    expect(revalidate).not.toHaveBeenCalled();

    online = true;
    emitOnline();
    expect(revalidate).toHaveBeenCalledTimes(1);

    // 标记已清：重复的 online 事件不再刷新。
    emitOnline();
    expect(revalidate).toHaveBeenCalledTimes(1);

    deferred.dispose();
  });

  it("离线多次 trigger 只攒一个标记，恢复后只补一次", () => {
    const revalidate = vi.fn();
    const { target, emitOnline } = createFakeTarget();
    let online = false;
    const deferred = offlineDeferredRevalidate({
      revalidate,
      isOnline: () => online,
      onlineTarget: target,
    });

    deferred.trigger();
    deferred.trigger();
    deferred.trigger();
    expect(revalidate).not.toHaveBeenCalled();

    online = true;
    emitOnline();
    expect(revalidate).toHaveBeenCalledTimes(1);

    deferred.dispose();
  });

  it("恢复补刷后再离线、再有变化：标记重新记下，下次恢复再补一次", () => {
    const revalidate = vi.fn();
    const { target, emitOnline } = createFakeTarget();
    let online = true;
    const deferred = offlineDeferredRevalidate({
      revalidate,
      isOnline: () => online,
      onlineTarget: target,
    });

    online = false;
    deferred.trigger();
    online = true;
    emitOnline();
    expect(revalidate).toHaveBeenCalledTimes(1);

    online = false;
    deferred.trigger();
    expect(revalidate).toHaveBeenCalledTimes(1);
    online = true;
    emitOnline();
    expect(revalidate).toHaveBeenCalledTimes(2);

    deferred.dispose();
  });

  it("dispose 后不再监听 online：恢复也不补刷", () => {
    const revalidate = vi.fn();
    const { target, emitOnline, listenerCount } = createFakeTarget();
    let online = false;
    const deferred = offlineDeferredRevalidate({
      revalidate,
      isOnline: () => online,
      onlineTarget: target,
    });

    deferred.trigger();
    deferred.dispose();
    expect(listenerCount()).toBe(0);

    online = true;
    emitOnline();
    expect(revalidate).not.toHaveBeenCalled();
  });
});
