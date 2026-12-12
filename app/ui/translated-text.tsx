// TranslatedText（#806，#28 拆）：用户内容译文的共用展示——有译文时显示
// 译文、标「机器翻译」，原文收进 <details>（summary「查看原文」：用户内容
// 保存原文，界面上始终可以查看原文）；没有译文（同语言 / 没配翻译服务 /
// 翻译失败，见 createContentTranslator）时只显示原文。标记与 summary 的
// 文案走字典；正文只经 JSX 文本节点渲染（React 默认转义），换行靠
// whitespace-pre-line 保留（与聊天气泡一致）。根节点用块级元素（p / div），
// 调用方的气泡容器不要再套 <p>（p 里放不进 details，SSR 输出会被浏览器
// 解析器拆开、水合报错）。
import { t, type Lang } from "../i18n";

export function TranslatedText({
  lang,
  original,
  translated,
}: {
  lang: Lang;
  original: string;
  /** 译文；loader 序列化后没有译文的字段会消失，按可选处理（空串同）。 */
  translated?: string;
}) {
  // 空串按没有译文处理：不显示只有标记没有正文的「译文」。
  if (!translated) {
    return <p className="whitespace-pre-line">{original}</p>;
  }
  return (
    <div className="flex flex-col gap-1">
      <p className="whitespace-pre-line">{translated}</p>
      <span className="text-xs text-muted-foreground">
        {t(lang, "common.translation.machineTranslated")}
      </span>
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground underline">
          {t(lang, "common.translation.showOriginal")}
        </summary>
        <p className="mt-1 whitespace-pre-line">{original}</p>
      </details>
    </div>
  );
}
