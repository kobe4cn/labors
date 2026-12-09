// 登录会话（#7 的决定）：React Router 的 cookie session，有效期 30 天，
// cookie 名 labors_session、httpOnly、sameSite=lax，生产再加 secure。
// 密钥取环境变量 SESSION_SECRET（生产必填，未设或等于开发回退值时抛错，
// 不静默回退）；开发 / 测试回退到固定开发密钥。服务端也检查过期：
// 签名内容里写 exp（签发 + 30 天，unix 秒），Max-Age 只约束浏览器，
// 客户端不理会时服务端照样拒绝。顶层不读环境变量：路由模块在
// `npm run build` 时会被静态执行（collect exports），惰性创建到调用时才读。
import { existsSync } from "node:fs";
import { createCookieSessionStorage, data, redirect } from "react-router";

import type { User, UserRole } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { isProduction } from "../env.server";

/** 会话有效期：30 天。 */
const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;

// 开发 / 测试没有 SESSION_SECRET 时的回退密钥。只影响本地会话的有效性，
// 不碰存储；生产缺密钥会直接抛错（readSessionSecret）。
const DEV_SESSION_SECRET = "labors-dev-session-secret";

let sessionStorage: ReturnType<typeof createSessionStorage> | undefined;

function readSessionSecret(): string {
  // Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
  //（写法同 app/db/repository.server.ts）。只在 undefined 时读：测试把值
  // stub 成 "" 时不能被本地 .env 覆盖。
  if (process.env.SESSION_SECRET === undefined && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  const secret = process.env.SESSION_SECRET;
  if (secret) {
    // 仓库里公开的开发密钥谁都能拿到，生产用它等于没有签名。
    if (isProduction() && secret === DEV_SESSION_SECRET) {
      throw new Error(
        "SESSION_SECRET 不能使用开发回退密钥：生产环境必须配置独立的签名密钥",
      );
    }
    return secret;
  }
  if (isProduction()) {
    throw new Error(
      "未设置 SESSION_SECRET：生产环境必须配置登录会话的签名密钥",
    );
  }
  return DEV_SESSION_SECRET;
}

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

/** 从请求的会话 cookie 找当前登录用户；未登录、会话已过期或用户已不存在时返回 undefined。 */
export async function getCurrentUser(
  request: Request,
): Promise<User | undefined> {
  const session = await getSessionStorage().getSession(
    request.headers.get("Cookie"),
  );
  const userId = session.get("userId");
  const expiresAt = session.get("exp");
  // 缺 exp 的是旧格式 cookie，一律按未登录处理。
  if (typeof userId !== "string" || typeof expiresAt !== "number") {
    return undefined;
  }
  if (Math.floor(Date.now() / 1000) >= expiresAt) {
    return undefined;
  }
  return getServerRepository().getUser(userId);
}

/** 登录成功后写会话，返回 Set-Cookie 头。签名与其余会话函数对齐，预留从请求取上下文。 */
export async function commitLogin(
  request: Request,
  userId: string,
): Promise<string> {
  const storage = getSessionStorage();
  const session = await storage.getSession();
  session.set("userId", userId);
  session.set("exp", Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_S);
  return storage.commitSession(session);
}

/** 退出登录：作废会话，返回清掉 cookie 的 Set-Cookie 头。 */
export async function destroySession(request: Request): Promise<string> {
  const storage = getSessionStorage();
  const session = await storage.getSession(request.headers.get("Cookie"));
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
 * `//evil.com`，结果不是单个 `/` 开头或含 `\` 时同样回落。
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
    result.includes("\\")
  ) {
    return "/";
  }
  return result;
}

/**
 * 受保护路由的入口（#75）：未登录时 302 到
 * `/login?redirectTo=<原路径含查询串>`，登录后回到原页面。
 */
export async function requireUser(request: Request): Promise<User> {
  const user = await getCurrentUser(request);
  if (!user) {
    const url = new URL(request.url);
    throw redirect(
      `/login?redirectTo=${encodeURIComponent(url.pathname + url.search)}`,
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
