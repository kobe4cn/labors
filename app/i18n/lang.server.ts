// 界面语言的服务端来源与写入口（#76 的决定）：已登录读用户偏好 users.lang
// （换浏览器登录仍生效），未登录读 lang cookie；都没有回落默认英文。
// 写入在 /lang 的 action（app/routes/lang.tsx）。
// cookie 对象不在模块顶层定 secure：路由模块在 npm run build 时会被静态
// 执行，顶层定死会把构建时的环境固定下来，改为 serialize 时传（同
// app/auth/session.server.ts 的惰性原则）。
import { createCookie } from "react-router";

import { getCurrentUser } from "../auth/session.server";
import type { User } from "../core/ports";
import { isProduction } from "../env.server";
import { resolveStoredLang, type Lang } from "./index";

/** 语言偏好的有效期：一年（跟会话无关，未登录期间也要记住）。 */
const LANG_MAX_AGE_S = 365 * 24 * 60 * 60;

const langCookie = createCookie("lang", {
  httpOnly: true,
  sameSite: "lax",
  path: "/",
  maxAge: LANG_MAX_AGE_S,
});

/** 读请求里的 lang cookie；没有 cookie 时 undefined。旧值 zh-TW 是
 * #584 去掉繁体前的存量值，按 zh-CN 显示；非法值经 resolveStoredLang 回落。 */
async function readLangCookie(request: Request): Promise<Lang | undefined> {
  const value: unknown = await langCookie.parse(request.headers.get("Cookie"));
  return typeof value === "string" ? resolveStoredLang(value) : undefined;
}

/**
 * 当前请求的界面语言：已登录用户的偏好优先于 cookie，都没有时默认英文。
 * 调用方已取到 user 时经 opts 传入（含已查过、未登录的 undefined），getLang
 * 直接采用、不重复读库；不传 opts 时自己读会话 cookie 与用户记录，生产缺
 * SESSION_SECRET 时会抛错（预期行为）。
 */
export async function getLang(
  request: Request,
  opts?: { user: User | undefined },
): Promise<Lang> {
  const user = opts !== undefined ? opts.user : await getCurrentUser(request);
  if (user?.lang !== undefined) {
    // users.lang 是无约束的 text 列，库里可能存白名单外的脏值（#504）：
    // 经 resolveStoredLang 回落 en，不把脏值原样传给页面；旧值 zh-TW
    // 按 zh-CN 显示（#584 去掉繁体，读取这一侧映射）。lang 没设
    // （undefined，含库里的 NULL）时仍走 cookie，不并入这条分支。
    return resolveStoredLang(user.lang);
  }
  return (await readLangCookie(request)) ?? "en";
}

/** 写 lang cookie（/lang 的 action 用），返回 Set-Cookie 头的值。 */
export async function serializeLangCookie(lang: Lang): Promise<string> {
  return langCookie.serialize(lang, { secure: isProduction() });
}
