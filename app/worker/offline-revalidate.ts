// 抢单列表的离线补刷（#3133，R6 GRAB-028）：断网期间收到 SSE 变化信号时，
// revalidate 的 .data 请求会失败、整页跳 500（网络恢复后组件已卸载，不
// 会自愈）。把 revalidate 包一层：在线照常直接刷新（原有行为不变）；离线
// 只记待刷新标记，等 online 事件到来再补一次刷新并清标记。纯逻辑、依赖
// 全部注入（isOnline / onlineTarget），不依赖 React：vitest 是 node 环境
// 没有 window，浏览器端接入见 use-job-list-live.tsx。navigator.onLine 在
// 「连着局域网但没外网」时仍为 true，这种断网在线状态测不出来：刷新仍
// 会失败，本票不处理（已知缺口，票面 Watch out）。

/** online 监听目标的最小切面（真实浏览器传 window，测试给假件）。 */
export type OnlineEventTarget = {
  addEventListener(type: "online", listener: () => void): void;
  removeEventListener(type: "online", listener: () => void): void;
};

export type OfflineDeferredRevalidateDeps = {
  revalidate: () => void;
  isOnline: () => boolean;
  onlineTarget: OnlineEventTarget;
};

export function offlineDeferredRevalidate({
  revalidate,
  isOnline,
  onlineTarget,
}: OfflineDeferredRevalidateDeps): {
  trigger(): void;
  dispose(): void;
} {
  // 离线期间攒的变化只在恢复时补一次：列表刷新是整页 loader 重跑，一次
  // 就能拿到最新状态，补多次只是多轮读库。恢复并补刷后再离线、再有变化
  // 时，标记重新记下，下次恢复再补。
  let pending = false;
  const onOnline = () => {
    if (!pending) return;
    pending = false;
    revalidate();
  };
  onlineTarget.addEventListener("online", onOnline);
  return {
    trigger() {
      if (isOnline()) {
        revalidate();
        return;
      }
      pending = true;
    },
    dispose() {
      onlineTarget.removeEventListener("online", onOnline);
    },
  };
}
