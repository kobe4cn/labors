import type { Translator } from "../ports";
import {
  cacheKeyOf,
  type TranslationCache,
  type TranslationCacheKey,
} from "../translation";

/**
 * 翻译相关替身（#805）：只给测试用（app/no-fakes-in-production.test.ts
 * 守着正式代码不得引用）。InMemoryTranslationCache 对齐
 * PostgresTranslationCache 的语义；RecordingTranslator 返回带目标语言
 * 前缀的假译文——FakeTranslator 原样返回原文，断言不出「显示的是译文」。
 */

/** 进程内译文缓存：键是 cacheKeyOf(sourceHash, 目标语言)。 */
export class InMemoryTranslationCache implements TranslationCache {
  private readonly entries = new Map<string, string>();

  /** getMany 被调用的次数（含 keys 为空的调用），给按页查库次数的断言用。 */
  getManyCalls = 0;

  async getMany(
    keys: ReadonlyArray<TranslationCacheKey>,
  ): Promise<Map<string, string>> {
    this.getManyCalls += 1;
    const hits = new Map<string, string>();
    for (const { sourceHash, targetLang } of keys) {
      const key = cacheKeyOf(sourceHash, targetLang);
      const hit = this.entries.get(key);
      if (hit !== undefined) {
        hits.set(key, hit);
      }
    }
    return hits;
  }

  async put(
    sourceHash: string,
    targetLang: string,
    translated: string,
  ): Promise<void> {
    const key = cacheKeyOf(sourceHash, targetLang);
    // 同 PG 的 on conflict do nothing：先写的为准。
    if (!this.entries.has(key)) {
      this.entries.set(key, translated);
    }
  }
}

/**
 * 返回 `[目标语言] 原文` 并记录每次调用，供断言调用次数和参数。
 * maxInFlight 是同时在跑的翻译请求数的最大值（#1331，#1330 验收的
 * 后续）：calls 只记调用顺序，分不出「串行 await」和「先全发出去再
 * 挨个 await」——#806 决定页面逐条串行翻译（当时
 * 缓存在事务里调翻译，并发会占满连接池；#2475 起不再占连接，串行的
 * 决定仍保留），路由测试据此断言 maxInFlight 为 1。要测得出并发，translate 里必须
 * 让出一次：函数体全同步的话，调用方发出下一次调用之前上一次就已经
 * 结束，并发调用记下来也永远是 1。让出用 microtask，不用定时器——
 * 路由测试里有 useFakeTimers。
 */
export class RecordingTranslator implements Translator {
  readonly calls: Array<{ text: string; toLang: string }> = [];

  private inFlight = 0;
  private peakInFlight = 0;

  /** 这个实例上同时在跑的翻译请求数的最大值（只增不减）。 */
  get maxInFlight(): number {
    return this.peakInFlight;
  }

  async translate(text: string, toLang: string): Promise<string> {
    // 调用即计入：async 函数体在第一个 await 之前同步执行。
    this.inFlight += 1;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    try {
      await Promise.resolve();
      this.calls.push({ text, toLang });
      return `[${toLang}] ${text}`;
    } finally {
      this.inFlight -= 1;
    }
  }
}
