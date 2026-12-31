// 表单 POST 的跨站防护（#74 review）：SameSite=Lax 只能挡住跨站请求携带
// cookie，挡不住跨站响应写 cookie——跨站 POST /login 能把攻击者的会话
// 种进受害者浏览器（login CSRF），跨站 POST /logout 也会无条件点掉会话。
// 所以会写或清会话 cookie 的 action 开头都要过这道检查，跨站请求在这里
// 就挡下，不触发短信、不碰 cookie。
// 拒绝码：页面路由默认 403；资源路由（/lang、/logout）传
// crossOriginStatus: 400——它们没有 UI 路由的 action 包着，React Router 对
// UI 路由 action 的 CSRF 检查回 400，资源路由跟它对齐（PERM-040、#3632）。
// 400 只用于「有 Origin 且能证明是跨站」（null、解析成功但不同）这一个
// 分支；拿不到同源证据的分支仍 403，不放宽拒绝条件。
// 规则（#1067 起「拿不到同源证据就拒绝」，#513 选 A）：
// 1. Origin 存在：必须等于本站 origin（放行）；null 或解析成功但不同按
//    跨站拒绝（crossOriginStatus），空串或解析不了仍 403，不回退看 Referer；
// 2. 没有 Origin、有 Referer：Referer 的 origin 必须等于本站 origin，
//    无法解析一律 403；
// 3. 两个头都没有：只有 Sec-Fetch-Site: same-origin（浏览器明确声明
//    同源）才放行，否则 403。Sec-Fetch-Site 只用来放行，不单独用它拦截。
// 现代浏览器的同源请求行为不变（都带 Origin）。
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

export function rejectCrossSitePost(
  request: Request,
  options?: { crossOriginStatus?: 400 | 403 },
): Response | undefined {
  const siteOrigin = readAppOrigin() ?? new URL(request.url).origin;
  // 资源路由传 400：与 React Router 对 UI 路由 action 的 CSRF 检查回 400
  // 一致（PERM-040、#3632）；页面路由不传，默认仍是 403。
  const crossOriginStatus = options?.crossOriginStatus ?? 403;
  // Origin 存在时不回退看 Referer。头是否存在用 !== null 判断：空串 Origin
  // 是「存在但无法解析」，证明不了同站，照样 403。
  const origin = request.headers.get("Origin");
  if (origin !== null) {
    // "null" 是浏览器发的显式跨站声明（沙箱 iframe 等），证明不了同站。
    if (origin === "null") {
      return new Response(null, { status: crossOriginStatus });
    }
    let parsed: string | null = null;
    try {
      parsed = new URL(origin).origin;
    } catch {
      // 解析不了的 Origin 证明不了同站，按跨站处理（仍 403）。
    }
    if (parsed === null) {
      return new Response(null, { status: 403 });
    }
    return parsed === siteOrigin ? undefined : new Response(null, { status: crossOriginStatus });
  }
  // 没有 Origin、有 Referer：Referer 的 origin 必须等于本站 origin，
  // 无法解析一律 403，也不回退看 Sec-Fetch-Site。
  const referer = request.headers.get("Referer");
  if (referer !== null) {
    let parsed: string | null = null;
    try {
      parsed = new URL(referer).origin;
    } catch {
      // Referer 解析不了也证明不了同站。
    }
    return parsed === siteOrigin ? undefined : new Response(null, { status: 403 });
  }
  // 两个头都没有：只有浏览器明确声明同源才放行；其余（curl、恶意脚本、
  // 老浏览器）拿不到同源证据，一律 403。
  return request.headers.get("Sec-Fetch-Site") === "same-origin"
    ? undefined
    : new Response(null, { status: 403 });
}
