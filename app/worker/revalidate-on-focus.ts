// Job 详情页重新获得焦点时重新拉取 loader 的浏览器端纯逻辑（#3061，
// #3031 部分 2b）：监听 document 的 visibilitychange（变 visible）与
// window 的 focus，任一发生就请求一次重新加载——单已被别人抢走时，
// 不点按钮就显示已被抢。两个事件在切回标签页时几乎同时到达，但在真实
// 浏览器里是两个独立的任务（中间清空一次微任务队列，React Router 的重
// 渲染又在之后的宏任务里），所以不能靠微任务或 state 去重：revalidate()
// 返回的 promise 未 settle 期间（inFlight）后来的事件一律跳过，settle
// 后（成功或失败）复位；revalidator 还在重新加载（state 非 idle）时也
// 跳过。依赖（document、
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
  /** useRevalidator().revalidate：返回的 promise settle 前视为重新加载
   * 进行中，期间的焦点事件跳过。 */
  revalidate: () => Promise<void>;
  /** revalidator 当前状态（"idle" / "loading"）：非 idle 时跳过。用
   * getter 而不是值——revalidate 触发重渲染之后状态才变，取值要在
   * 事件发生时进行。 */
  state: () => string;
};

export function createRevalidateOnFocus(deps: RevalidateOnFocusDeps): {
  start(): void;
  stop(): void;
} {
  // 去重：从调用 revalidate() 到它返回的 promise settle 之间，后来的
  // 事件一律跳过；settle（成功或失败）后复位，之后的事件再发新一轮。
  let inFlight = false;

  const request = () => {
    if (inFlight) return;
    if (deps.state() !== "idle") return;
    inFlight = true;
    let pending: Promise<void>;
    try {
      pending = deps.revalidate();
    } catch (error) {
      inFlight = false;
      throw error;
    }
    // 失败只复位标志：重新加载失败由路由的错误处理负责，这里吞掉
    // rejection 免得变成未处理的 promise 拒绝。
    pending
      .finally(() => {
        inFlight = false;
      })
      .catch(() => {});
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
