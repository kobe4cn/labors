// 法务文案模块（#1717）：/privacy 与 /terms 的正文集中在这里，页面代码只
// 负责渲染——以后律师定稿只改本目录的文件，不动页面。
// 长正文刻意不放进 app/i18n 字典：terms.test.ts 会扫 zh-CN 字典查英文术语、
// index.test.ts 要求 en 不含全角标点，律师文本容易踩到；app/legal 不在那
// 些扫描范围内。
// status: "draft" 表示「待律师定稿」：页面顶部显示标记，scripts/check-legal-final.ts
// 在仍有 draft 时以非 0 退出（上线切换清单 #1430 的门槛）。
import type { Lang } from "../i18n";
import privacyEn from "./privacy.en";
import privacyZhCn from "./privacy.zh-CN";
import termsEn from "./terms.en";
import termsZhCn from "./terms.zh-CN";

export type LegalDocStatus = "draft" | "final";

export type LegalDoc = {
  status: LegalDocStatus;
  title: string;
  updated: string;
  sections: { heading: string; paragraphs: string[] }[];
};

export type LegalKind = "privacy" | "terms";

// 文案名 `${kind}.${lang}`：draftLegalDocs / check-legal-final 的输出与
// 上线切换清单用这个名字指认是哪一份文案。
const DOCS: Record<`${LegalKind}.${Lang}`, LegalDoc> = {
  "privacy.en": privacyEn,
  "privacy.zh-CN": privacyZhCn,
  "terms.en": termsEn,
  "terms.zh-CN": termsZhCn,
};

/** 指定语言的一份法务文案；两种支持语言各有文件，查不到类型上不成立。 */
export function legalDoc(kind: LegalKind, lang: Lang): LegalDoc {
  return DOCS[`${kind}.${lang}`];
}

/**
 * draft 判定的纯函数（legal.test.ts 用临时把某份换成 final 的输入测它，
 * 不依赖真实文件的内容）；返回按字典序排序的 draft 文案名。
 */
export function draftDocNames(
  docs: Readonly<Record<string, LegalDoc>>,
): string[] {
  return Object.keys(docs)
    .filter((name) => docs[name].status === "draft")
    .sort();
}

/** 仍为 draft 的文案名（如 privacy.en），按字典序。 */
export function draftLegalDocs(): string[] {
  return draftDocNames(DOCS);
}
