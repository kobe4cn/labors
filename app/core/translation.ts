import { createHash } from "node:crypto";

import type { Lang } from "../i18n";
import type { LocalizedText, Translator } from "./ports";

/**
 * 内容翻译的底层（#805，#28 拆）：用户内容保存原文，展示时按目标语言
 * 取译文。同一段内容（原文语言加正文哈希定位）对同一目标语言翻译成功
 * 一次后就走缓存（并发缺译文时可能重复调用，见 TranslationCache）；
 * 翻译失败时返回「无译文」（undefined），页面照常显示原文，不往外抛。缺 Key 不算「失败」：组装时就抛错（#1361，ADR 0016），
 * 到不了这里。
 */

/** 译文缓存里一条译文的定位。 */
export interface TranslationCacheKey {
  sourceHash: string;
  targetLang: string;
}

/**
 * 译文缓存端口（#2475）：只读写数据，不替调用方去调 Translator——
 * 「先查 → 调翻译 → 写入」由 createContentTranslator 编排，翻译请求期间
 * 不占数据库连接、不在事务或锁里。并发缺同一条译文时可能重复调翻译，
 * 由 put 的「已存在就不写」兜底；不在进程内去重（Web 进程不留跨请求
 * 状态，见 #2462 的决定）。
 */
export interface TranslationCache {
  /** 一次查出多条；结果按 cacheKeyOf 索引，没命中的键不在结果里。keys 为空时不查库。 */
  getMany(
    keys: ReadonlyArray<TranslationCacheKey>,
  ): Promise<Map<string, string>>;
  /** 写入一条译文；同键已存在时保留已有的那条、不报错。 */
  put(sourceHash: string, targetLang: string, translated: string): Promise<void>;
}

/** getMany 结果的键。 */
export function cacheKeyOf(sourceHash: string, targetLang: string): string {
  return `${sourceHash}:${targetLang}`;
}

/** 页面调用的翻译服务签名（translator.server.ts 组装出实现）。 */
export type TranslateContent = (
  content: LocalizedText,
  to: Lang,
) => Promise<string | undefined>;

/**
 * 原文语言归一化："zh" 当作 "zh-CN"（种子 app/db/seed-demo.ts 用的是
 * "zh"，全仓唯一一处；不改种子，展示层两种写法共用同一条缓存）。
 */
function normalizeSourceLang(lang: string): string {
  return lang === "zh" ? "zh-CN" : lang;
}

/** 缓存键里的原文定位：归一化后的 lang 与正文一起求 sha256 hex。 */
export function sourceHashOf(content: LocalizedText): string {
  return createHash("sha256")
    .update(`${normalizeSourceLang(content.lang)}\n${content.text}`)
    .digest("hex");
}

/**
 * 只记失败的类别：错误名和状态（适配器的 TranslateError 带 HTTP 状态码
 * 或 "timeout"，区分 Key 无效 403 / 超额 429 / 超时；缓存抛的是数据库的
 * 错误名），不带原错误 message（可能回显 Key 或正文）。status 只认数字和
 * "timeout"，别的形态（带正文的脏值）不进日志。
 */
function failureCategoryOf(err: unknown): string {
  const errorName = err instanceof Error ? err.name : "unknown";
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? err.status
      : undefined;
  const statusPart =
    typeof status === "number" || status === "timeout" ? ` ${status}` : "";
  return `${errorName}${statusPart}`;
}

/**
 * 组装 translateContent（#805；#2475 改成先查、再翻、后写）。查缓存或
 * translator 抛错（超时、非 2xx、数据库）时 console.error 一行并返回
 * undefined，页面照常显示原文；每次失败恰好记一次。失败的结果不写缓存，
 * 下次还会再试。写缓存失败只记一行日志，本次仍返回已拿到的译文。
 * 错误日志不带 Key 和正文（见 failureCategoryOf）。
 */
export function createContentTranslator(
  translator: Translator,
  cache: TranslationCache,
): TranslateContent {
  return async (content, to) => {
    if (normalizeSourceLang(content.lang) === to) {
      return undefined;
    }
    const sourceHash = sourceHashOf(content);
    let translated: string;
    try {
      const hits = await cache.getMany([{ sourceHash, targetLang: to }]);
      const hit = hits.get(cacheKeyOf(sourceHash, to));
      if (hit !== undefined) {
        return hit;
      }
      translated = await translator.translate(content.text, to);
    } catch (err) {
      console.error(`内容翻译失败，显示原文（${failureCategoryOf(err)}）`);
      return undefined;
    }
    try {
      await cache.put(sourceHash, to, translated);
    } catch (err) {
      console.error(
        `译文缓存写入失败，本次照常显示译文（${failureCategoryOf(err)}）`,
      );
    }
    return translated;
  };
}
