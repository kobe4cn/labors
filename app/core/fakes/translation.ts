import type { Translator } from "../ports";
import type { TranslationCache } from "../translation";

/**
 * 翻译相关替身（#805）：只给测试用（app/no-fakes-in-production.test.ts
 * 守着正式代码不得引用）。InMemoryTranslationCache 对齐
 * PostgresTranslationCache 的语义；RecordingTranslator 返回带目标语言
 * 前缀的假译文——FakeTranslator 原样返回原文，断言不出「显示的是译文」。
 */

/** 进程内译文缓存：键是 sourceHash 与目标语言的组合。 */
export class InMemoryTranslationCache implements TranslationCache {
  private readonly entries = new Map<string, string>();

  async getOrCreate(
    sourceHash: string,
    targetLang: string,
    produce: () => Promise<string>,
  ): Promise<string> {
    const key = `${sourceHash}\n${targetLang}`;
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      return hit;
    }
    const translated = await produce();
    this.entries.set(key, translated);
    return translated;
  }
}

/** 返回 `[目标语言] 原文` 并记录每次调用，供断言调用次数和参数。 */
export class RecordingTranslator implements Translator {
  readonly calls: Array<{ text: string; toLang: string }> = [];

  async translate(text: string, toLang: string): Promise<string> {
    this.calls.push({ text, toLang });
    return `[${toLang}] ${text}`;
  }
}
