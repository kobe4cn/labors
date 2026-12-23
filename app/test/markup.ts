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

/** name 属性等于 name 的 <input> 开标签（input 自闭合、没有可访问名文字，
 *  按 name 属性而不是文字找）：调用方从开标签里断言 type、disabled、
 *  required 等属性。调用方先断言列表恰好一个，否定断言才有定位；name
 *  里不要写会被 HTML 转义的字符（& < > " '），同 linkHrefsByName。 */
export function inputTagsByName(html: string, name: string): string[] {
  const tags: string[] = [];
  for (const match of html.matchAll(/<input\b([^>]*?)\/?>/g)) {
    if (new RegExp(`(?:^|\\s)name="${name}"`).test(match[1]!)) {
      tags.push(match[0]);
    }
  }
  return tags;
}

/** name 属性等于 name 的 <select> 整段标记（开标签到 </select>），调用方
 *  从里面断言选中项（selected）、选项文字与开标签上的 aria-label 等属性。
 *  select 不嵌套，非贪婪匹配到第一个 </select> 即本元素的结尾；name 里
 *  不要写会被 HTML 转义的字符，同 linkHrefsByName。 */
export function selectTagsByName(html: string, name: string): string[] {
  const tags: string[] = [];
  for (const match of html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
    if (new RegExp(`(?:^|\\s)name="${name}"`).test(match[1]!)) {
      tags.push(match[0]);
    }
  }
  return tags;
}

/** 全部 <noscript> 的内部标记（启用 JS 的浏览器把内容当纯文本，禁用 JS
 *  才渲染成元素，#2440）：调用方从里面数按钮、断言文案。 */
export function noscriptInners(html: string): string[] {
  return [...html.matchAll(/<noscript>([\s\S]*?)<\/noscript>/g)].map(
    ([, inner]) => inner,
  );
}

/** 剥掉全部 <noscript> 段：noscript 里的退路内容（如表单的提交按钮）在
 *  启用 JS 的浏览器里不渲染、不可交互，页面级「没有可见 / 可点的 X」的
 *  否定断言（not.toContain("<button") 之类）先经它排除，再查剩余标记。 */
export function stripNoscript(html: string): string {
  return html.replace(/<noscript>[\s\S]*?<\/noscript>/g, "");
}

/** 代替 Playwright 的 getByRole("img", { name })：返回 alt 等于 name 的
 *  <img> 的 src 列表（img 的可访问名就是 alt）。调用方断言整个列表：正例
 *  是「恰好一个、src 是什么」，找不到是空数组（否定断言先确认所在区块
 *  渲染出来了）。name 与 src 里不要写会被 HTML 转义的字符，同
 *  linkHrefsByName。 */
export function imgSrcsByName(html: string, name: string): string[] {
  const srcs: string[] = [];
  for (const match of html.matchAll(/<img\b([^>]*?)\/?>/g)) {
    const alt = /(?:^|\s)alt="([^"]*)"/.exec(match[1]!)?.[1];
    if (alt === name) {
      srcs.push(/(?:^|\s)src="([^"]*)"/.exec(match[1]!)?.[1] ?? "");
    }
  }
  return srcs;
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

/** 还原 React 渲染的 HTML 转义（#2301 起从 alertTextOf 拆出导出）：
 *  元素文本断言前先用它还原，转义集合同本文件其他 helper 的可访问名
 *  限制，还原顺序 amp 最后。 */
export function unescapeEntities(html: string): string {
  return html
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** 提示文字去标记并还原 HTML 转义（Alert 的 title / body 都走这里）。 */
function alertTextOf(html: string): string {
  return unescapeEntities(html.replace(/<[^>]+>/g, ""));
}

/** 页面上打断性提示（role="alert"，Alert 组件 warning / destructive 色调）
 *  各自的标题与正文：代替 Playwright 的 getByRole("alert")。调用方断言
 *  整个列表——正例是「恰好一条、title 与 body 是什么」，找不到是空数组
 *  （否定断言前先确认主内容渲染了，否则空过，#1101）。Alert 的四色与
 *  role 的映射在组件里：info / success 是 role="status"，不在这里。 */
export function alertTexts(html: string): { title: string; body: string }[] {
  return [
    ...html.matchAll(
      /<div role="alert"[^>]*>.*?<div class="text-sm">(?:<p class="font-semibold">([\s\S]*?)<\/p>)?<div>([\s\S]*?)<\/div>/g,
    ),
  ].map((match) => ({
    title: alertTextOf(match[1] ?? ""),
    body: alertTextOf(match[2]!),
  }));
}

/** 代替 Testing Library 的 getByLabelText(label) 再取 accessible description：
 *  找文字等于 label 的 <label for>，按 for 找到控件，把控件 aria-describedby
 *  指向的各元素文字（去掉子标记、trim）用空格拼起来返回。找不到 label 或控件
 *  返回 undefined；控件没有 aria-describedby 返回 ""。React 的 useId 形如
 *  `_R_xx_`，不含正则特殊字符以外的需要转义的字符，按字面量匹配。可访问名的
 *  限制同 linkHrefsByName（name 里不要写会被 HTML 转义的字符）。 */
export function descriptionByLabel(
  html: string,
  label: string,
): string | undefined {
  let id: string | undefined;
  for (const match of html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)) {
    if (match[2]!.replace(/<[^>]+>/g, "").trim() === label) {
      id = /\bfor="([^"]*)"/.exec(match[1]!)?.[1];
      break;
    }
  }
  if (id === undefined) return undefined;
  const control = [...html.matchAll(/<(input|select|textarea)\b[^>]*>/g)].find(
    (m) => m[0].includes(`id="${id}"`),
  );
  if (control === undefined) return undefined;
  const describedBy = /aria-describedby="([^"]*)"/.exec(control[0])?.[1];
  if (describedBy === undefined) return "";
  return describedBy
    .split(/\s+/)
    .map((descId) => {
      const el = new RegExp(
        `<(\\w+)\\b[^>]*\\bid="${descId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>([\\s\\S]*?)</\\1>`,
      ).exec(html);
      return el ? el[2]!.replace(/<[^>]+>/g, "").trim() : "";
    })
    .filter((s) => s !== "")
    .join(" ");
}
