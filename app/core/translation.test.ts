// translateContent 的行为契约（#805）：同语言跳过、命中缓存只翻一次、
// Translator 不可用或失败时返回 undefined 且只记一行不含正文和 Key 的
// 警告、失败不写缓存下次重试。缓存用 InMemoryTranslationCache，
// Translator 用 RecordingTranslator（core 层不连真实服务）。
import { describe, expect, it, vi } from "vitest";

import {
  InMemoryTranslationCache,
  RecordingTranslator,
} from "./fakes/translation";
import type { Translator } from "./ports";
import { createContentTranslator, sourceHashOf } from "./translation";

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
    const getOrCreate = vi.spyOn(cache, "getOrCreate");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const translateContent = createContentTranslator(translator, cache);

    await expect(
      translateContent({ text: "你好", lang: "zh-CN" }, "zh-CN"),
    ).resolves.toBeUndefined();
    expect(translator.calls).toHaveLength(0);
    expect(getOrCreate).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('"zh" 与 "zh-CN" 视为同语言：不调用 Translator，返回 undefined', async () => {
    const translator = new RecordingTranslator();
    const cache = new InMemoryTranslationCache();
    const getOrCreate = vi.spyOn(cache, "getOrCreate");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const translateContent = createContentTranslator(translator, cache);

    await expect(
      translateContent({ text: "你好", lang: "zh" }, "zh-CN"),
    ).resolves.toBeUndefined();
    expect(translator.calls).toHaveLength(0);
    expect(getOrCreate).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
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

  it("Translator 为 null 时返回 undefined，console.warn 一行且不含正文", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const translateContent = createContentTranslator(null, {
      getOrCreate: async () => {
        throw new Error("Translator 为 null 不应碰缓存");
      },
    });

    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("修剪树篱");
    warn.mockRestore();
  });

  it("Translator 为 null 时多次调用只 warn 1 次（#806：没配 Key 的日志去重）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const translateContent = createContentTranslator(null, {
      getOrCreate: async () => {
        throw new Error("Translator 为 null 不应碰缓存");
      },
    });

    await translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en");
    await translateContent({ text: "搬冰箱", lang: "zh-CN" }, "en");

    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("Translator 抛错时返回 undefined，console.warn 一行且不含正文和报错原文", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const translator = new FlakyTranslator(1);
    const translateContent = createContentTranslator(
      translator,
      new InMemoryTranslationCache(),
    );

    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    // 原错误 message 回显了正文（boom 修剪树篱 en），不能跟着进日志。
    expect(warn.mock.calls.flat().join(" ")).not.toContain("修剪树篱");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("boom");
    warn.mockRestore();
  });

  it("报错带 status（适配器的 TranslateError）时日志记上状态码，区分 403 / 429 / 超时", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const status of [403, 429, "timeout"] as const) {
      warn.mockClear();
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

      expect(warn).toHaveBeenCalledTimes(1);
      const line = warn.mock.calls.flat().join(" ");
      expect(line).toContain(`TranslateError ${status}`);
      expect(line).not.toContain("secret-echo");
    }
    warn.mockRestore();
  });

  it("失败的结果不写缓存：下次同样内容会再调一次 Translator", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const translator = new FlakyTranslator(1);
    const translateContent = createContentTranslator(
      translator,
      new InMemoryTranslationCache(),
    );

    await expect(
      translateContent({ text: "修剪树篱", lang: "zh-CN" }, "en"),
    ).resolves.toBeUndefined();
    const retried = await translateContent(
      { text: "修剪树篱", lang: "zh-CN" },
      "en",
    );

    expect(retried).toBe("[en] 修剪树篱");
    expect(translator.calls).toBe(2);
    warn.mockRestore();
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
