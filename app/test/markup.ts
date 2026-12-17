// 静态标记里按可访问名找链接：vitest 这边没有 DOM 和 Testing Library，
// 页面测试（renderToStaticMarkup + createRoutesStub）用它代替 Playwright 的
// getByRole("link", { name })——返回文字等于 name 的 <a> 的 href 列表。
// 调用方断言整个列表：正例是「恰好一个、地址是什么」，找不到是空数组
//（否定断言要先在同一份标记上确认主内容渲染出来了，否则空过）。
// 可访问名只按链接自己的文字算：去掉子元素标记（图标、span）后 trim，
// 不读 aria-label / aria-labelledby；name 里不要写会被 HTML 转义的字符
//（& < > " '），转义后的文字和 name 对不上。
export function linkHrefsByName(html: string, name: string): string[] {
  const hrefs: string[] = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    const text = match[2].replace(/<[^>]+>/g, "").trim();
    if (text === name) {
      hrefs.push(/href="([^"]*)"/.exec(match[1])?.[1] ?? "");
    }
  }
  return hrefs;
}

/** 同 linkHrefsByName，但返回文字等于 name 的 <a> 整段标记（开标签到
 *  </a>），调用方再从开标签里断言 aria-current、class 等属性。可访问名
 *  的算法与限制同 linkHrefsByName。 */
export function linkTagsByName(html: string, name: string): string[] {
  const tags: string[] = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    const text = match[2].replace(/<[^>]+>/g, "").trim();
    if (text === name) {
      tags.push(match[0]);
    }
  }
  return tags;
}

/** 同上，代替 Playwright 的 getByRole("button", { name })：返回文字等于 name 的
 *  <button> 整段标记（开标签到 </button>），调用方再从开标签里断言 type、class。
 *  可访问名的算法与限制同 linkHrefsByName。 */
export function buttonTagsByName(html: string, name: string): string[] {
  const tags: string[] = [];
  for (const match of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const text = match[2].replace(/<[^>]+>/g, "").trim();
    if (text === name) {
      tags.push(match[0]);
    }
  }
  return tags;
}

/** 代替 Playwright 的 getByRole("heading", { level, name })：返回文字等于
 *  name 的 <h{level}> 整段标记（开标签到 </h{level}>）。level 限定标题级别
 *  （页标题 h1、分组小节 h2 不会混）；可访问名的算法与限制同
 *  linkHrefsByName。 */
export function headingTagsByName(
  html: string,
  level: number,
  name: string,
): string[] {
  const tags: string[] = [];
  const pattern = new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)</h${level}>`, "g");
  for (const match of html.matchAll(pattern)) {
    if (match[1]!.replace(/<[^>]+>/g, "").trim() === name) {
      tags.push(match[0]);
    }
  }
  return tags;
}

/** 全部 <form> 的开标签：调用方断言「恰好一个」和它的 method / action
 *  （没有 form 时是空数组）。 */
export function formTags(html: string): string[] {
  return html.match(/<form\b[^>]*>/g) ?? [];
}
