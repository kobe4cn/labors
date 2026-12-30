// 走通检查共用的导航约束（#1634 从 warranty-walkthrough.spec.ts 抽出，
// payout-walkthrough 复用）：这类 spec 除 /login 外不许直接输网址——登录后
// 把 page.goto 换成直接抛错的函数，写成 goto 会当场红；外壳导航是普通
// <a>（app/ui/nav.tsx 不用 Link），点了是整页跳转，同址点击也会重新加载，
// 所以等 load 而不是只等 URL。隐藏着的那套导航（桌面 / 手机各一套）不进
// 可访问性树，入口在当前宽度下恰好一个。
import { expect, type Page } from "@playwright/test";

/**
 * 登录后装上：走通检查除 /login 外不许直接输网址。login() 里的
 * goto("/login") 在装之前，不受影响。
 */
export function forbidDirectNavigation(page: Page): void {
  page.goto = async () => {
    throw new Error("走通检查只走导航和页面点击，不许直接输网址");
  };
}

/** 点外壳导航项（nav / item 都是正则，方便窄屏与宽屏文案不同时两者都配）。 */
export async function clickNav(
  page: Page,
  nav: RegExp,
  item: RegExp,
): Promise<void> {
  const link = page
    .getByRole("navigation", { name: nav })
    .getByRole("link", { name: item, exact: true });
  await expect(link).toHaveCount(1);
  await Promise.all([page.waitForEvent("load"), link.click()]);
}

/**
 * 等水合接管：根组件水合完成后（Layout 的 useEffect）给 <html> 打
 * data-hydrated="true"（app/ui/hydration.ts，#3507）。react-router 自己的
 * initialized 标志在水合渲染开始时就是 true，等不到 React 接管表单——
 * 纯 React onClick（#3321）和水合前操作受控控件（#3507）都会在窗口里丢。
 * 整页跳转后等它，再做页面断言或点链接，不用固定延时；networkidle、load
 * 事件都不够——慢机上水合渲染完成得更晚，在这之前点链接是原生整页导航
 * （#3391、#3410 踩过）。
 */
export async function waitForHydration(page: Page): Promise<void> {
  await page
    .locator('html[data-hydrated="true"]')
    .waitFor({ state: "attached" });
}
