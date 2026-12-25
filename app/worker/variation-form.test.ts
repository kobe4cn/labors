// variation-form（#399）的解析契约：Worker 提出 Variation 的金额 +
// 说明。金额复用发布页的 parsePrice（同一判定、同一上限
// MAX_JOB_PRICE_CENTS），说明走自由文本规则 parseFreeText（TAB/LF/CR
// 保留），与 Core 的 validateVariationInput 同一口径：多行说明能保存，
// 其余控制字符在表单层就挡住，不会到 Core 抛错变 500。
// 金额按 app/test/malicious-inputs.ts 的类别逐类测（每类一个 it.each，
// #119 的约定）；说明是自由文本：斜杠 / 协议 / 非 ASCII 近形字符照常
// 放行（#227 自由文本）。失败结果只有固定错误码、不带提交值（断言
// toEqual 整个返回形状，多一个键都会红）。
import { describe, expect, it } from "vitest";

import { MAX_VARIATION_NOTE_LENGTH } from "../core/variation";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { parseVariationForm } from "./variation-form";

function jpgFile(name = "evil.jpg"): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: "image/jpeg" });
}

function variationForm(
  amount: string,
  note = "Extra parts required.",
): FormData {
  const fd = new FormData();
  fd.append("intent", "proposeVariation");
  fd.append("variationAmount", amount);
  fd.append("variationNote", note);
  return fd;
}

describe("parseVariationForm：合法输入与边界", () => {
  it("ok：金额换整数分、说明 trim 后按内容识别语言包成 LocalizedText（验收标准 2）", () => {
    const result = parseVariationForm(
      variationForm(" 50.50 ", "  Needs a new tap. "),
      "zh-CN",
    );

    expect(result).toEqual({
      ok: true,
      amount: 5050,
      // 英文说明按内容记 en，不随界面语言（UAT4 X1，#2806）。
      note: { text: "Needs a new tap.", lang: "en" },
    });
  });

  it("中文说明在英文界面下记 zh-CN（验收标准 2）", () => {
    const result = parseVariationForm(
      variationForm("50", "需要换一个新水龙头"),
      "en",
    );

    expect(result).toEqual({
      ok: true,
      amount: 5000,
      note: { text: "需要换一个新水龙头", lang: "zh-CN" },
    });
  });

  it("ok：多行说明的换行与缩进原样保留（说明框是多行输入框）", () => {
    const result = parseVariationForm(
      variationForm("50", "Replace tap.\r\n\tAlso a new washer."),
      "en",
    );

    expect(result).toEqual({
      ok: true,
      amount: 5000,
      note: { text: "Replace tap.\r\n\tAlso a new washer.", lang: "en" },
    });
  });

  it("ok：金额恰好等于上限（与 Core 的 MAX_JOB_PRICE_CENTS 同界）", () => {
    const result = parseVariationForm(
      variationForm("1000000", "Upper bound."),
      "en",
    );

    expect(result).toEqual({
      ok: true,
      amount: 100_000_000,
      note: { text: "Upper bound.", lang: "en" },
    });
  });

  it("ok：说明恰好 1000 字（上限含）；纯中文说明在英文界面下按内容记 zh-CN", () => {
    const note = "需".repeat(MAX_VARIATION_NOTE_LENGTH);
    const result = parseVariationForm(variationForm("50", note), "en");

    expect(result).toEqual({
      ok: true,
      amount: 5000,
      note: { text: note, lang: "zh-CN" },
    });
  });

  it("说明 1001 字：tooLong", () => {
    const result = parseVariationForm(
      variationForm("50", "a".repeat(MAX_VARIATION_NOTE_LENGTH + 1)),
      "en",
    );

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationNote: "tooLong" },
    });
  });

  it("金额 0：priceNotPositive（不是 invalidPrice）", () => {
    const result = parseVariationForm(variationForm("0"), "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationAmount: "priceNotPositive" },
    });
  });

  it("金额超过上限（1000000.01）：priceTooHigh", () => {
    const result = parseVariationForm(variationForm("1000000.01"), "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationAmount: "priceTooHigh" },
    });
  });

  it.each(["abc", "-5", "50.005", "5 0"])("金额 %s：invalidPrice", (value) => {
    const result = parseVariationForm(variationForm(value), "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationAmount: "invalidPrice" },
    });
  });
});

describe("parseVariationForm：金额 × 恶意输入用例集", () => {
  it.each(controlChars)("$label：invalidPrice", ({ value }) => {
    const result = parseVariationForm(variationForm(value), "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationAmount: "invalidPrice" },
    });
  });

  it.each(emptyAndLong)("$label：invalidPrice", ({ value }) => {
    const result = parseVariationForm(variationForm(value), "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationAmount: "invalidPrice" },
    });
  });

  it.each(nonAsciiLookalikes)("$label：invalidPrice", ({ value }) => {
    const result = parseVariationForm(variationForm(value), "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationAmount: "invalidPrice" },
    });
  });

  // 全角数字 / 全角小数点：金额正则只认 ASCII，必须挡（#170）。
  it.each(fullWidthDigits)("$label：invalidPrice", ({ value }) => {
    const result = parseVariationForm(variationForm(value), "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationAmount: "invalidPrice" },
    });
  });

  // FormData 里能出现的非字符串只有 File（append 对数字等会强转成字符
  // 串，Symbol 直接抛 TypeError）：用 File 代表这一类，覆盖「金额字段是
  // 文件」的篡改请求体。字段整个缺失（form.get → null）同样 invalidPrice。
  it.each(nonStrings)("$label（经 FormData 落成 File）：invalidPrice", () => {
    const fd = variationForm("50");
    fd.set("variationAmount", jpgFile());
    const result = parseVariationForm(fd, "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationAmount: "invalidPrice" },
    });
  });

  it("金额字段缺失：invalidPrice", () => {
    const fd = variationForm("50");
    fd.delete("variationAmount");
    const result = parseVariationForm(fd, "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationAmount: "invalidPrice" },
    });
  });
});

describe("parseVariationForm：说明 × 恶意输入用例集", () => {
  // 只剩空白控制字符（TAB/LF/CR/VT/FF）trim 后为空 → required；含
  // TAB/LF/CR 之外的 C0 或 DEL → invalidCharacters；TAB/LF/CR 夹在文本
  // 中间是合法输入（见下面「多行说明」）。分区同 evidence-form.test.ts。
  const NOTE_FORBIDDEN_CHAR = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  it.each(
    controlChars.filter(
      ({ value }) => value.trim() === "" || NOTE_FORBIDDEN_CHAR.test(value),
    ),
  )("$label：说明字段错误（required 或 invalidCharacters）", ({
    value,
  }) => {
    const result = parseVariationForm(variationForm("50", value), "en");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.fieldErrors)).toEqual(["variationNote"]);
      expect(["required", "invalidCharacters"]).toContain(
        result.fieldErrors.variationNote,
      );
    }
  });

  it.each(emptyAndLong)("$label：说明字段错误（required 或 tooLong）", ({
    value,
  }) => {
    const result = parseVariationForm(variationForm("50", value), "en");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.fieldErrors)).toEqual(["variationNote"]);
      expect(["required", "tooLong"]).toContain(
        result.fieldErrors.variationNote,
      );
    }
  });

  // FormData 里能出现的非字符串只有 File：说明字段是文件 → 按空说明
  // 处理（required），与 evidence-form 同一约定。
  it.each(nonStrings)("$label（经 FormData 落成 File）：required", () => {
    const fd = variationForm("50");
    fd.set("variationNote", jpgFile());
    const result = parseVariationForm(fd, "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationNote: "required" },
    });
  });

  it("说明字段缺失：required", () => {
    const fd = variationForm("50");
    fd.delete("variationNote");
    const result = parseVariationForm(fd, "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: { variationNote: "required" },
    });
  });

  // 斜杠 / 协议 / 非 ASCII 近形字符是合法的单行文本（#227 非 ASCII
  // 放行，说明不是路径 / 号码字段）：照常提交，原文保留。原文语言按
  // 内容识别（UAT4 X1，#2806）：纯符号（没有汉字也没有拉丁字母）回落
  // 界面语言 zh-CN；带 ASCII 字母的（https、javascript、evil）判 en，
  // 全角近形字符不计入。
  it.each(
    [...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes].filter(
      ({ value }) => !/[A-Za-z]/.test(value),
    ),
  )("$label：说明照常放行，纯符号回落界面语言", ({ value }) => {
    const result = parseVariationForm(variationForm("50", value), "zh-CN");

    expect(result).toEqual({
      ok: true,
      amount: 5000,
      note: { text: value, lang: "zh-CN" },
    });
  });

  it.each(
    [...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes].filter(
      ({ value }) => /[A-Za-z]/.test(value),
    ),
  )("$label：说明照常放行，带 ASCII 字母判 en", ({ value }) => {
    const result = parseVariationForm(variationForm("50", value), "zh-CN");

    expect(result).toEqual({
      ok: true,
      amount: 5000,
      note: { text: value, lang: "en" },
    });
  });

  it("金额与说明同时非法：两个字段错误一起返回", () => {
    const result = parseVariationForm(variationForm("abc", "   "), "en");

    expect(result).toEqual({
      ok: false,
      fieldErrors: {
        variationAmount: "invalidPrice",
        variationNote: "required",
      },
    });
  });
});
