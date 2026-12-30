// TranslatedText（#806，#28 拆）：用户内容译文的共用展示——有译文时显示
// 译文、标「机器翻译」，原文收进 <details>（summary「查看原文」：用户内容
// 保存原文，界面上始终可以查看原文）；没有译文（同语言 / 没配翻译服务 /
// 翻译失败，见 createContentTranslator）时只显示原文。标记与 summary 的
// 文案走字典；正文只经 JSX 文本节点渲染（React 默认转义），换行靠
// whitespace-pre-line 保留（与聊天气泡一致）。根节点用块级元素（p / div），
// 调用方的气泡容器不要再套 <p>（p 里放不进 details，SSR 输出会被浏览器
// 解析器拆开、水合报错）。「查看原文」summary 留 min-h-11（≥ 44px 触控，#52）。
import { t, type Lang } from "../i18n";

/** 「机器翻译」标记（#929，#28 拆）：TranslatedText 内部使用，标题位等
 *  不方便用整个 TranslatedText 的地方单独复用，保证全站标记样式一致。 */
export function MachineTranslatedMark({ lang }: { lang: Lang }) {
  return (
    <span className="text-xs text-muted-foreground">
      {t(lang, "common.translation.machineTranslated")}
    </span>
  );
}

export function TranslatedText({
  lang,
  original,
  translated,
  originalClassName = "mt-1 whitespace-pre-line",
}: {
  lang: Lang;
  original: string;
  /** 译文；loader 序列化后没有译文的字段会消失，按可选处理（空串同）。 */
  translated?: string;
  /** 展开区里原文 <p> 的类名，默认与原来一致；调用方要视觉上突出原文时
   *  整串传入——Tailwind 按字面量生成类，拼接出来的类不会生效。 */
  originalClassName?: string;
}) {
  // 空串按没有译文处理：不显示只有标记没有正文的「译文」。标记与展开区
  // 只属于本字段（#3373）：这个字段没有译文就只显示原文，不挂别的字段
  //（如标题）的标记——那会让人误以为显示的是机翻结果。
  if (!translated) {
    return <p className="whitespace-pre-line">{original}</p>;
  }
  return (
    <div className="flex flex-col gap-1">
      <p className="whitespace-pre-line">{translated}</p>
      <MachineTranslatedMark lang={lang} />
      <details>
        <summary className="min-h-11 cursor-pointer py-3 text-xs text-muted-foreground underline">
          {t(lang, "common.translation.showOriginal")}
        </summary>
        <p className={originalClassName}>{original}</p>
      </details>
    </div>
  );
}

/** 标题自己的「Show original」展开区（#3373）：标题位只放译文纯文本
 *  （TranslatedText 根节点是块级元素，进不了 h1/h2），原标题不再收进
 *  描述区的 <details>——描述未翻译时那里会只剩标题的标记和展开区，
 *  被误读成描述是机翻。标题有译文时在标题下方单独展开，机翻标记由
 *  调用方放在 heading 里（MachineTranslatedMark）；没有译文（含空串）
 *  返回 null。 */
export function TranslatedTitleOriginal({
  lang,
  translatedTitle,
  original,
}: {
  lang: Lang;
  /** 标题译文；loader 序列化后没有译文的字段会消失，按可选处理（空串同）。 */
  translatedTitle?: string;
  original: string;
}) {
  if (!translatedTitle) {
    return null;
  }
  return (
    <details>
      <summary className="min-h-11 cursor-pointer py-3 text-xs text-muted-foreground underline">
        {t(lang, "common.translation.showOriginal")}
      </summary>
      <p className="mt-1 whitespace-pre-line text-sm">{original}</p>
    </details>
  );
}
