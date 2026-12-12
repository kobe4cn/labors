// validateCompletionNote × 共用恶意输入用例集（#753）：每个类别一个
// it.each，断言「校验失败（说明是自由文本，TAB/LF/CR、斜杠、@、非
// ASCII 放行）」。口径与 validateVariationInput 的说明（variation.ts）
// 相同；与打回理由（acceptance.ts 的 validateRejection，拒 TAB/LF/CR、
// 有长度上限）不同口径——完工说明是多行文本，表单层
//（app/worker/evidence-form.ts）也放行 TAB/LF/CR。
import { describe, expect, it } from "vitest";

import { validateCompletionNote } from "./completion-note";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

const VALID_NOTE = { text: "Fridge moved.", lang: "en" };

describe("validateCompletionNote：note 形状", () => {
  it.each([...nonStrings])("$label 作为 note：拒绝", ({ value }) => {
    expect(() => validateCompletionNote(value)).toThrow(/completion note/);
  });

  it.each([...nonStrings])("$label 作为 text：拒绝", ({ value }) => {
    expect(() =>
      validateCompletionNote({ ...VALID_NOTE, text: value }),
    ).toThrow(/completion note/);
  });
});

describe("validateCompletionNote：说明", () => {
  // 说明是自由文本：只剩空白（trim 后为空）或含 TAB/LF/CR 之外的 C0、
  // DEL → 拒绝；TAB/LF/CR 夹在文本中间放行（见下面「多行说明」）。
  // 单独的 TAB/LF/CR trim 后为空，同样拒绝。
  const NOTE_FORBIDDEN_CHAR = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  it.each(
    controlChars.filter(
      ({ value }) => value.trim() === "" || NOTE_FORBIDDEN_CHAR.test(value),
    ),
  )("$label：拒绝", ({ value }) => {
    expect(() =>
      validateCompletionNote({ ...VALID_NOTE, text: value }),
    ).toThrow(/completion note/);
  });

  // Core 不设长度上限（#753 的决定 A：长度由表单层管），超长串放行。
  it.each(emptyAndLong.filter(({ value }) => value.trim() === ""))(
    "$label：拒绝",
    ({ value }) => {
      expect(() =>
        validateCompletionNote({ ...VALID_NOTE, text: value }),
      ).toThrow(/completion note/);
    },
  );

  // 多行说明（TAB/LF/CR）与超长串放行：Core 不得比表单层
  //（MAX_NOTE_LENGTH = 2000 的多行输入框）更严，否则表单放行的输入
  // 会在路由冒 500（#753）。
  it.each([
    { label: "多行说明（LF 换行）", value: "Fridge moved.\nDoors reattached." },
    { label: "多行说明（CRLF 换行）", value: "Fridge moved.\r\nDoors reattached." },
    { label: "缩进 + 换行（TAB/LF/CR）", value: "Fridge moved:\n\t- doors\n\t- hinges" },
    { label: "超长串（10k 字符，Core 无长度上限）", value: "a".repeat(10_000) },
  ])("$label：放行", ({ value }) => {
    expect(() =>
      validateCompletionNote({ ...VALID_NOTE, text: value }),
    ).not.toThrow();
  });

  // 说明是自由文本：斜杠、@、非 ASCII（中文说明）原样放行，与 Variation
  // 说明（#399）、Job 地址（#163）同一口径。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：放行",
    ({ value }) => {
      expect(() =>
        validateCompletionNote({ ...VALID_NOTE, text: value }),
      ).not.toThrow();
    },
  );
});

describe("validateCompletionNote：lang 与存储值", () => {
  // lang 不校验（#753）：语言字段由表单层按界面语言生成。
  it("lang 任意（含非字符串）：只看 text，放行", () => {
    expect(() =>
      validateCompletionNote({ text: "Fridge moved.", lang: 42 }),
    ).not.toThrow();
  });

  // 不改写、不 trim 存储值：校验函数只检查，入参原样保留由调用方存储。
  it("首尾空白原样放行（存储不 trim）", () => {
    expect(() =>
      validateCompletionNote({ ...VALID_NOTE, text: "  Fridge moved.  " }),
    ).not.toThrow();
  });
});
