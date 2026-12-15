import { existsSync } from "node:fs";

import { parseApiBaseUrl } from "../config/api-base-url";
import { ADDRESS_LOOKUP_ENV_VARS } from "../config/external-services";
import type { AddressLookup } from "../core/ports";
import { createAddressFinderLookup } from "./addressfinder.server";

/**
 * 服务端地址补全出口单例（#828，ADR 0011）：页面统一从这里拿
 * AddressLookup。开发和生产是同一条规则（#1360，#1302 的 D3，ADR 0016）：
 * ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET（名单 ADDRESS_LOOKUP_ENV_VARS，
 * 启动判定在 app/config/external-services.ts）缺任何一个都抛错、点名缺的
 * 变量。没有「全不配就关闭补全、退回手填」的退路——发布页的补全恒开启，
 * 上游失败时才由调用方退回手填。缺 key 的进程在启动挂点就已经起不来；
 * 这里再查一遍，是给不经启动挂点的调用方（测试、脚本）兜底。
 *
 * 可选的 ADDRESSFINDER_API_BASE（#1358，#1302 的 E2）是上游地址：不配用
 * 官方地址；配了必须过 parseApiBaseUrl（app/config/api-base-url.ts），开发
 * 和生产都一样，不合规就在这里抛错——带密钥的请求不能发到没校验过的
 * 地址（先例：app/core/marketplace.server.ts 的 STRIPE_API_BASE）。启动
 * 判定（#1360）用的是同一个函数。
 *
 * 顶层不读环境变量、不建实例：路由模块在 `npm run build` 时会被静态
 * 执行（collect exports），此时读 env 会把构建环境当运行环境
 * （写法同 app/sms/sms-sender.server.ts）。
 */

/** 必填的 2 个变量：名单只有一份（启动判定也用它），这里再导出给调用方和测试。 */
export { ADDRESS_LOOKUP_ENV_VARS };

let singleton: AddressLookup | undefined;

// Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
//（写法同 sms-sender.server.ts）。只在 undefined 时读：测试把值 stub
// 成 "" 时不能被本地 .env 覆盖。
function readAddressEnv(): void {
  if (
    ADDRESS_LOOKUP_ENV_VARS.some((name) => process.env[name] === undefined) &&
    existsSync(".env")
  ) {
    process.loadEnvFile(".env");
  }
}

// 空字符串和只有空白（空格、TAB 等）都按「没配」算：读值时统一 trim，
// 值前后带空白时用 trim 后的值构造（#795 同款，防 .env 里手滑多敲
// 空格把凭据弄成「配了一半」或带空格的值）。
function trimAddressEnv(
  name: (typeof ADDRESS_LOOKUP_ENV_VARS)[number],
): string | undefined {
  const value = process.env[name];
  return value === undefined ? undefined : value.trim();
}

// 上游地址 ADDRESSFINDER_API_BASE 是可选项，不在 ADDRESS_LOOKUP_ENV_VARS
// 里，凭据齐了才读。和凭据一样先去首尾空白、只有空白按没配：
// parseApiBaseUrl 只把 undefined 和空串当没配，原样传一个带空白的合法
// 地址会抛错。
function trimAddressApiBaseEnv(): string | undefined {
  const value = process.env.ADDRESSFINDER_API_BASE?.trim();
  return value === undefined || value === "" ? undefined : value;
}

export function getServerAddressLookup(): AddressLookup {
  if (singleton !== undefined) {
    return singleton;
  }
  readAddressEnv();
  const key = trimAddressEnv("ADDRESSFINDER_KEY");
  const secret = trimAddressEnv("ADDRESSFINDER_SECRET");
  if (!key || !secret) {
    // 报错只列变量名，不带任何变量的值（凭据不进日志）。
    const missing = ADDRESS_LOOKUP_ENV_VARS.filter((name) => !trimAddressEnv(name));
    throw new Error(
      `地址补全配置缺：${missing.join(", ")}。开发和生产都必须配 ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET`,
    );
  }
  singleton = createAddressFinderLookup({
    key,
    secret,
    // 报错只写变量名和规则，不拼接值（parseApiBaseUrl 的约定）。
    apiBase: parseApiBaseUrl(
      "ADDRESSFINDER_API_BASE",
      trimAddressApiBaseEnv(),
    ),
  });
  return singleton;
}

/** 测试用：清掉单例，下次重新读 env 组装。 */
export function closeServerAddressLookup(): void {
  singleton = undefined;
}
