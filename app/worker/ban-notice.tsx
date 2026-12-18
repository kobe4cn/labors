// 「已被平台暂停接单」提示（#2009）：被 Ban 期间 Worker 在「我的」页
// 顶部看到；接单列表（#2010）复用同一组件，所以 props 不依赖任何页面
// 的私有类型。ban 为 null（没 Ban / 已解除 / 已到期）时返回 null——
// 是否被 Ban 的判定在 loader（走命令层 myActiveBan，按 marketplace 的
// clock），组件只负责展示。operatorId / bannedAt 不进这里：loader 只
// 下发 reason 与 expiresAt（ISO 字符串）。理由是 Operator 写的原文，
// 走 React 文本节点转义渲染，不做 HTML。
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { fillTemplate } from "../i18n/template";
import { Alert } from "../ui/alert";

export type WorkerBanView = {
  reason: string;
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
                date: formatDateTime(new Date(ban.expiresAt), lang),
              })}
        </p>
        <p>
          {fillTemplate(t(lang, "worker.ban.reason"), { reason: ban.reason })}
        </p>
        <p>{t(lang, "worker.ban.body")}</p>
      </Alert>
    </div>
  );
}
