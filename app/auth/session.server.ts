// 登录会话（#7 的决定）：React Router 的 cookie session，有效期 30 天，
// cookie 名 labors_session、httpOnly、sameSite=lax，生产再加 secure。
// 密钥取环境变量 SESSION_SECRET（生产必填，未设时抛错不静默回退）；
// 开发 / 测试回退到固定开发密钥。顶层不读环境变量：路由模块在
// `npm run build` 时会被静态执行（collect exports），惰性创建到调用时才读。
import { existsSync } from "node:fs";
import { createCookieSessionStorage } from "react-router";

import type { User } from "../core/ports";
import { getServerRepository } from "../db/repository.server";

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
    return secret;
  }
  if (import.meta.env.PROD) {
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
      secure: import.meta.env.PROD,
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

/** 从请求的会话 cookie 找当前登录用户；未登录或用户已不存在时返回 undefined。 */
export async function getCurrentUser(
  request: Request,
): Promise<User | undefined> {
  const session = await getSessionStorage().getSession(
    request.headers.get("Cookie"),
  );
  const userId = session.get("userId");
  if (typeof userId !== "string") {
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
  return storage.commitSession(session);
}

/** 退出登录：作废会话，返回清掉 cookie 的 Set-Cookie 头。 */
export async function destroySession(request: Request): Promise<string> {
  const storage = getSessionStorage();
  const session = await storage.getSession(request.headers.get("Cookie"));
  return storage.destroySession(session);
}
