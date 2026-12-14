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

/**
 * 返回 `[目标语言] 原文` 并记录每次调用，供断言调用次数和参数。
 * maxInFlight 是同时在跑的翻译请求数的最大值（#1331，#1330 验收的
 * 后续）：calls 只记调用顺序，分不出「串行 await」和「先全发出去再
 * 挨个 await」——后者会让翻译缓存在事务里占满连接池（#806 的决定），
 * 路由测试据此断言 maxInFlight 为 1。要测得出并发，translate 里必须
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
