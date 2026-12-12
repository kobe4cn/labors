// 登录会话（#7 的决定）：React Router 的 cookie session，有效期 30 天，
// cookie 名 labors_session、httpOnly、sameSite=lax，生产再加 secure。
// 密钥取环境变量 SESSION_SECRET（生产必填，未设或等于开发回退值时抛错，
// 不静默回退；读取在 ./secret.server.ts，与验证码的 HMAC 密钥共用）；
// 开发 / 测试回退到固定开发密钥。服务端也检查过期：
// 签名内容里写 exp（签发 + 30 天，unix 秒），Max-Age 只约束浏览器，
// 客户端不理会时服务端照样拒绝。退出还要服务端作废（#113）：签名内容里
// 写签发时刻的会话版本号 sv，退出时用户表的版本号加 1，不一致即未登录。
// 顶层不读环境变量：路由模块在 `npm run build` 时会被静态执行
// （collect exports），惰性创建到调用时才读。
import { createCookieSessionStorage, data, redirect } from "react-router";

import type { User, UserRole } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { isProduction } from "../env.server";
import { readSessionSecret } from "./secret.server";

/** 会话有效期：30 天。 */
const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;

let sessionStorage: ReturnType<typeof createSessionStorage> | undefined;

function createSessionStorage(secret: string) {
  return createCookieSessionStorage({
    cookie: {
      name: "labors_session",
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: isProduction(),
      maxAge: SESSION_MAX_AGE_S,
      secrets: [secret],
    },
  });
}

function getSessionStorage() {
  if (!sessionStorage) {
    sessionStorage = createSessionStorage(readSessionSecret());
  }
  return sessionStorage;
}

/** 从请求的会话 cookie 找当前登录用户；未登录、会话已过期、用户已不存在或版本号不符时返回 undefined。 */
export async function getCurrentUser(
  request: Request,
): Promise<User | undefined> {
  const session = await getSessionStorage().getSession(
    request.headers.get("Cookie"),
  );
  const userId = session.get("userId");
  const expiresAt = session.get("exp");
  const sessionVersion = session.get("sv");
  // 缺 exp / sv 的是旧格式 cookie，一律按未登录处理。
  if (
    typeof userId !== "string" ||
    typeof expiresAt !== "number" ||
    typeof sessionVersion !== "number"
  ) {
    return undefined;
  }
  if (Math.floor(Date.now() / 1000) >= expiresAt) {
    return undefined;
  }
  const user = await getServerRepository().getUser(userId);
  // 版本号不一致 = 用户退出过（或号被顶）：旧 cookie 没到 exp 也作废（#113）。
  if (!user || user.sessionVersion !== sessionVersion) {
    return undefined;
  }
  return user;
}

/** 登录成功后写会话，返回 Set-Cookie 头。签名与其余会话函数对齐，预留从请求取上下文。 */
export async function commitLogin(
  request: Request,
  userId: string,
): Promise<string> {
  // 先过配置校验（生产缺 SESSION_SECRET 时在这里抛错），再查用户。
  const storage = getSessionStorage();
  // 会话里带上签发时刻的会话版本号（#113），之后与用户表比对。
  const user = await getServerRepository().getUser(userId);
  if (!user) {
    throw new Error(`commitLogin: user ${userId} not found`);
  }
  const session = await storage.getSession();
  session.set("userId", userId);
  session.set("sv", user.sessionVersion);
  session.set("exp", Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_S);
  return storage.commitSession(session);
}

/**
 * 退出登录（#113）：先作废服务端会话，再返回清掉 cookie 的 Set-Cookie 头。
 * 只有当前仍能通过认证的 cookie（userId / exp / sv 齐全、未过期，且 sv
 * 仍是用户表里的当前版本——由仓库的条件更新把关）才递增版本号：已作废、
 * 已过期或旧格式的 cookie 只清调用方自己的 cookie，不再加版本，否则被盗
 * 的旧 cookie 可以在用户每次重新登录后再把新会话踢下线（PR #137 review）。
 * 跨站请求在路由层已被同源检查 403 挡下，走不到这里，不会误加版本号。
 */
export async function destroySession(request: Request): Promise<string> {
  const storage = getSessionStorage();
  const session = await storage.getSession(request.headers.get("Cookie"));
  const userId = session.get("userId");
  const expiresAt = session.get("exp");
  const sessionVersion = session.get("sv");
  // 校验与 getCurrentUser 对齐：缺 exp / sv 的旧格式、已过期的 cookie
  // 都不递增版本号。
  if (
    typeof userId === "string" &&
    typeof expiresAt === "number" &&
    typeof sessionVersion === "number" &&
    Math.floor(Date.now() / 1000) < expiresAt
  ) {
    // 条件自增：sv 与用户表当前版本不一致（已退出过 / 号被顶）时
    // 影响 0 行，旧 cookie 作废不了新会话。
    await getServerRepository().bumpSessionVersion(userId, sessionVersion);
  }
  return storage.destroySession(session);
}

/**
 * 只放行站内跳转目标（#75）：以单个 `/` 开头、可打印 ASCII 且不含反斜杠的
 * 字符串，还要经固定 origin 的 URL 解析确认落点仍是本站，返回解析后的
 * `pathname + search + hash`。两类输入必须先拒掉：
 * - TAB/LF/CR 会被 WHATWG URL 解析剥掉，`"/\t/evil.com"` 实际等于
 *   `//evil.com`（协议相对外站）；`\` 在特殊 scheme 里被当 `/`，同理。
 * - 其余 C0 控制字符、U+007F 和非 ASCII（全角斜杠一类）原样写进
 *   Location 头会让 Headers 抛 Invalid character（500）。
 * 解析结果还要再查一遍：点段规范化可能把 `"/..//evil.com"` 变成
 * `//evil.com`，结果不是单个 `/` 开头或含 `\` 时同样回落；路径里带
 * `@` 的（`/@evil`、`/user@host` 一眼像 userinfo）也回落（#119：
 * WHATWG 里路径中的 `@` 虽不参与 host 解析，按 fail-closed 拒掉）。
 * 其余情况（绝对 URL、协议相对、空值、非字符串、解析抛错）一律回落 `/`，
 * 防止登录后跳去外站。查询参数和表单里的 redirectTo 都要过这一道再用。
 */
export function safeRedirectTo(value: unknown): string {
  if (typeof value !== "string" || value === "") {
    return "/";
  }
  if (!value.startsWith("/") || /[^\x20-\x7e]|\\/.test(value)) {
    return "/";
  }
  // 用固定 origin 解析兜底：只有落点仍是这个 origin（即站内路径）才接受，
  // 拦住 "//host"、绝对 URL 等以 `/` 开头却指向外站的写法。
  let parsed: URL;
  try {
    parsed = new URL(value, "https://dummy.invalid");
  } catch {
    return "/";
  }
  if (parsed.origin !== "https://dummy.invalid") {
    return "/";
  }
  // 解析会规范化点段："/..//evil.com"、"/%2e%2e//evil.com" 解析后 pathname
  // 成了 "//evil.com"（协议相对外站）。对结果再查一遍，fail-closed：
  // 不是确定的单个 `/` 开头的站内路径就回落。
  const result = parsed.pathname + parsed.search + parsed.hash;
  if (
    !result.startsWith("/") ||
    result.startsWith("//") ||
    result.includes("\\") ||
    parsed.pathname.includes("@")
  ) {
    return "/";
  }
  return result;
}

/**
 * 从请求 URL 还原用户可见的页面地址（#270）：single fetch 的 `.data` 请求
 * 要剥掉单次请求的痕迹，登录后才能回到页面而不是 turbo-stream 原始数据。
 * pathname 的剥法照搬 React Router 内部的 getNormalizedPath（未公开导出，
 * 不能 import）：以 `/_.data` 结尾删掉 `_.data`（`/_.data`→`/`、
 * `/foo/_.data`→`/foo/`，根路径的 data 请求是 `/_.data`，只删 `.data`
 * 会剩 `/_`），否则只删末尾的 `.data`（路径中间的不动）。查询串删掉
 * `_routes` 和无值的 `index`（POST 到 index 路由时框架加的 `?index`；
 * `index=x` 是用户可见参数，保留），空时不留 `?`。
 * 只负责剥后缀，不做安全校验：结果由调用方 encodeURIComponent 进
 * redirectTo，登录页仍过 safeRedirectTo 把关（不改它的语义）。
 */
export function pageLocationFor(url: URL): string {
  let pathname = url.pathname;
  if (pathname.endsWith("/_.data")) {
    pathname = pathname.replace(/_\.data$/, "");
  } else {
    pathname = pathname.replace(/\.data$/, "");
  }
  const searchParams = new URLSearchParams(url.search);
  searchParams.delete("_routes");
  const indexValues = searchParams.getAll("index").filter(Boolean);
  searchParams.delete("index");
  for (const value of indexValues) {
    searchParams.append("index", value);
  }
  const search = searchParams.toString();
  return search ? `${pathname}?${search}` : pathname;
}

/**
 * 受保护路由的入口（#75）：未登录时 302 到
 * `/login?redirectTo=<页面路径含查询串>`（`.data` 请求先经 pageLocationFor
 * 还原成页面地址，#270），登录后回到原页面。
 */
export async function requireUser(request: Request): Promise<User> {
  const user = await getCurrentUser(request);
  if (!user) {
    const url = new URL(request.url);
    throw redirect(
      `/login?redirectTo=${encodeURIComponent(pageLocationFor(url))}`,
    );
  }
  return user;
}

/**
 * 指定角色之一才放行（#75）：先走 requireUser（未登录跳登录页），
 * 已登录但角色不符时抛 403（写法同 app/dev-session.server.ts 的 requireDev）。
 */
export async function requireRole(
  request: Request,
  ...roles: UserRole[]
): Promise<User> {
  const user = await requireUser(request);
  if (!roles.includes(user.role)) {
    throw data(null, { status: 403 });
  }
  return user;
}

/**
 * Operator 入口（ADR 0006）：先走 requireRole（未登录跳登录页，非
 * Operator 抛 403），任何 Operator（含未设权限，按普通运营对待）都放行；
 * 带 permission 时，operatorPermission 不是它的 Operator 也抛 403。
 * 目前只有 "finance" 一档：财务专属入口（Payout、账本）传它，普通运营
 * 含未设权限的 Operator 一律 403；其余运营功能不传，两种权限都能用。
 * 参数类型只收 "finance"（#373）："general" 等于不传，区分不出权限，
 * 不留这个假档位；以后加档位再放宽类型。
 */
export async function requireOperator(
  request: Request,
  permission?: "finance",
): Promise<User> {
  const user = await requireRole(request, "operator");
  if (permission === "finance" && user.operatorPermission !== "finance") {
    throw data(null, { status: 403 });
  }
  return user;
}
