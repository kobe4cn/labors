// 通用分页条（#3085）：运营 Job 列表（STR-015）与工人抢单列表（STR-017）
// 服务端分页共用。三个纯函数给 loader 解析 URL 页码参数用；组件只在多页
// 时渲染，到头一侧放 aria-hidden 的占位 span（不是链接，不可点），保持
// 布局不跳。文案全走字典（summary 占位符用 fillTemplate 替换），外观只用
// buttonClasses（md 即 44px 点击目标）。
import { Link } from "react-router";

import { t, type Lang } from "../i18n";
import { fillTemplate } from "../i18n/template";
import { buttonClasses } from "./button";

/** URL 页码参数的上限：超大值压到这里，不给 loader 制造离谱偏移。 */
const MAX_PAGE = 10000;

/**
 * 解析 URL 上的页码参数：null / 非数字 / ≤0 回到第 1 页，小数向下取整，
 * 超过上限压到 10000。返回值仍在 [1, 10000] 内；数据量上的越界交给
 * clampPage 按当前 total 压回。
 */
export function parsePage(raw: string | null): number {
  const parsed = raw === null ? NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 1;
  }
  return Math.min(MAX_PAGE, Math.max(1, Math.floor(parsed)));
}

/** 总条数对应的页数：没有数据也至少一页。 */
export function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
}

/** 把页码压回 [1, pageCount(total, pageSize)]。 */
export function clampPage(page: number, total: number, pageSize: number): number {
  return Math.min(pageCount(total, pageSize), Math.max(1, page));
}

const PAGER_LINK_CLASS = buttonClasses("secondary", "md", false);
// off 档带 opacity-60：占位与链接同尺寸，只是看起来不可点。
const PAGER_OFF_CLASS = buttonClasses("secondary", "md", true);

export function Pager({
  lang,
  page,
  total,
  pageSize,
  hrefFor,
}: {
  lang: Lang;
  page: number;
  total: number;
  pageSize: number;
  hrefFor: (page: number) => string;
}) {
  const pages = pageCount(total, pageSize);
  if (pages <= 1) {
    return null;
  }
  const summary = fillTemplate(t(lang, "common.pager.summary"), {
    page: String(page),
    pages: String(pages),
    total: String(total),
  });
  return (
    <nav
      aria-label={t(lang, "common.pager.label")}
      className="flex items-center justify-between gap-2"
    >
      {page > 1 ? (
        <Link to={hrefFor(page - 1)} className={PAGER_LINK_CLASS}>
          {t(lang, "common.pager.prev")}
        </Link>
      ) : (
        <span aria-hidden="true" className={PAGER_OFF_CLASS}>
          {t(lang, "common.pager.prev")}
        </span>
      )}
      <p className="text-sm text-muted-foreground">{summary}</p>
      {page < pages ? (
        <Link to={hrefFor(page + 1)} className={PAGER_LINK_CLASS}>
          {t(lang, "common.pager.next")}
        </Link>
      ) : (
        <span aria-hidden="true" className={PAGER_OFF_CLASS}>
          {t(lang, "common.pager.next")}
        </span>
      )}
    </nav>
  );
}
