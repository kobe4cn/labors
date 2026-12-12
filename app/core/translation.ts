import { createHash } from "node:crypto";

import type { Lang } from "../i18n";
import type { LocalizedText, Translator } from "./ports";

/**
 * 内容翻译的底层（#805，#28 拆）：用户内容保存原文，展示时按目标语言
 * 取译文。同一段内容（原文语言加正文哈希定位）对同一目标语言只调用
 * 一次 Translator；翻译不可用或失败时返回「无译文」（undefined），
 * 页面照常显示原文，不往外抛。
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
 * 组装 translateContent（#805）。translator 为 null（没配 Key）或抛错
 * （超时、非 2xx）时 console.warn 一行并返回 undefined；失败的结果
 * 不写缓存（getOrCreate 的 produce 抛错不落库），下次还会再试。
 * 警告不带 Key 和正文：Translator 的报错可能回显两者。
 */
export function createContentTranslator(
  translator: Translator | null,
  cache: TranslationCache,
): TranslateContent {
  // 没配 Key 的 warn 只在第一次打（闭包标记，不是模块级变量：测试之间
  // 不串状态）。这只是日志去重，不算跨请求的业务状态（多实例约束只管
  // 业务数据）。翻译失败的 warn（下方 catch）保留每次都打。
  let warnedMissing = false;
  return async (content, to) => {
    if (normalizeSourceLang(content.lang) === to) {
      return undefined;
    }
    if (translator === null) {
      if (!warnedMissing) {
        warnedMissing = true;
        console.warn("内容翻译不可用：未配置翻译服务，显示原文");
      }
      return undefined;
    }
    try {
      return await cache.getOrCreate(sourceHashOf(content), to, () =>
        translator.translate(content.text, to),
      );
    } catch (err) {
      // 只记错误类型和状态（适配器的 TranslateError 带 HTTP 状态码或
      // "timeout"，区分 Key 无效 403 / 超额 429 / 超时），不带原错误
      // message（可能回显 Key 或正文）。
      const errorName = err instanceof Error ? err.name : "unknown";
      const status = (err as { status?: unknown } | null)?.status;
      const statusPart =
        typeof status === "number" || status === "timeout" ? ` ${status}` : "";
      console.warn(`内容翻译失败，显示原文（${errorName}${statusPart}）`);
      return undefined;
    }
  };
}
