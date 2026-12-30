// VariationNoteText（#809 拆 3/3）：Variation 说明的共用展示（Worker 的
// Assignment 详情、Requester 的 Job 详情两页共用）。有英文版本（noteEn）
// 时以英文为准——主文字显示英文版本并标注「以英文版本为准」，原文（含按
// 阅读者语言的译文）收进「原文」展开区，界面上始终可以查看原文；没有英文
// 版本（原文是英文 / 本功能上线前的旧数据）照旧用 TranslatedText（原文 +
// 译文）。根节点是块级元素（TranslatedText 含块级元素和 <details>），
// 调用方不要再套 <p>。
import { t, type Lang } from "../i18n";
import { TranslatedText } from "./translated-text";

export function VariationNoteText({
  lang,
  original,
  noteEn,
  translated,
}: {
  lang: Lang;
  /** 说明原文。 */
  original: string;
  /** 英文版本；只在原文不是 en 时才有（loader 序列化后缺省即没有）。 */
  noteEn?: string;
  /** 原文按阅读者语言的译文；阅读者是 en 且有 noteEn 时 loader 不翻，
   *  免得英文出现两遍。 */
  translated?: string;
}) {
  if (noteEn === undefined) {
    return (
      <div className="text-sm">
        <TranslatedText
          lang={lang}
          original={original}
          translated={translated}
        />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="whitespace-pre-line">{noteEn}</p>
      <p className="text-xs text-muted-foreground">
        {t(lang, "common.translation.englishBinding")}
      </p>
      <details>
        {/* 「原文」summary 同 translated-text.tsx 的「查看原文」：留 min-h-11
            + py-3 才有 ≥ 44px 触控（text-xs 行高 16px，只加 py-3 不够，#3563）。 */}
        <summary className="min-h-11 cursor-pointer py-3 text-xs text-muted-foreground underline">
          {t(lang, "common.translation.original")}
        </summary>
        <TranslatedText
          lang={lang}
          original={original}
          translated={translated}
        />
      </details>
    </div>
  );
}
