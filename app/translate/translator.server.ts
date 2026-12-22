import { existsSync } from "node:fs";

import { parseApiBaseUrl } from "../config/api-base-url";
import {
  TRANSLATE_REQUIRED_ENV_VAR,
  translateRequiredMessage,
} from "../config/external-services";
import type { Translator } from "../core/ports";
import {
  createBatchContentTranslator,
  createContentTranslator,
  type TranslateContent,
  type TranslateContentMany,
} from "../core/translation";
import { PostgresTranslationCache } from "../db/postgres-translation-cache";
import { getServerPool } from "../db/repository.server";
import { GoogleTranslator } from "./google-translator";

/**
 * 服务端翻译出口单例（#805）：页面统一从这里拿 translateContent。
 * 开发和生产是同一条规则（#1361，#1302 的 D3，ADR 0016）：
 * GOOGLE_TRANSLATE_API_KEY 没配（含只有空白）就抛错、点名变量——没有
 * 「没配 Key 就显示原文」的退路（取代 #28 的决定）。显示原文只剩一种
 * 情况：配了 Key、上游调用失败（app/core/translation.ts 记错误日志）。
 * 缺 Key 的进程在启动挂点就已经起不来；这里再查一遍，是给不经启动挂点
 * 的调用方（测试、脚本）兜底，文案和启动判定是同一句（从
 * app/config/external-services.ts import）。e2e 和 scripts/smoke-prod.ts
 * 给的是假 Key + 指向桩的上游地址，不是「没配」。
 *
 * 可选的 GOOGLE_TRANSLATE_API_BASE（#1359，#1302 的 E2）是上游地址：配了
 * Key 才读它，不参与「配没配」的判定。不配用官方地址；配了必须过
 * parseApiBaseUrl（app/config/api-base-url.ts），开发和生产都一样，不合规
 * 就在这里抛错——带密钥的请求不能发到没校验过的地址（先例：
 * app/address/address-lookup.server.ts 的 ADDRESSFINDER_API_BASE）。启动
 * 判定（#1361）用的是同一个函数。
 *
 * 顶层不读环境变量、不建实例：路由模块在 `npm run build` 时会被静态
 * 执行（collect exports），建池的话没配 DATABASE_URL 连 build 都过不了
 * （写法同 app/sms/sms-sender.server.ts）。
 */

let translatorSingleton: Translator | undefined;
let contentTranslatorSingleton: TranslateContent | undefined;
let batchContentTranslatorSingleton: TranslateContentMany | undefined;

// 上游地址 GOOGLE_TRANSLATE_API_BASE 先去首尾空白、只有空白按没配：
// parseApiBaseUrl 只把 undefined 和空串当没配，原样传一个带空白的合法
// 地址会抛错。
function trimTranslateApiBaseEnv(): string | undefined {
  const value = process.env.GOOGLE_TRANSLATE_API_BASE?.trim();
  return value === undefined || value === "" ? undefined : value;
}

export function getServerTranslator(): Translator {
  if (translatorSingleton !== undefined) {
    return translatorSingleton;
  }
  // Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
  //（写法同 sms-sender.server.ts）。只在 undefined 时读：测试把值 stub
  // 成 "" 时不能被本地 .env 覆盖。
  if (
    process.env.GOOGLE_TRANSLATE_API_KEY === undefined &&
    existsSync(".env")
  ) {
    process.loadEnvFile(".env");
  }
  // 空字符串和只有空白都按「没配」算。报错只写变量名和规则、不拼接值
  //（Key 是凭据）；文案和启动判定共用同一句。
  const apiKey = process.env[TRANSLATE_REQUIRED_ENV_VAR]?.trim();
  if (!apiKey) {
    throw new Error(translateRequiredMessage(TRANSLATE_REQUIRED_ENV_VAR));
  }
  // 报错只写变量名和规则，不拼接值（parseApiBaseUrl 的约定）。先校验再
  // 赋值给单例：抛错时不留半成品，改好配置后不用 close 就能重新组装。
  const apiBase = parseApiBaseUrl(
    "GOOGLE_TRANSLATE_API_BASE",
    trimTranslateApiBaseEnv(),
  );
  translatorSingleton = new GoogleTranslator({ apiKey, apiBase });
  return translatorSingleton;
}

/**
 * 组装页面用的 translateContent：Google 适配器加 PostgreSQL 译文缓存
 * （与 Repository 共享 getServerPool 的连接池）。懒加载，getServerPool
 * 会读 env、建池，不能在模块加载时执行。缺 Key 时随 getServerTranslator
 * 抛错（生产里会让路由 500，靠启动判定挡在前面）。
 */
export function getServerContentTranslator(): TranslateContent {
  if (contentTranslatorSingleton === undefined) {
    contentTranslatorSingleton = createContentTranslator(
      getServerTranslator(),
      new PostgresTranslationCache(getServerPool()),
    );
  }
  return contentTranslatorSingleton;
}

/**
 * 组装列表一页用的批量 translateContent（#2476）：与单条版共用
 * getServerTranslator() 和同一个连接池上的 PostgresTranslationCache。
 * 懒加载单例，写法同 getServerContentTranslator；批量版只减少取缓存的
 * 查库次数，不另建进程内缓存（多实例约定，#2462）。
 */
export function getServerBatchContentTranslator(): TranslateContentMany {
  if (batchContentTranslatorSingleton === undefined) {
    batchContentTranslatorSingleton = createBatchContentTranslator(
      getServerTranslator(),
      new PostgresTranslationCache(getServerPool()),
    );
  }
  return batchContentTranslatorSingleton;
}

/** 测试用：清掉单例，下次重新读 env 组装。 */
export function closeServerTranslator(): void {
  translatorSingleton = undefined;
  contentTranslatorSingleton = undefined;
  batchContentTranslatorSingleton = undefined;
}
