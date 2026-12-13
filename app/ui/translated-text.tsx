// TranslatedText（#806，#28 拆）：用户内容译文的共用展示——有译文时显示
// 译文、标「机器翻译」，原文收进 <details>（summary「查看原文」：用户内容
// 保存原文，界面上始终可以查看原文）；没有译文（同语言 / 没配翻译服务 /
// 翻译失败，见 createContentTranslator）时只显示原文。标记与 summary 的
// 文案走字典；正文只经 JSX 文本节点渲染（React 默认转义），换行靠
// whitespace-pre-line 保留（与聊天气泡一致）。根节点用块级元素（p / div），
// 调用方的气泡容器不要再套 <p>（p 里放不进 details，SSR 输出会被浏览器
// 解析器拆开、水合报错）。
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
  originalTitle,
}: {
  lang: Lang;
  original: string;
  /** 译文；loader 序列化后没有译文的字段会消失，按可选处理（空串同）。 */
  translated?: string;
  /** 原标题（#807）：标题位只放译文纯文本（本组件根节点是块级元素，
   *  进不了 h1/h2），原标题收进这里的 <details>；调用方只在标题有
   *  译文时才传。 */
  originalTitle?: string;
}) {
  // 空串按没有译文处理：不显示只有标记没有正文的「译文」。标题有译文
  //（传了 originalTitle）时同样进这一分支——主文字回落描述原文（描述
  // 翻译失败、标题成功的组合），标记照旧显示（标题是机器翻译）。
  if (!translated && !originalTitle) {
    return <p className="whitespace-pre-line">{original}</p>;
  }
  return (
    <div className="flex flex-col gap-1">
      <p className="whitespace-pre-line">{translated ?? original}</p>
      <MachineTranslatedMark lang={lang} />
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground underline">
          {t(lang, "common.translation.showOriginal")}
        </summary>
        {originalTitle !== undefined && (
          <p className="mt-1 whitespace-pre-line font-bold">{originalTitle}</p>
        )}
        <p className="mt-1 whitespace-pre-line">{original}</p>
      </details>
    </div>
  );
}
