// 「已被平台暂停接单」提示（#2009）：被 Ban 期间 Worker 在「我的」页
// 顶部看到；接单列表（#2010）复用同一组件，所以 props 不依赖任何页面
// 的私有类型。ban 为 null（没 Ban / 已解除 / 已到期）时返回 null——
// 是否被 Ban 的判定在 loader（走命令层 myActiveBan，按 marketplace 的
// clock），组件只负责展示。operatorId / bannedAt 不进这里：loader 只
// 下发 reason 与 expiresAt（ISO 字符串）。理由是 Operator 写的原文，
// 经 TranslatedText 渲染（#3533）：有译文（loader 按阅读者语言机翻）时
// 显示译文、「机器翻译」标记与「查看原文」展开区，没有译文时只显示
// 原文；两种都走 React 文本节点转义渲染，不做 HTML。TranslatedText 的
// 根节点是块级元素，所以标签文字单独一段、理由不能拼进同一个 <p>。
// 到期行按 Operator 定的「最后一天」显示（#2846）：存储是这一天的次日
// NZ 00:00，显示前退 1 毫秒取前一个本地日（与 operator.workers 的到期
// 列同口径），不带时刻；Ban 是否生效仍按存储时刻判定，这里只管展示。
import { t, type Lang } from "../i18n";
import { formatDayKey, localDayKey } from "../i18n/datetime";
import { fillTemplate } from "../i18n/template";
import { Alert } from "../ui/alert";
import { TranslatedText } from "../ui/translated-text";

export type WorkerBanView = {
  reason: string;
  /** 理由译文（#3533）：loader 按阅读者语言机翻；同语言、上游失败时
   *  不设（loader 序列化后没有的字段消失，按可选处理，空串同）。 */
  translatedReason?: string;
  /** ISO 字符串；不设到期（持续到解除）为 null。 */
  expiresAt: string | null;
};

export function WorkerBanNotice({
  lang,
  ban,
}: {
  lang: Lang;
  ban: WorkerBanView | null;
}) {
  if (ban === null) {
    return null;
  }
  return (
    <div id="ban">
      <Alert tone="warning" title={t(lang, "worker.ban.title")}>
        <p>
          {ban.expiresAt === null
            ? t(lang, "worker.ban.untilLifted")
            : fillTemplate(t(lang, "worker.ban.until"), {
                date: formatDayKey(
                  localDayKey(new Date(Date.parse(ban.expiresAt) - 1)),
                  lang,
                ),
              })}
        </p>
        <p>{t(lang, "worker.ban.reason")}</p>
        <TranslatedText
          lang={lang}
          original={ban.reason}
          translated={ban.translatedReason}
          // 展开的原文是 Operator 写的原文，不是给这个 Worker 看的译文：
          // 放进左竖线浅色引用块、字色浅一级（text-muted-foreground 对
          // warning-soft 底约 6.8，仍在 AA 线上；再浅或半透明橙会掉到线
          // 下），说明句另起一段带间距（#3581）——否则中文界面里英文原文
          // 紧挨着「你仍可以登录…」，会被误读成运营理由的一部分。
          originalClassName="mt-1 whitespace-pre-line border-l-2 border-current/30 pl-3 text-muted-foreground"
        />
        {/* 间距加在说明句上：它是 TranslatedText 根节点之后的兄弟元素，
            加进 details 里只会挪动原文与「查看原文」的距离。 */}
        <p className="mt-3">{t(lang, "worker.ban.body")}</p>
      </Alert>
    </div>
  );
}
