// 水合标记与水合前控件值读回（#3507）：发单页在慢网 / 慢机上，用户在
// 水合完成前就能操作 SSR 出来的表单；受控控件的初始 state 是空值，水合
// 提交时 React 会把 DOM 改回 prop，用户选好的 Category、填的价格就被悄悄
// 清空。这里的两个函数分别解决「什么时候算水合完成」和「水合时把用户
// 已操作的值读回初始 state」。

/**
 * 水合完成后给根元素打 data-hydrated="true"。只在客户端 effect 里调用
 * （root.tsx 的 Layout），SSR 输出里没有这个属性——否则标记会在水合前
 * 出现，e2e 的 waitForHydration 就失去意义。放 Layout 而不是 App：错误页
 * （ErrorBoundary 也由 Layout 包裹）水合后同样有标记。
 */
export function markHydrated(root: HTMLElement): void {
  root.dataset.hydrated = "true";
}

/**
 * 首次水合时读回用户在水合前已操作的控件值，其余情况一律回落 fallback。
 * 只在首次水合读：html 已带 data-hydrated 说明是客户端导航后新挂载的页面
 * （requester.jobs.$jobId 也有 name="price"），此刻本页表单还不在 DOM 里，
 * 不能去旧 DOM 翻同名控件。控件找不到或值为空时也回落——state 与 SSR
 * 渲染的空值一致，水合不会改动用户看到的内容。必须在 useState 惰性初始化
 * 里调用：effect 跑的时候 React 已完成水合提交，DOM 已被改回 prop，晚了。
 * 读回的值不能直接当受控 state 的初值：首次渲染与 SSR 输出不一致会触发
 * hydration mismatch、整棵重建，水合前填的其他非受控字段跟着丢；先存起来，
 * 水合后在 layout effect 里再写进 state（见 requester.jobs.new）。
 */
export function preHydrationValue(
  form: ParentNode | null,
  name: string,
  fallback: string,
): string {
  if (
    typeof document === "undefined" ||
    document.documentElement.dataset.hydrated === "true" ||
    form === null
  ) {
    return fallback;
  }
  const control = form.querySelector<HTMLInputElement | HTMLSelectElement>(
    `[name="${name}"]`,
  );
  const value = control?.value;
  return value !== undefined && value !== "" ? value : fallback;
}
