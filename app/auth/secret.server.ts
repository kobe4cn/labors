// 服务器密钥的读取与派生：会话签名密钥（SESSION_SECRET，#74 的决定）
// 和从它派生的验证码 HMAC 密钥（#82）。单独成模块而不是放进
// session.server.ts，是因为 otp.ts 也要用：直接引 session.server 会连带
// 引入 react-router 和 repository。读取逻辑惰性（调用时才读环境变量，
// 不做模块级缓存），与 session.server.ts 的约束一致：路由模块在
// `npm run build` 时会被静态执行（collect exports）。
import { existsSync } from "node:fs";
import { createHmac } from "node:crypto";

import { DEV_SESSION_SECRET } from "./dev-session-secret";
import { isProduction } from "../env.server";

// 开发 / 测试没有 SESSION_SECRET 时的回退密钥挪在 dev-session-secret.ts
//（#1711）：启动判定（external-services.ts）也要比对它，而那边不能 import
// 带 node 专有依赖的本模块。这里 re-export，原有 import 不动。
export { DEV_SESSION_SECRET };

export function readSessionSecret(): string {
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

/**
 * 验证码哈希的 HMAC 密钥（#82）：从 SESSION_SECRET 用固定标签 "otp"
 * 派生，不新增环境变量。每次调用现算、不缓存，测试里切换
 * SESSION_SECRET 才能立即生效。
 */
export function otpKey(): Buffer {
  return createHmac("sha256", readSessionSecret()).update("otp").digest();
}
