// translateContent 的行为契约（#805；#1361，ADR 0016）：同语言跳过、
// 命中缓存只翻一次、Translator 失败时返回 undefined（页面显示原文）且
// 每次失败只记一行 console.error——文案固定，只含失败的类别（错误名、
// 状态码），不含正文、Key 和原错误 message；失败不写缓存下次重试。
// 没配 Key 不在这里处理（#1361 起组装时抛错，没有「不可用」的 translator）。
// 缓存用 InMemoryTranslationCache，Translator 用 RecordingTranslator
//（core 层不连真实服务）。
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  InMemoryTranslationCache,
  RecordingTranslator,
} from "./fakes/translation";
import type { Translator } from "./ports";
import {
  cacheKeyOf,
  createBatchContentTranslator,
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

// 批量版（#2476）：一页标题的已有译文一次 getMany 取出（查库次数固定
// 为 1，不随行数增长），缺译文的键仍逐条串行调 Translator（#806）。
// 降级口径与单条版一致，错误日志文案同一份（failureLog）。
describe("createBatchContentTranslator", () => {
  it("结果按输入顺序一一对应：命中的行回填缓存译文，缺的行现翻，同语言行保持 undefined", async () => {
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const getMany = vi.spyOn(cache, "getMany");
    const translateMany = createBatchContentTranslator(translator, cache);
    // 第 1 行预置缓存译文，第 2 行同语言，第 3、4 行缺译文（互不相同）。
    await cache.put(
      sourceHashOf({ text: "Cached title", lang: "en" }),
      "zh-CN",
      "[zh-CN] Cached title",
    );

    const results = await translateMany(
      [
        { text: "Cached title", lang: "en" },
        { text: "中文标题", lang: "zh-CN" },
        { text: "Fresh title one", lang: "en" },
        { text: "Fresh title two", lang: "en" },
      ],
      "zh-CN",
    );

    expect(results).toEqual([
      "[zh-CN] Cached title",
      undefined,
      "[zh-CN] Fresh title one",
      "[zh-CN] Fresh title two",
    ]);
    // 一页一次批量查，键按出现顺序去重（同语言的行不进查询）。
    expect(getMany).toHaveBeenCalledTimes(1);
    expect(getMany.mock.calls[0][0]).toEqual([
      { sourceHash: sourceHashOf({ text: "Cached title", lang: "en" }), targetLang: "zh-CN" },
      { sourceHash: sourceHashOf({ text: "Fresh title one", lang: "en" }), targetLang: "zh-CN" },
      { sourceHash: sourceHashOf({ text: "Fresh title two", lang: "en" }), targetLang: "zh-CN" },
    ]);
    // 只翻缺的两个。
    expect(translator.calls).toEqual([
      { text: "Fresh title one", toLang: "zh-CN" },
      { text: "Fresh title two", toLang: "zh-CN" },
    ]);
  });

  it("全部行与阅读者同语言（zh 按 zh-CN 归一）：不查缓存、不调 Translator，结果全是 undefined", async () => {
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const getMany = vi.spyOn(cache, "getMany");
    const put = vi.spyOn(cache, "put");
    const translateMany = createBatchContentTranslator(translator, cache);

    const results = await translateMany(
      [
        { text: "中文标题", lang: "zh-CN" },
        { text: "另一种写法", lang: "zh-CN" },
        { text: "种子写法", lang: "zh" },
      ],
      "zh-CN",
    );

    expect(results).toEqual([undefined, undefined, undefined]);
    expect(getMany).not.toHaveBeenCalled();
    expect(translator.calls).toHaveLength(0);
    expect(put).not.toHaveBeenCalled();
  });

  it("输入为空数组：不查缓存，返回空数组", async () => {
    const cache = new InMemoryTranslationCache();
    const getMany = vi.spyOn(cache, "getMany");
    const translateMany = createBatchContentTranslator(
      new RecordingTranslator(),
      cache,
    );

    await expect(translateMany([], "en")).resolves.toEqual([]);
    expect(getMany).not.toHaveBeenCalled();
  });

  it("同一页里相同标题去重：只查一键、只翻一次，译文回填到所有同键行（zh 与 zh-CN 的同内容也归并）", async () => {
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const getMany = vi.spyOn(cache, "getMany");
    const translateMany = createBatchContentTranslator(translator, cache);

    const sameTitle = await translateMany(
      [
        { text: "Same title", lang: "en" },
        { text: "Same title", lang: "en" },
        { text: "Same title", lang: "en" },
      ],
      "zh-CN",
    );
    expect(sameTitle).toEqual([
      "[zh-CN] Same title",
      "[zh-CN] Same title",
      "[zh-CN] Same title",
    ]);
    expect(getMany.mock.calls[0][0]).toHaveLength(1);
    expect(translator.calls).toEqual([{ text: "Same title", toLang: "zh-CN" }]);

    translator.calls.length = 0;
    const mixedLang = await translateMany(
      [
        { text: "修剪树篱", lang: "zh" },
        { text: "修剪树篱", lang: "zh-CN" },
      ],
      "en",
    );
    // zh 与 zh-CN 归一后同一条缓存：只查一键、只翻一次、两行都拿到。
    expect(mixedLang).toEqual(["[en] 修剪树篱", "[en] 修剪树篱"]);
    expect(getMany.mock.calls[1][0]).toHaveLength(1);
    expect(translator.calls).toEqual([{ text: "修剪树篱", toLang: "en" }]);
  });

  it("多行都缺译文时逐条串行调 Translator：maxInFlight 为 1，顺序同输入（#806，不用 Promise.all）", async () => {
    const translator = new RecordingTranslator();
    const translateMany = createBatchContentTranslator(
      translator,
      new InMemoryTranslationCache(),
    );

    const results = await translateMany(
      [
        { text: "Title a", lang: "en" },
        { text: "Title b", lang: "en" },
        { text: "Title c", lang: "en" },
      ],
      "zh-CN",
    );

    expect(results).toEqual([
      "[zh-CN] Title a",
      "[zh-CN] Title b",
      "[zh-CN] Title c",
    ]);
    expect(translator.calls).toEqual([
      { text: "Title a", toLang: "zh-CN" },
      { text: "Title b", toLang: "zh-CN" },
      { text: "Title c", toLang: "zh-CN" },
    ]);
    expect(translator.maxInFlight).toBe(1);
  });

  it("单条翻译失败只影响该键的行：失败行 undefined、其余照常拿到译文；每键恰好记一行完整固定文案，失败不写缓存", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 第一次调用（第一个键）失败，之后的键照常翻译。
    const translator = new FlakyTranslator(1);
    const cache = new InMemoryTranslationCache();
    const put = vi.spyOn(cache, "put");
    const translateMany = createBatchContentTranslator(translator, cache);

    const results = await translateMany(
      [
        { text: "Broken title", lang: "en" },
        { text: "Good title", lang: "en" },
        { text: "Broken title", lang: "en" },
      ],
      "zh-CN",
    );

    // 同键的两行（第 1、3 行）都 undefined，中间那行不受影响。
    expect(results).toEqual([undefined, "[zh-CN] Good title", undefined]);
    expect(error.mock.calls).toEqual([[failureLog("Error")]]);
    expect(error).toHaveBeenCalledTimes(1);
    // 成功的键照常写缓存，失败的键不写（下次重试）。
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith(
      sourceHashOf({ text: "Good title", lang: "en" }),
      "zh-CN",
      "[zh-CN] Good title",
    );
    error.mockRestore();
  });

  it("查缓存（getMany）抛错时整批返回 undefined：不调 Translator、不写缓存，恰好记一行完整固定文案", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    vi.spyOn(cache, "getMany").mockRejectedValue(
      new Error("boom-cache 修剪树篱"),
    );
    const put = vi.spyOn(cache, "put");
    const translateMany = createBatchContentTranslator(translator, cache);

    const results = await translateMany(
      [
        { text: "Title a", lang: "en" },
        { text: "Title b", lang: "en" },
      ],
      "zh-CN",
    );

    expect(results).toEqual([undefined, undefined]);
    expect(translator.calls).toHaveLength(0);
    expect(put).not.toHaveBeenCalled();
    expect(error.mock.calls).toEqual([[failureLog("Error")]]);
    expect(error).toHaveBeenCalledTimes(1);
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

  // #3303：哈希输入带术语表版本前缀——术语表上线会改变译文口径，
  // 上线前缓存的错译（grab →「取货」等）要因前缀不同而自然失效。这里
  // 锁死输入格式：去掉前缀或改格式（含升版本号）都会让这条变红，逼着
  // 有意识地同步更新。
  it("哈希输入带术语表版本前缀（glossary-v1）", () => {
    expect(sourceHashOf({ text: "修剪树篱", lang: "zh-CN" })).toBe(
      createHash("sha256")
        .update("glossary-v1\nzh-CN\n修剪树篱")
        .digest("hex"),
    );
  });
});

describe("cacheKeyOf", () => {
  it("sourceHash 与 targetLang 用冒号拼成键", () => {
    expect(cacheKeyOf("abc", "zh-CN")).toBe("abc:zh-CN");
  });
});
