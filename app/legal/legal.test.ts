// 法务文案的结构测试（#1717）：en 与 zh-CN 的结构一致（同样数量的小节、
// 同样的 status），标题与段落非空；隐私政策含 Privacy Act 2020 要告知的
// 手机号、定位、照片、银行账号四个小节。律师定稿只改文案文件，这里锁住
// 的是「两语言结构不能漂移」——哪份改了小节数量或只改了一边，测试变红。
import { describe, expect, it } from "vitest";

import privacyEn from "./privacy.en";
import privacyZhCn from "./privacy.zh-CN";
import termsEn from "./terms.en";
import termsZhCn from "./terms.zh-CN";
import { draftDocNames, draftLegalDocs, legalDoc, type LegalDoc } from "./index";
import { findTermHits } from "../i18n/terms";

// 当前四份文案都是占位草稿（#1717）：页面要显示「待律师定稿」标记、
// check-legal-final 要非 0 退出。律师定稿把某份改成 final 时，这里的断言
// 随内容一起更新。
const ALL_DOC_NAMES = ["privacy.en", "privacy.zh-CN", "terms.en", "terms.zh-CN"];

const KIND_PAIRS: { kind: "privacy" | "terms"; en: LegalDoc; zhCn: LegalDoc }[] = [
  { kind: "privacy", en: privacyEn, zhCn: privacyZhCn },
  { kind: "terms", en: termsEn, zhCn: termsZhCn },
];

describe("法务文案结构", () => {
  it.each(KIND_PAIRS)("$kind：en 与 zh-CN 小节数量、status、标题非空一致", ({ kind, en, zhCn }) => {
    expect(zhCn.sections.length, `${kind} 两语言小节数量不同`).toBe(en.sections.length);
    expect(zhCn.status).toBe(en.status);
    for (const doc of [en, zhCn]) {
      expect(doc.status).toBe("draft");
      expect(doc.title).toMatch(/\S/);
      expect(doc.updated).toMatch(/\S/);
      for (const section of doc.sections) {
        expect(section.heading).toMatch(/\S/);
        expect(section.paragraphs.length).toBeGreaterThan(0);
        for (const paragraph of section.paragraphs) {
          expect(paragraph).toMatch(/\S/);
        }
      }
    }
  });

  it.each(KIND_PAIRS)("$kind：每个小节两语言一一对应（顺序与段落布局一致）", ({ kind, en, zhCn }) => {
    en.sections.forEach((section, i) => {
      expect(zhCn.sections[i].paragraphs.length, `${kind} 第 ${i} 小节段落数不同`).toBe(
        section.paragraphs.length,
      );
    });
  });

  it("legalDoc 按 kind + lang 取到对应文案", () => {
    expect(legalDoc("privacy", "en")).toBe(privacyEn);
    expect(legalDoc("privacy", "zh-CN")).toBe(privacyZhCn);
    expect(legalDoc("terms", "en")).toBe(termsEn);
    expect(legalDoc("terms", "zh-CN")).toBe(termsZhCn);
  });
});

describe("隐私政策覆盖 Privacy Act 2020 要告知的个人信息", () => {
  // 按小节标题断言：少了对应小节（或标题改得认不出）就变红。
  it.each([
    { lang: "en" as const, doc: privacyEn, keywords: ["Mobile number", "Location", "Photos", "Bank account"] },
    { lang: "zh-CN" as const, doc: privacyZhCn, keywords: ["手机号", "定位", "照片", "银行账号"] },
  ])("$lang：小节标题含手机号、定位、照片、银行账号", ({ lang, doc, keywords }) => {
    for (const keyword of keywords) {
      expect(
        doc.sections.some((section) => section.heading.includes(keyword)),
        `${lang} 隐私政策缺少含「${keyword}」的小节`,
      ).toBe(true);
    }
  });
});

// app/legal 不在 app/i18n/terms.test.ts 的扫描范围里：把 zh-CN 文案展开成
// 扁平字典，复用同一套译名表检查（英文常用术语、旧译「争议」等）。
function flattenDoc(name: string, doc: LegalDoc): Record<string, string> {
  const dict: Record<string, string> = { [`${name}.title`]: doc.title };
  doc.sections.forEach((section, i) => {
    dict[`${name}.sections[${i}].heading`] = section.heading;
    section.paragraphs.forEach((paragraph, j) => {
      dict[`${name}.sections[${i}].paragraphs[${j}]`] = paragraph;
    });
  });
  return dict;
}

describe("zh-CN 法务文案遵守译名表", () => {
  it("privacy.zh-CN、terms.zh-CN 不含待译英文术语或禁用旧译", () => {
    const dict = {
      ...flattenDoc("privacy.zh-CN", privacyZhCn),
      ...flattenDoc("terms.zh-CN", termsZhCn),
    };
    expect(findTermHits(dict)).toEqual([]);
  });
});

describe("draftDocNames（draft 判定纯函数）", () => {
  const synth: Record<string, LegalDoc> = {
    "privacy.en": { ...privacyEn, status: "final" },
    "privacy.zh-CN": privacyZhCn,
    "terms.en": { ...termsEn, status: "final" },
    "terms.zh-CN": termsZhCn,
  };

  it("只报 status 为 draft 的文案，按字典序", () => {
    expect(draftDocNames(synth)).toEqual(["privacy.zh-CN", "terms.zh-CN"]);
  });

  it("全部 final 时结果为空", () => {
    const allFinal = Object.fromEntries(
      Object.entries(synth).map(([name, doc]) => [name, { ...doc, status: "final" as const }]),
    );
    expect(draftDocNames(allFinal)).toEqual([]);
  });

  it("全部 draft 时报出全部文案名", () => {
    const allDraft = Object.fromEntries(
      Object.entries(synth).map(([name, doc]) => [name, { ...doc, status: "draft" as const }]),
    );
    expect(draftDocNames(allDraft)).toEqual(ALL_DOC_NAMES.slice().sort());
  });
});

describe("draftLegalDocs 接入真实文案", () => {
  it("当前四份都是 draft，全部被报出", () => {
    expect(draftLegalDocs()).toEqual(ALL_DOC_NAMES.slice().sort());
  });
});
