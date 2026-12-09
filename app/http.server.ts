// 表单 POST 的跨站防护（#74 review）：SameSite=Lax 只能挡住跨站请求携带
// cookie，挡不住跨站响应写 cookie——跨站 POST /login 能把攻击者的会话
// 种进受害者浏览器（login CSRF），跨站 POST /logout 也会无条件点掉会话。
// 所以会写或清会话 cookie 的 action 开头都要过这道检查，跨站请求在这里
// 就挡下（403），不触发短信、不碰 cookie。
// 规则：Origin 存在就必须等于本站 origin；没有 Origin（部分浏览器、curl）
// 时用 Referer 的 origin 判断；两个头都没有才放行（无法证明跨站）。
//
// 本站 origin 的规范来源是环境变量 APP_ORIGIN（#74 review 第 2 轮）：生产
// 用 react-router-serve 只监听 HTTP、也不信任代理头，request.url 永远是
// http://<Host>，而 https 页面发出的 Origin 是 https://<Host>，拿 request.url
// 比对会把所有正常请求都拦下。这里不读 X-Forwarded-*（客户端可伪造）。
// 生产必须设置且只能是纯 origin（https://host，不带路径 / 查询 / userinfo），
// 否则抛错；开发 / 测试没设时回退到 request.url 的 origin。
import { existsSync } from "node:fs";

import { isProduction } from "./env.server";

/** 调用时才读 APP_ORIGIN，不在模块顶层读（`npm run build` 会静态执行路由模块）。 */
export function readAppOrigin(): string | undefined {
  // Vite dev 不把非 VITE_ 变量放进 process.env（同 session.server.ts）。
  if (process.env.APP_ORIGIN === undefined && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  const value = process.env.APP_ORIGIN;
  if (!value) {
    if (isProduction()) {
      throw new Error(
        "未设置 APP_ORIGIN：生产环境必须配置站点的公网来源，形如 https://host",
      );
    }
    return undefined;
  }
  let origin: string | undefined;
  try {
    origin = new URL(value).origin;
  } catch {
    // 解析不了的值落到下面统一报错。
  }
  if (origin !== value) {
    throw new Error(
      `APP_ORIGIN 必须是不带路径、查询或 userinfo 的 origin（形如 https://host），当前值：${value}`,
    );
  }
  return value;
}

export function rejectCrossSitePost(request: Request): Response | undefined {
  const siteOrigin = readAppOrigin() ?? new URL(request.url).origin;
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
