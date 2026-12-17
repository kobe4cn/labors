// 付款回跳的自动等待（#1874，#1852 拆 3/6）：active 时每
// PAYMENT_POLL_INTERVAL_MS 重新取数一次，最多 PAYMENT_POLL_MAX_ATTEMPTS
// 次（约 30 秒），卸载或 active 变 false 即停。轮询只能在浏览器端做（Web
// 进程不能起定时器，多实例约束），所以放在 app/requester/ 而不是路由模块：
// conventions.test.ts 按文本挡 Web 入口（app/routes/）的定时器写法，
// 这里的定时器只跑在浏览器（SSR 时 effect 不执行）。
import { useEffect, useRef, useState } from "react";
import { useRevalidator } from "react-router";

import {
  PAYMENT_POLL_INTERVAL_MS,
  shouldKeepPolling,
} from "./payment-return";

/**
 * 返回已完成的取数次数，调用方交给 isConfirmingPayment 决定显示确认提示
 * 还是 Pay now：计满上限后定时器清掉、次数停在上限，提示换回 Pay now
 * （loader 仍下发 awaitingPaymentConfirmation true 也一样）。resetKey
 * （jobId）变了从 0 重新计，换一张单不沿用上一张的次数。
 */
export function usePaymentReturnPolling(
  active: boolean,
  resetKey: string,
): number {
  const { revalidate } = useRevalidator();
  // revalidate 放进 ref：每次取数后页面重渲染，不能因为函数引用变了就
  // 重启定时器、把次数清零（那样会无限取数）。
  const revalidateRef = useRef(revalidate);
  revalidateRef.current = revalidate;
  const [state, setState] = useState({ key: resetKey, attempts: 0 });
  useEffect(() => {
    if (!active) return;
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      revalidateRef.current();
      setState({ key: resetKey, attempts });
      if (!shouldKeepPolling(attempts)) clearInterval(timer);
    }, PAYMENT_POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [active, resetKey]);
  return state.key === resetKey ? state.attempts : 0;
}
