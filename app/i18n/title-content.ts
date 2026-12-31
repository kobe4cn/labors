// Job 标题的原文语言识别（#3677，#3648 拆 2）：jobs.title 是 text、没有
// 语言列（#28 的代拍板），此前展示时沿用描述的语言（description.lang）——
// 标题英文、描述中文的单，中文 Worker 看到的英文标题也挂机翻标记。展示
// 时按标题内容单独识别，不改表结构（可撤回）。
import type { LocalizedText } from "../core/ports";
import { resolveStoredLang } from "./index";
import { detectContentLang } from "./content-lang";

/**
 * 拼 Job 标题的 LocalizedText：语言按标题内容识别（阈值同
 * detectContentLang）；识别不出（纯数字、太短等）回落描述的语言——旧
 * 数据同样能修好。descriptionLang 是存储值，用 resolveStoredLang 归一
 * （zh-TW 视为 zh-CN，脏值按 en 兜底）。
 */
export function titleContent(
  title: string,
  descriptionLang: string,
): LocalizedText {
  return {
    text: title,
    lang: detectContentLang(title, resolveStoredLang(descriptionLang)),
  };
}
