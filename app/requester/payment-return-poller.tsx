// 付款回跳的自动等待（#1874，#1852 拆 3/6）：挂载即每
// PAYMENT_POLL_INTERVAL_MS 重新取数一次，最多 PAYMENT_POLL_MAX_ATTEMPTS
// 次（约 30 秒），卸载或重渲染出条件即停。轮询只能在浏览器端做（Web 进
// 程不能起定时器，多实例约束），所以放在 app/requester/ 而不是路由模块：
// conventions.test.ts 按文本挡 Web 入口（app/routes/）的 setInterval(，
// 这里的定时器只跑在浏览器（SSR 时 effect 不执行，渲染为 null）。
import { useEffect } from "react";
import { useRevalidator } from "react-router";

import {
  PAYMENT_POLL_INTERVAL_MS,
  shouldKeepPolling,
} from "./payment-return";

export function PaymentReturnPoller() {
  const { revalidate } = useRevalidator();
  useEffect(() => {
    // attempts 是已完成的取数次数：计到上限就清掉定时器（恢复页面上
    // 现有的 Pay now 显示），不再无限取数。付款记录推进后 loader 重跑
    // 把 awaitingPaymentConfirmation 变 false，调用方卸载本组件，同样
    // 走这里的清理。
    let attempts = 0;
    const timer = setInterval(() => {
      if (!shouldKeepPolling(attempts)) {
        clearInterval(timer);
        return;
      }
      attempts += 1;
      revalidate();
    }, PAYMENT_POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [revalidate]);
  return null;
}
