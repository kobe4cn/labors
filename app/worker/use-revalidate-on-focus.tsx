// Job 详情页重新获得焦点时重新拉取 loader 的 React 入口（#3061，#3031
// 部分 2b）：effect 里构造真实依赖并 start，卸载时 stop。document /
// window 只在浏览器存在，只在 effect 里访问（模块顶层访问 SSR 会炸）；
// SSR 与 renderToStaticMarkup 不执行 effect，路由渲染测试不受影响。
// revalidate / state 放进 ref：重新加载触发重渲染，不能因为函数引用
// 变了就重新挂监听（写法同 use-job-list-live）。
import { useEffect, useRef } from "react";
import { useRevalidator } from "react-router";

import { createRevalidateOnFocus } from "./revalidate-on-focus";

export function useRevalidateOnFocus(): void {
  const { revalidate, state } = useRevalidator();
  const depsRef = useRef({ revalidate, state });
  depsRef.current = { revalidate, state };
  useEffect(() => {
    const focus = createRevalidateOnFocus({
      // 环境没有 document / window 时不传：纯逻辑不挂监听、不报错，
      // 页面照常可用。
      ...(typeof document === "undefined" ? {} : { document }),
      ...(typeof window === "undefined" ? {} : { window }),
      revalidate: () => {
        depsRef.current.revalidate();
      },
      state: () => depsRef.current.state,
    });
    focus.start();
    return () => {
      focus.stop();
    };
  }, []);
}
