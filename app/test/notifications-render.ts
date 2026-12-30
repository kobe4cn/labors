// 通知页组件测试共用的渲染与取文案 helper（requester / worker 两个
// notifications 测试文件用，#2516 抽出）：用 createRoutesStub +
// renderToStaticMarkup 把页面组件渲染成 HTML，按元素（<li> 里的
// <span class="min-w-0">）取出每条文案，不在整段 HTML 里搜字（#1101）。
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";

/** loader 返回值的形状（页面组件只用到这些字段）。 */
export interface NotificationsHydration {
  lang: string;
  rows: Array<{
    id: string;
    text: string;
    /** 正文插的是机器译文时 loader 下发的未截断原文（#3536）。 */
    original?: string;
    read: boolean;
    createdAt: string;
  }>;
  unread: number;
  olderHref: string | null;
  before: string | null;
}

/** 用 loader 的返回值（或同形的夹具）把通知页组件渲染成 HTML。 */
export function renderNotificationsPage(
  path: string,
  Page: ComponentType,
  hydration: NotificationsHydration,
): string {
  const Stub = createRoutesStub([
    {
      id: "page",
      path,
      Component: Page,
    },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: [path],
      hydrationData: { loaderData: { page: hydration } },
    }),
  );
}

/**
 * 页面上每条通知各自的文案（NotificationList 把文案放在每个 <li> 里的
 * <span class="min-w-0">），按元素取出：断言文案落在通知条目上，不在
 * 整段 HTML 里搜字（#1101）。引号与 & 在 HTML 里被转义，这里还原成
 * 字典里的原文。条目找不到时是空串，让比对定义失败而不是空过。
 */
export function notificationTexts(html: string): string[] {
  return [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) =>
    (m[1].match(/<span class="min-w-0">([^<]*)<\/span>/)?.[1] ?? "")
      .replaceAll("&quot;", '"')
      .replaceAll("&#x27;", "'")
      .replaceAll("&amp;", "&"),
  );
}
