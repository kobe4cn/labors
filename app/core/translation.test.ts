// translateContent 的行为契约（#805；#1361，ADR 0016）：同语言跳过、
// 命中缓存只翻一次、Translator 失败时返回 undefined（页面显示原文）且
// 每次失败只记一行 console.error——文案固定，只含失败的类别（错误名、
// 状态码），不含正文、Key 和原错误 message；失败不写缓存下次重试。
// 没配 Key 不在这里处理（#1361 起组装时抛错，没有「不可用」的 translator）。
// 缓存用 InMemoryTranslationCache，Translator 用 RecordingTranslator
//（core 层不连真实服务）。
import { describe, expect, it, vi } from "vitest";

import {
  InMemoryTranslationCache,
  RecordingTranslator,
} from "./fakes/translation";
import type { Translator } from "./ports";
import {
  cacheKeyOf,
  createContentTranslator,
  sourceHashOf,
} from "./translation";

/** 翻译失败时那一行错误日志：与 translation.ts 逐字对应，这里写死，不从实现 import。 */
function failureLog(category: string): string {
  return `内容翻译失败，显示原文（${category}）`;
}

/** 前几次调用抛错、之后返回固定文案的 Translator（测失败重试）。 */
class FlakyTranslator implements Translator {
  calls = 0;

  constructor(private readonly failures: number) {}

  async translate(text: string, toLang: string): Promise<string> {
    this.calls += 1;
    if (this.calls <= this.failures) {
      throw new Error(`boom ${text} ${toLang}`);
    }
    return `[${toLang}] ${text}`;
  }
}

describe("createContentTranslator", () => {
  it("原文语言与目标语言相同时不调用 Translator，返回 undefined", async () => {
    // 用真的缓存：抛错的缓存会被 translateContent 的 catch 吞掉，同语言
    // 判断删了测试也照样绿（PR #915 审查的变异检验）。
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const getMany = vi.spyOn(cache, "getMany");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const translateContent = createContentTranslator(translator, cache);

    await expect(
      translateContent({ text: "你好", lang: "zh-CN" }, "zh-CN"),
    ).resolves.toBeUndefined();
    expect(translator.calls).toHaveLength(0);
    expect(getMany).not.toHaveBeenCalled();
    // 没调翻译就没有失败，不记错误日志。
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('"zh" 与 "zh-CN" 视为同语言：不调用 Translator，返回 undefined', async () => {
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const getMany = vi.spyOn(cache, "getMany");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const translateContent = createContentTranslator(translator, cache);

    await expect(
      translateContent({ text: "你好", lang: "zh" }, "zh-CN"),
    ).resolves.toBeUndefined();
    expect(translator.calls).toHaveLength(0);
    expect(getMany).not.toHaveBeenCalled();
    // 没调翻译就没有失败，不记错误日志。
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("第一次翻译并写缓存，第二次同样内容直接命中：Translator 只调 1 次", async () => {
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const translateContent = createContentTranslator(translator, cache);

    const first = await translateContent(
      { text: "Move a fridge downstairs", lang: "en" },
      "zh-CN",
    );
    const second = await translateContent(
      { text: "Move a fridge downstairs", lang: "en" },
      "zh-CN",
    );

    expect(first).toBe("[zh-CN] Move a fridge downstairs");
    expect(second).toBe(first);
    expect(translator.calls).toHaveLength(1);
  });

  it("同样内容的 zh 与 zh-CN 原文共用一条缓存", async () => {
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const translateContent = createContentTranslator(translator, cache);

    const first = await translateContent({ text: "修剪树篱", lang: "zh" }, "en");
    const second = await translateContent(
      { text: "修剪树篱", lang: "zh-CN" },
      "en",
    );

    expect(second).toBe(first);
    expect(translator.calls).toHaveLength(1);
  });

  it("Translator 抛错时返回 undefined（显示原文），console.error 恰好 1 次、文案是完整固定文案，不含正文、Key 和报错原文", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 原错误 message 回显了正文和 Key（真实上游的报错会带这些），不能跟着进日志。
    const translator: Translator = {
      translate: async () => {
        throw new Error("boom key=AIza-secret-echo 修剪树篱");
      },
    };
    const translateContent = createContentTranslator(
      translator,
      new InMemoryTranslationCache(),
    );

    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBeUndefined();
    // 调用次数和参数都比：恰好一行、整行等于固定文案。
    expect(error.mock.calls).toEqual([[failureLog("Error")]]);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it("报错带 status（适配器的 TranslateError）时日志记上状态码，整行等于固定文案，区分 403 / 429 / 超时", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const status of [403, 429, "timeout"] as const) {
      error.mockClear();
      const translateContent = createContentTranslator(
        {
          translate: async () => {
            throw Object.assign(
              new Error("secret-echo key=AIza-secret-echo 修剪树篱"),
              { name: "TranslateError", status },
            );
          },
        },
        new InMemoryTranslationCache(),
      );

      await expect(
        translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
      ).resolves.toBeUndefined();

      expect(error.mock.calls).toEqual([[failureLog(`TranslateError ${status}`)]]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls.flat().join(" ")).not.toContain("secret-echo");
    }
    error.mockRestore();
  });

  it("status 不是数字也不是 \"timeout\"（字符串、对象）：不进日志，整行只有错误名——带正文的脏 status 回显不了", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const status of ["503", { echo: "修剪树篱" }, null, undefined]) {
      error.mockClear();
      const translateContent = createContentTranslator(
        {
          translate: async () => {
            throw Object.assign(new Error("secret-echo 修剪树篱"), {
              name: "TranslateError",
              status,
            });
          },
        },
        new InMemoryTranslationCache(),
      );

      await translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en");

      expect(error.mock.calls).toEqual([[failureLog("TranslateError")]]);
    }
    error.mockRestore();
  });

  it("抛出的不是 Error（字符串、带正文的脏值）：类别记 unknown，抛出的值本身不进日志", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const thrown of ["boom 修剪树篱", { message: "修剪树篱" }, undefined]) {
      error.mockClear();
      const translateContent = createContentTranslator(
        {
          // TranslateError 之外的脏值：上游 SDK、缓存都可能抛，catch 一律接住。
          translate: () => Promise.reject(thrown),
        },
        new InMemoryTranslationCache(),
      );

      await expect(
        translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
      ).resolves.toBeUndefined();

      expect(error.mock.calls).toEqual([[failureLog("unknown")]]);
    }
    error.mockRestore();
  });

  it("每次失败恰好记一次：连着失败两次记两行，文案相同；之后成功不再记", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const translator = new FlakyTranslator(2);
    const translateContent = createContentTranslator(
      translator,
      new InMemoryTranslationCache(),
    );

    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBeUndefined();
    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBeUndefined();
    expect(error.mock.calls).toEqual([
      [failureLog("Error")],
      [failureLog("Error")],
    ]);

    error.mockClear();
    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBe("[en] 修剪树篱");
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("查缓存（getMany）抛错（数据库连不上）时显示原文、console.error 恰好 1 次：类别是缓存的错误名，不带它的 message，也不调 Translator", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    vi.spyOn(cache, "getMany").mockRejectedValue(new Error("boom-cache 修剪树篱"));
    const put = vi.spyOn(cache, "put");
    const translateContent = createContentTranslator(translator, cache);

    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBeUndefined();
    expect(error.mock.calls).toEqual([[failureLog("Error")]]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(translator.calls).toHaveLength(0);
    expect(put).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("写缓存（put）抛错时仍返回已拿到的译文，console.error 恰好 1 次、整行等于固定文案，不带它的 message", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const put = vi
      .spyOn(cache, "put")
      .mockRejectedValue(new Error("boom-put 修剪树篱"));
    const translateContent = createContentTranslator(translator, cache);

    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBe("[en] 修剪树篱");
    expect(error.mock.calls).toEqual([["译文缓存写入失败，本次照常显示译文（Error）"]]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect(translator.calls).toHaveLength(1);
    error.mockRestore();
  });

  it("没命中时先查一次缓存、再调 Translator、成功后写入一次（getMany 的键与 put 的参数一致）", async () => {
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const getMany = vi.spyOn(cache, "getMany");
    const put = vi.spyOn(cache, "put");
    const translateContent = createContentTranslator(translator, cache);
    const hash = sourceHashOf({ text: "修剪树篱", lang: "zh-CN" });

    await translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en");

    expect(getMany.mock.calls).toEqual([[[{ sourceHash: hash, targetLang: "en" }]]]);
    expect(put.mock.calls).toEqual([[hash, "en", "[en] 修剪树篱"]]);
  });

  it("失败的结果不写缓存：下次同样内容会再调一次 Translator", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const translator = new FlakyTranslator(1);
    const cache = new InMemoryTranslationCache();
    const put = vi.spyOn(cache, "put");
    const translateContent = createContentTranslator(translator, cache);

    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBeUndefined();
    expect(put).not.toHaveBeenCalled();
    const retried = await translateContent(
      { text: "修剪树篱", lang: "zh-CN" },
      "en",
    );

    expect(retried).toBe("[en] 修剪树篱");
    expect(translator.calls).toBe(2);
    error.mockRestore();
  });
});

describe("sourceHashOf", () => {
  it("zh 与 zh-CN 的同样内容得到同一个 sha256 hex", () => {
    const fromZh = sourceHashOf({ text: "修剪树篱", lang: "zh" });
    const fromZhCn = sourceHashOf({ text: "修剪树篱", lang: "zh-CN" });

    expect(fromZh).toBe(fromZhCn);
    expect(fromZh).toMatch(/^[0-9a-f]{64}$/);
  });

  it("正文或语言不同则哈希不同", () => {
    const base = sourceHashOf({ text: "修剪树篱", lang: "zh-CN" });

    expect(sourceHashOf({ text: "修剪树篱吧", lang: "zh-CN" })).not.toBe(base);
    expect(sourceHashOf({ text: "修剪树篱", lang: "en" })).not.toBe(base);
  });
});

describe("cacheKeyOf", () => {
  it("sourceHash 与 targetLang 用冒号拼成键", () => {
    expect(cacheKeyOf("abc", "zh-CN")).toBe("abc:zh-CN");
  });
});
