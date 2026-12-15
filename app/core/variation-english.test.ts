// resolveVariationNoteEn（#931，规则定于 #809 决定 A）：Variation 说明
// 原文不是英文时必须拿到英文译文（noteEn，有约束力的版本）才能提出。
// 这里只测纯函数的分流：原文是 en 跳过翻译；非英文拿不到非空译文
//（Translator 抛错、返回 undefined / 空串 / 纯空白）统一 { ok: false }。
// 没配 Key 不在这里：createContentTranslator 只收 Translator，缺 Key 在
// 组装时就抛错（#1361）。core 命令层的拒绝在 marketplace.test.ts（#18）。
import { describe, expect, it, vi } from "vitest";

import { InMemoryTranslationCache, RecordingTranslator } from "./fakes/translation";
import { createContentTranslator } from "./translation";
import { resolveVariationNoteEn } from "./variation-english";
import type { TranslateContent } from "./translation";
import type { LocalizedText, Translator } from "./ports";

const zhNote: LocalizedText = {
  text: "需要搬到三楼，加价",
  lang: "zh-CN",
};

describe("resolveVariationNoteEn", () => {
  it("原文是 en：不调用翻译，返回 { ok: true } 且没有 noteEn 键", async () => {
    const translator = new RecordingTranslator();
    const translate = createContentTranslator(
      translator,
      new InMemoryTranslationCache(),
    );

    const result = await resolveVariationNoteEn(
      { text: "Stairs involved", lang: "en" },
      translate,
    );

    expect(result).toEqual({ ok: true });
    expect("noteEn" in result).toBe(false);
    expect(translator.calls).toEqual([]);
  });

  it("原文非英文、译文可用：返回 { ok: true, noteEn }（RecordingTranslator 的译文）", async () => {
    const result = await resolveVariationNoteEn(
      zhNote,
      createContentTranslator(
        new RecordingTranslator(),
        new InMemoryTranslationCache(),
      ),
    );

    expect(result).toEqual({ ok: true, noteEn: "[en] 需要搬到三楼，加价" });
  });

  it("Translator 抛错（经 createContentTranslator，Key 无效 / 超额等）：{ ok: false }", async () => {
    const throwing: Translator = {
      translate: () => Promise.reject(new Error("invalid key")),
    };
    // 翻译失败时 createContentTranslator 记 console.error（#1361）：静音，
    // 结尾断言次数和文案。
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await resolveVariationNoteEn(
      zhNote,
      createContentTranslator(throwing, new InMemoryTranslationCache()),
    );

    expect(result).toEqual({ ok: false });
    // 一次翻译失败恰好记一行，文案只有错误类型，不带原错误的 message。
    expect(error.mock.calls).toEqual([["内容翻译失败，显示原文（Error）"]]);
    error.mockRestore();
  });

  it("TranslateContent 本身抛错（超时 / 超额 / Key 无效都归这里）：{ ok: false }", async () => {
    const failing: TranslateContent = () =>
      new Promise((_resolve, reject) =>
        reject(new Error("translation unavailable")),
      );

    const result = await resolveVariationNoteEn(zhNote, failing);

    expect(result).toEqual({ ok: false });
  });

  it.each([
    { label: "undefined（translate 的失败语义）", translated: undefined },
    { label: "空串", translated: "" },
    { label: "纯空白（trim 后为空）", translated: "   " },
  ])("译文是 $label：{ ok: false }", async ({ translated }) => {
    const stub: TranslateContent = () => Promise.resolve(translated);

    const result = await resolveVariationNoteEn(zhNote, stub);

    expect(result).toEqual({ ok: false });
  });

  it("译文是非字符串（translate 是外部服务输出，不受类型约束）：{ ok: false }", async () => {
    const stub = () =>
      Promise.resolve({ text: "not a string" } as unknown as string);

    const result = await resolveVariationNoteEn(zhNote, stub);

    expect(result).toEqual({ ok: false });
  });
});
