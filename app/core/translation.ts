import { createHash } from "node:crypto";

import type { Lang } from "../i18n";
import type { LocalizedText, Translator } from "./ports";
import { alignWithSource, polishTranslation } from "./translation-polish";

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

/**
 * 术语表版本前缀（#3303）：术语表上线会改变译文口径，把它加进哈希
 * 输入，让上线前缓存的错译（grab →「取货」、「五十元」→ fifty yuan 等）
 * 自然失效——旧条目不再命中，同段内容只多一次重翻，不删缓存旧行。
 * 术语表内容再有修订时，把这里的版本号一并升一位（#3666 升到 v2，
 * #3676 补 Credential 词条、送翻带 source、「您」改「你」升到 v3）。
 */
const SOURCE_HASH_GLOSSARY_VERSION = "glossary-v3";

/** 缓存键里的原文定位：版本前缀、归一化后的 lang 与正文一起求 sha256 hex。 */
export function sourceHashOf(content: LocalizedText): string {
  return createHash("sha256")
    .update(
      `${SOURCE_HASH_GLOSSARY_VERSION}\n${normalizeSourceLang(content.lang)}\n${content.text}`,
    )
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
    try {
      const hits = await cache.getMany([{ sourceHash, targetLang: to }]);
      const hit = hits.get(cacheKeyOf(sourceHash, to));
      if (hit !== undefined) {
        // 库里已有的旧译文可能存的是未规整的（VAR-005）、未对齐的
        //（I18N-012/018）：命中处也过一遍规整与对齐，纯函数、不重翻、
        // 不回写缓存——不升缓存版本，旧译文读出来就是规整后的。
        return alignWithSource(polishTranslation(hit, to), content.text, to);
      }
    } catch (err) {
      console.error(`内容翻译失败，显示原文（${failureCategoryOf(err)}）`);
      return undefined;
    }
    return translateAndCache(
      translator,
      cache,
      sourceHash,
      content.text,
      content.lang,
      to,
    );
  };
}

/** 列表一页调用的批量翻译签名（#2476）：结果按输入顺序一一对应。 */
export type TranslateContentMany = (
  contents: ReadonlyArray<LocalizedText>,
  to: Lang,
) => Promise<Array<string | undefined>>;

/**
 * 组装批量版 translateContent（#2476，#2462）：一页所有标题的已有译文
 * 一次 cache.getMany 取出（查库次数固定为 1，不随行数增长；全部行与
 * 阅读者同语言时不查库），缺译文的键仍逐条串行调 translator——#806 的
 * 决定不变，翻译请求期间不占数据库连接。同一段内容在一页里出现多次
 * （含 zh 与 zh-CN 两种写法）按 sourceHash 去重，只翻一次、回填所有行。
 * 降级与单条版一致：getMany 抛错整批返回 undefined、只记一次日志、不调
 * translator；单个键翻译失败只有该键的行是 undefined、每键恰好记一次；
 * put 抛错另记一行、本页仍拿到译文。错误日志不带 Key 和正文。
 */
export function createBatchContentTranslator(
  translator: Translator,
  cache: TranslationCache,
): TranslateContentMany {
  return async (contents, to) => {
    const results: Array<string | undefined> = new Array(contents.length).fill(
      undefined,
    );
    // 需要翻译的键按 sourceHash 去重：同语言的行不进 pending（结果留
    // undefined），同键的多行记下下标，拿到译文后一起回填。
    const pending = new Map<
      string,
      { sourceHash: string; text: string; lang: string; indexes: Array<number> }
    >();
    for (const [index, content] of contents.entries()) {
      if (normalizeSourceLang(content.lang) === to) {
        continue;
      }
      const sourceHash = sourceHashOf(content);
      const entry = pending.get(sourceHash);
      if (entry === undefined) {
        pending.set(sourceHash, {
          sourceHash,
          text: content.text,
          lang: content.lang,
          indexes: [index],
        });
      } else {
        entry.indexes.push(index);
      }
    }
    if (pending.size === 0) {
      return results;
    }
    let hits: Map<string, string>;
    try {
      hits = await cache.getMany(
        [...pending.values()].map(({ sourceHash }) => ({
          sourceHash,
          targetLang: to,
        })),
      );
    } catch (err) {
      console.error(`内容翻译失败，显示原文（${failureCategoryOf(err)}）`);
      return results;
    }
    // 缺译文的键逐条串行（for…of + await，不用 Promise.all，#806）。
    for (const [sourceHash, entry] of pending) {
      const hit = hits.get(cacheKeyOf(sourceHash, to));
      if (hit !== undefined) {
        // 旧译文在命中处也规整并对齐（VAR-005、I18N-012/018）：纯函数、
        // 不重翻、不回写缓存。
        const polished = alignWithSource(
          polishTranslation(hit, to),
          entry.text,
          to,
        );
        for (const index of entry.indexes) {
          results[index] = polished;
        }
        continue;
      }
      const translated = await translateAndCache(
        translator,
        cache,
        sourceHash,
        entry.text,
        entry.lang,
        to,
      );
      if (translated !== undefined) {
        for (const index of entry.indexes) {
          results[index] = translated;
        }
      }
    }
    return results;
  };
}

/**
 * 翻译一条并写缓存（单条版与批量版共用）：送翻带原文语言 lang（#3676，
 * 归一化后作 fromLang）；翻译失败记一行日志、返回 undefined（不写缓存，
 * 下次重试）；写缓存失败另记一行、仍返回译文。
 */
async function translateAndCache(
  translator: Translator,
  cache: TranslationCache,
  sourceHash: string,
  text: string,
  lang: string,
  to: Lang,
): Promise<string | undefined> {
  let translated: string;
  try {
    translated = await translator.translate(text, to, normalizeSourceLang(lang));
  } catch (err) {
    console.error(`内容翻译失败，显示原文（${failureCategoryOf(err)}）`);
    return undefined;
  }
  // 中文译文的「您」统一成「你」（#3676）：界面文案口径用「你」，机翻
  // 会翻出「您」；只对 zh-CN 目标做，且在「等于原文」判断和写缓存之前——
  // 缓存里存的也是「你」。
  if (to === "zh-CN") {
    translated = translated.replaceAll("您", "你");
  }
  // 机翻结果的空白与标点规整（VAR-005）：连续空白合并、首尾去空白，
  // 英文目标再去掉标点前的空格。放在「等于原文」判断之前——上游把原
  // 文原样返回、只是多了空白时，规整后仍判为没有译文；缓存里存的也是
  // 规整后的。
  translated = polishTranslation(translated, to);
  // 上游把原文原样返回等于没有译文（#3676）：返回 undefined（页面不挂
  // 机翻标记），也不写缓存——写了以后每次都命中这条「假译文」。
  if (translated.trim() === text.trim()) {
    return undefined;
  }
  // 对照原文的对齐（I18N-012/018）：en 首字母大写、句末标点跟随原文，
  // 所有语言删掉不成对的标签文本。放在「等于原文」判断之后——上游把
  // 小写原文原样返回时，大写后就和原文不相等了，这条假译文不能写进
  // 缓存；缓存里存的是对齐后的。
  translated = alignWithSource(translated, text, to);
  try {
    await cache.put(sourceHash, to, translated);
  } catch (err) {
    console.error(
      `译文缓存写入失败，本次照常显示译文（${failureCategoryOf(err)}）`,
    );
  }
  return translated;
}
