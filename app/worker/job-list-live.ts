// 抢单列表实时更新的浏览器端纯逻辑（#2194，#1108 拆 4/5）：连 #2192 的
// /worker/job-list-events，把无业务数据的变化信号变成「重新加载」。依赖
// （EventSource、document、定时器）全部注入，模块不依赖 React：vitest 是
// node 环境没有 DOM、SSR 不执行 effect，纯逻辑才能单测（React 入口见
// use-job-list-live.tsx）。防抖在浏览器端做（服务端不做，PROJECT.md
// 「安全与部署 → 推送连接」）。
//
// 服务端事实（#2192，只读）：变化信号是无事件名的 data: changed 帧，监听
// message 即可，内容不解析——事件只是信号，谁能看到什么仍由 /worker/jobs
// 的 loader 判断；心跳是注释帧，浏览器不触发事件。EventSource 自己断线
// 重连：error 什么都不做（更不能 close()，那会关掉浏览器自带的自动重连），
// 重连成功表现为第二次及以后的 open，各补一次重新加载；首次 open 不触发，
// 否则每次进页面都多跑一遍 loader。页面切回前台（visibilitychange →
// visible）也补一次。环境没有 EventSource、连接失败时什么都不做，页面
// 照常可用，列表仍是 loader 给的内容，手动刷新照常有效。

export const DEBOUNCE_MS = 1000;

/** #2192 的变化信号通道（Worker 200；未登录 401、非 Worker 403）。 */
const EVENT_SOURCE_URL = "/worker/job-list-events";

/** 真实 EventSource 的最小切面（注入用，测试给假件）。 */
export type EventSourceLike = {
  addEventListener(type: string, listener: () => void): void;
  close(): void;
};

// 定时器句柄类型不写死（浏览器返回 number、Node 返回对象）：setTimeout /
// clearTimeout 用方法签名声明，方法签名在 strictFunctionTypes 下按双变
// 检查，注入真实全局（句柄类型互不相容）才接得住。
export type JobListLiveTimers = {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/**
 * 真实全局定时器的包装：每次调用时再取 globalThis 上的函数、以普通函数
 * 形式调用。不能直接传 `{ setTimeout, clearTimeout }`——纯逻辑按
 * `deps.timers.setTimeout(...)` 方法调用，this 成了这个普通对象，浏览器
 * 原生定时器会抛 Illegal invocation，防抖定时器建不起来（#2194 浏览器
 * 验收）。只在调用时访问全局，模块顶层不碰 window。
 */
export function globalTimers(): JobListLiveTimers {
  return {
    setTimeout: (callback, ms) => {
      const native = globalThis.setTimeout;
      return native(callback, ms);
    },
    clearTimeout: (handle) => {
      const native = globalThis.clearTimeout;
      native(handle as Parameters<typeof globalThis.clearTimeout>[0]);
    },
  };
}

export type JobListLiveDocument = {
  visibilityState: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

export type JobListLiveDeps = {
  /** 缺省或返回 undefined（环境没有 EventSource）时不建连接、不抛错。 */
  createEventSource?: (url: string) => EventSourceLike | undefined;
  revalidate: () => void;
  timers: JobListLiveTimers;
  document?: JobListLiveDocument;
};

export function createJobListLive(deps: JobListLiveDeps): {
  start(): void;
  stop(): void;
} {
  let started = false;
  let eventSource: EventSourceLike | undefined;
  let opened = false;
  let debounceHandle: unknown = undefined;

  // 1 秒尾沿防抖：每个信号把定时器重置，1 秒内不再来信号才重新加载。
  const revalidateAfterDebounce = () => {
    if (debounceHandle !== undefined) {
      deps.timers.clearTimeout(debounceHandle);
    }
    debounceHandle = deps.timers.setTimeout(() => {
      debounceHandle = undefined;
      deps.revalidate();
    }, DEBOUNCE_MS);
  };

  const handleOpen = () => {
    if (!opened) {
      // 首次 open 不触发：连接建立不是变化。重连成功靠第二次及以后的
      // open 识别，各补一次重新加载（服务端补发信号也会多这一次，无碍）。
      opened = true;
      return;
    }
    deps.revalidate();
  };

  const handleMessage = () => {
    revalidateAfterDebounce();
  };

  // error 什么都不做：EventSource 自己会自动重连，close() 会把它关掉；
  // 401/403 或非 event-stream 时浏览器直接 CLOSED 不再重试，页面保持
  // loader 给的内容，手动刷新照常有效。
  const handleError = () => {
    // 故意空：见上注释。
  };

  const handleVisibilityChange = () => {
    if (deps.document?.visibilityState === "visible") {
      deps.revalidate();
    }
  };

  const start = () => {
    if (started) return;
    started = true;
    if (deps.createEventSource !== undefined) {
      try {
        eventSource = deps.createEventSource(EVENT_SOURCE_URL);
      } catch {
        // 构造失败等同环境不支持：不建连接、不抛错。
        eventSource = undefined;
      }
    }
    if (eventSource !== undefined) {
      eventSource.addEventListener("open", handleOpen);
      eventSource.addEventListener("message", handleMessage);
      eventSource.addEventListener("error", handleError);
    }
    deps.document?.addEventListener("visibilitychange", handleVisibilityChange);
  };

  const stop = () => {
    if (!started) return;
    started = false;
    eventSource?.close();
    eventSource = undefined;
    opened = false;
    if (debounceHandle !== undefined) {
      deps.timers.clearTimeout(debounceHandle);
      debounceHandle = undefined;
    }
    deps.document?.removeEventListener(
      "visibilitychange",
      handleVisibilityChange,
    );
  };

  return { start, stop };
}
