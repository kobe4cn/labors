// Job 详情页重新获得焦点时重新拉取 loader 的浏览器端纯逻辑（#3061，
// #3031 部分 2b）：监听 document 的 visibilitychange（变 visible）与
// window 的 focus，任一发生就请求一次重新加载——单已被别人抢走时，
// 不点按钮就显示已被抢。两个事件在切回标签页时几乎同时到达，合并去重：
// 第一个事件把重新加载排进微任务，去重窗口内后来的事件一律跳过；
// revalidator 还在重新加载（state 非 idle）时也跳过。依赖（document、
// window）全部注入，模块不依赖 React：vitest 是 node 环境没有 DOM、
// SSR 不执行 effect，纯逻辑才能单测（React 入口见
// use-revalidate-on-focus.tsx）。浏览器端事件监听不违反多实例约定
//（服务端无定时器、无状态）。

export type RevalidateOnFocusDocument = {
  visibilityState: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

export type RevalidateOnFocusWindow = {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

export type RevalidateOnFocusDeps = {
  document?: RevalidateOnFocusDocument;
  window?: RevalidateOnFocusWindow;
  revalidate: () => void;
  /** revalidator 当前状态（"idle" / "loading"）：非 idle 时跳过。用
   * getter 而不是值——revalidate 触发重渲染之后状态才变，取值要在
   * 事件发生时进行。 */
  state: () => string;
};

export function createRevalidateOnFocus(deps: RevalidateOnFocusDeps): {
  start(): void;
  stop(): void;
} {
  // 去重窗口：从排进微任务到微任务执行之间，后来的事件一律跳过；微
  // 任务把窗口关上（scheduled 复位），之后的事件再排新一轮。
  let scheduled = false;

  const request = () => {
    if (scheduled) return;
    if (deps.state() !== "idle") return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      deps.revalidate();
    });
  };

  const handleVisibilityChange = () => {
    if (deps.document?.visibilityState === "visible") request();
  };

  const start = () => {
    deps.document?.addEventListener("visibilitychange", handleVisibilityChange);
    deps.window?.addEventListener("focus", request);
  };

  const stop = () => {
    deps.document?.removeEventListener(
      "visibilitychange",
      handleVisibilityChange,
    );
    deps.window?.removeEventListener("focus", request);
  };

  return { start, stop };
}
