import { existsSync } from "node:fs";

import { parseApiBaseUrl } from "../config/api-base-url";
import type { Translator } from "../core/ports";
import { createContentTranslator, type TranslateContent } from "../core/translation";
import { PostgresTranslationCache } from "../db/postgres-translation-cache";
import { getServerPool } from "../db/repository.server";
import { GoogleTranslator } from "./google-translator";

/**
 * 服务端翻译出口单例（#805）：页面统一从这里拿 translateContent。
 * GOOGLE_TRANSLATE_API_KEY 配了用 GoogleTranslator，没配（含只有空白）
 * 返回 null——开发和生产都只显示原文（#28 人的决定：缺配置不抛错，
 * 不照抄短信的「生产缺配置就失败」；e2e 和 scripts/smoke-prod.ts 给的是
 * 假 Key + 指向桩的上游地址，不是「没配」）。
 *
 * 可选的 GOOGLE_TRANSLATE_API_BASE（#1359，#1302 的 E2）是上游地址：配了
 * Key 才读它，不参与「配没配」的判定。不配用官方地址；配了必须过
 * parseApiBaseUrl（app/config/api-base-url.ts），开发和生产都一样，不合规
 * 就在这里抛错——带密钥的请求不能发到没校验过的地址（先例：
 * app/address/address-lookup.server.ts 的 ADDRESSFINDER_API_BASE）。
 *
 * 顶层不读环境变量、不建实例：路由模块在 `npm run build` 时会被静态
 * 执行（collect exports），建池的话没配 DATABASE_URL 连 build 都过不了
 * （写法同 app/sms/sms-sender.server.ts）。
 */

let translatorSingleton: Translator | null | undefined;
let contentTranslatorSingleton: TranslateContent | undefined;

// 上游地址 GOOGLE_TRANSLATE_API_BASE 先去首尾空白、只有空白按没配：
// parseApiBaseUrl 只把 undefined 和空串当没配，原样传一个带空白的合法
// 地址会抛错。
function trimTranslateApiBaseEnv(): string | undefined {
  const value = process.env.GOOGLE_TRANSLATE_API_BASE?.trim();
  return value === undefined || value === "" ? undefined : value;
}

export function getServerTranslator(): Translator | null {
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
  // 空字符串和只有空白都按「没配」算：trim 后为空返回 null。
  const apiKey = process.env.GOOGLE_TRANSLATE_API_KEY?.trim();
  if (!apiKey) {
    translatorSingleton = null;
    return translatorSingleton;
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
 * 组装页面用的 translateContent：Google 适配器（或 null）加 PostgreSQL
 * 译文缓存（与 Repository 共享 getServerPool 的连接池）。懒加载，
 * getServerPool 会读 env、建池，不能在模块加载时执行。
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

/** 测试用：清掉单例，下次重新读 env 组装。 */
export function closeServerTranslator(): void {
  translatorSingleton = undefined;
  contentTranslatorSingleton = undefined;
}
