// 表单 POST 的跨站防护（#74 review）：SameSite=Lax 只能挡住跨站请求携带
// cookie，挡不住跨站响应写 cookie——跨站 POST /login 能把攻击者的会话
// 种进受害者浏览器（login CSRF），跨站 POST /logout 也会无条件点掉会话。
// 所以会写或清会话 cookie 的 action 开头都要过这道检查，跨站请求在这里
// 就挡下（403），不触发短信、不碰 cookie。
// 规则：Origin 存在就必须等于本站 origin；没有 Origin（部分浏览器、curl）
// 时用 Referer 的 origin 判断；两个头都没有才放行（无法证明跨站）。
export function rejectCrossSitePost(request: Request): Response | undefined {
  const siteOrigin = new URL(request.url).origin;
  const header = request.headers.get("Origin") ?? request.headers.get("Referer");
  if (header === null) {
    return undefined;
  }
  let origin: string | null = null;
  try {
    origin = new URL(header).origin;
  } catch {
    // 解析不了的头（例如 Origin: null）证明不了同站，按跨站处理。
  }
  return origin === siteOrigin ? undefined : new Response(null, { status: 403 });
}
