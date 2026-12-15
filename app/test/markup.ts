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
