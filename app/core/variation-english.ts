// Variation 说明的英文版本（#931，规则定于 #809 决定 A）：说明原文
// 不是英文时必须带英文译文（noteEn）才能提出，译文存进 Assignment
// 的 variations[]，是有约束力的版本。这里按原文语言决定要不要调用
// 翻译，并把「拿不到译文」统一成失败结果；拒绝（写入 core 命令
// proposeVariation）见 variation-rejected.ts 的 englishVersionUnavailable。
import type { LocalizedText } from "./ports";
import type { TranslateContent } from "./translation";

/**
 * 解析 Variation 说明的英文译文（#931），给 Worker 路由在调
 * proposeVariation 之前用：
 * - 原文是 en：不需要译文，不调用 translate，返回 { ok: true }（没有
 *   noteEn 键——英文原文自己就是有约束力的版本）。
 * - 原文不是 en：调用 translate(content, "en")。trim 后非空的译文返回
 *   { ok: true, noteEn }；undefined（TranslateContent 的失败语义：翻译
 *   失败——超时、超额、Key 无效——和同语言；缺 Key 不在其中，组装时就
 *   抛错，见 translation.ts）、空串、纯白都算拿不到译文，
 *   返回 { ok: false }，调用方应拒绝提交而不是降级存原文。
 *
 * 注意要先判断 lang !== "en" 再调 translate：TranslateContent 对「同
 * 语言」和「失败」都返回 undefined，分不出来（见 translation.ts）。
 */
export async function resolveVariationNoteEn(
  note: LocalizedText,
  translate: TranslateContent,
): Promise<{ ok: true; noteEn?: string } | { ok: false }> {
  if (note.lang === "en") {
    return { ok: true };
  }
  let translated: string | undefined;
  try {
    translated = await translate(note, "en");
  } catch {
    // createContentTranslator 不往外抛，这里兜住直接注入的 TranslateContent
    // 实现，语义与「拿不到译文」一致。
    return { ok: false };
  }
  if (typeof translated !== "string") {
    return { ok: false };
  }
  const noteEn = translated.trim();
  if (noteEn === "") {
    return { ok: false };
  }
  return { ok: true, noteEn };
}
