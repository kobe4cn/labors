import { createHash } from "node:crypto";

import type { Lang } from "../i18n";
import type { LocalizedText, Translator } from "./ports";

/**
 * 内容翻译的底层（#805，#28 拆）：用户内容保存原文，展示时按目标语言
 * 取译文。同一段内容（原文语言加正文哈希定位）对同一目标语言只调用
 * 一次 Translator；翻译失败时返回「无译文」（undefined），页面照常显示
 * 原文，不往外抛。缺 Key 不算「失败」：组装时就抛错（#1361，ADR 0016），
 * 到不了这里。
 */

/** 译文缓存端口：命中直接返回；没命中调 produce、成功后写入再返回。 */
export interface TranslationCache {
  getOrCreate(
    sourceHash: string,
    targetLang: string,
    produce: () => Promise<string>,
  ): Promise<string>;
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
 * 组装 translateContent（#805）。translator 抛错（超时、非 2xx）或译文
 * 缓存抛错（数据库）时 console.error 一行并返回 undefined，页面照常显示
 * 原文；每次失败恰好记一次。失败的结果不写缓存（getOrCreate 的 produce
 * 抛错不落库），下次还会再试。错误日志不带 Key 和正文：Translator 的报错
 * 可能回显两者，所以只记失败的类别（错误名、状态码），不拼原错误的
 * message。
 */
export function createContentTranslator(
  translator: Translator,
  cache: TranslationCache,
): TranslateContent {
  return async (content, to) => {
    if (normalizeSourceLang(content.lang) === to) {
      return undefined;
    }
    try {
      return await cache.getOrCreate(sourceHashOf(content), to, () =>
        translator.translate(content.text, to),
      );
    } catch (err) {
      // 只记失败的类别：错误名和状态（适配器的 TranslateError 带 HTTP
      // 状态码或 "timeout"，区分 Key 无效 403 / 超额 429 / 超时；缓存抛的
      // 是数据库的错误名），不带原错误 message（可能回显 Key 或正文）。
      // status 只认数字和 "timeout"，别的形态（带正文的脏值）不进日志。
      const errorName = err instanceof Error ? err.name : "unknown";
      const status =
        typeof err === "object" && err !== null && "status" in err
          ? err.status
          : undefined;
      const statusPart =
        typeof status === "number" || status === "timeout" ? ` ${status}` : "";
      console.error(`内容翻译失败，显示原文（${errorName}${statusPart}）`);
      return undefined;
    }
  };
}
