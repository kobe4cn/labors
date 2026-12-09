// 登录会话（#7 的决定）：React Router 的 cookie session，有效期 30 天，
// cookie 名 labors_session、httpOnly、sameSite=lax，生产再加 secure。
// 密钥取环境变量 SESSION_SECRET（生产必填，未设或等于开发回退值时抛错，
// 不静默回退）；开发 / 测试回退到固定开发密钥。服务端也检查过期：
// 签名内容里写 exp（签发 + 30 天，unix 秒），Max-Age 只约束浏览器，
// 客户端不理会时服务端照样拒绝。顶层不读环境变量：路由模块在
// `npm run build` 时会被静态执行（collect exports），惰性创建到调用时才读。
import { existsSync } from "node:fs";
import { createCookieSessionStorage } from "react-router";

import type { User } from "../core/ports";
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
