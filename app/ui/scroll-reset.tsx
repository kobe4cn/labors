// 外壳内切换页面时把内容区滚回顶部（#160）：滚动容器在各应用外壳的内容区里，
// 不是 window，框架的 ScrollRestoration 管不到。外壳组件本身不依赖 router
// （裸渲染测试、dev.ui.tsx 都不包 router 直接渲染），所以归零的标记
// data-scroll-reset 加在外壳内容区上，由 root 布局里的 ScrollContainerReset
// 统一监听 pathname 变化并归零，三个外壳和直连外壳的页面一次全覆盖。
// 依赖只放 pathname、不放 search / hash：只改 search（Operator 列表的
// ?status= 筛选、翻页）时保留滚动位置（#160 代拍板，见票上评论）。
import { useLayoutEffect } from "react";
import { useLocation } from "react-router";

export const SCROLL_RESET_ATTR = "data-scroll-reset";

/** 把 root 下所有带标记的滚动容器 scrollTop 归零。 */
export function resetScrollContainers(
  root: Pick<ParentNode, "querySelectorAll">,
): void {
  for (const el of root.querySelectorAll<HTMLElement>(
    `[${SCROLL_RESET_ATTR}]`,
  )) {
    el.scrollTop = 0;
  }
}

/**
 * pathname 变化后归零页面上所有带标记的滚动容器，不渲染任何内容。
 * 用 useLayoutEffect 在浏览器绘制前归零，避免新页面先以旧滚动位置闪一帧
 * （框架的 ScrollRestoration 同样用 layout effect）。
 */
export function ScrollContainerReset() {
  const { pathname } = useLocation();
  useLayoutEffect(() => {
    resetScrollContainers(document);
  }, [pathname]);
  return null;
}
