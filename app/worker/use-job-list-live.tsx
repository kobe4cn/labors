// 抢单列表实时更新的 React 入口（#2194，#1108 拆 4/5）：effect 里构造
// 真实依赖并 start，卸载时 stop。EventSource / document 只在浏览器存在，
// 只在 effect 里访问（模块顶层访问 SSR 会炸）；SSR 与
// renderToStaticMarkup 不执行 effect，路由渲染测试不受影响。定时器在
// 浏览器端跑，放 app/worker/ 而不是路由模块（conventions.test.ts 按文本
// 挡 Web 入口的定时器写法）。revalidate 放进 ref：重新加载触发重渲染，
// 不能因为函数引用变了就重建连接（写法同 payment-return-poller）。
// #3133（GRAB-028）：revalidate 先过 offlineDeferredRevalidate 再给
// createJobListLive——防抖后、重连 open、页面 visible 三处都经这一个
// 入口，断网期间的信号改成记待刷新标记、恢复后补一次，不在线上撞 500。
import { useEffect, useRef } from "react";
import { useRevalidator } from "react-router";

import { createJobListLive, globalTimers } from "./job-list-live";
import { offlineDeferredRevalidate } from "./offline-revalidate";

export function useJobListLive(): void {
  const { revalidate } = useRevalidator();
  const revalidateRef = useRef(revalidate);
  revalidateRef.current = revalidate;
  useEffect(() => {
    const revalidateNow = () => {
      revalidateRef.current();
    };
    // 离线补刷只在浏览器接（onlineTarget 是 window）；没有 window（SSR，
    // effect 其实不跑，这里只是类型上兜一层）直接用原 revalidate。
    const deferred =
      typeof window === "undefined"
        ? undefined
        : offlineDeferredRevalidate({
            revalidate: revalidateNow,
            isOnline: () => navigator.onLine,
            onlineTarget: window,
          });
    const live = createJobListLive({
      // 环境没有 EventSource 时不传 createEventSource：纯逻辑不建连接、
      // 不报错，页面照常可用。
      ...(typeof EventSource === "undefined"
        ? {}
        : {
            createEventSource: (url: string) => new EventSource(url),
          }),
      revalidate: deferred ? deferred.trigger : revalidateNow,
      // 不能直接传 { setTimeout, clearTimeout }：按方法调用时 this 不是
      // window，浏览器原生定时器抛 Illegal invocation。
      timers: globalTimers(),
      ...(typeof document === "undefined" ? {} : { document }),
    });
    live.start();
    return () => {
      live.stop();
      // 连接停了补刷标记也没有意义，监听一并摘掉。
      deferred?.dispose();
    };
  }, []);
}
