// 两个通知页（/requester/notifications、/worker/notifications）共用的
// 列表组件（#654，站内通知 4b；#655 翻页）：页头（标题 + 未读数）+
// 一页通知 + 「更早的通知」链接。
// 每条通知是一个提交到本页 action 的 Form（hidden id）：点它先标记已读
// 再跳转（跳哪由服务端按事件算）。未读条目有视觉区分（primary 左边框
// + 加粗 + 圆点），并带 data-unread 属性方便断言；文案与时间都是服务端
// 算好的字符串，组件只负责摆。样式只用 app/ui 基础组件与语义 token
// （MASTER.md），可点元素 ≥ 44px、整行可点。
import { Form, Link } from "react-router";

import { t, type Lang } from "../i18n";
import { Bell } from "../ui/icons";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { PageHeader } from "../ui/page-header";
import { MachineTranslatedMark } from "../ui/translated-text";

/** 与 notifications-page.server 的 NotificationRow 同形（loader 序列化后）。 */
export interface NotificationListRow {
  id: string;
  text: string;
  /** 正文插的是机器译文时 loader 下发的未截断原始理由（#3536）。 */
  original?: string;
  read: boolean;
  createdAt: string;
}

export function NotificationList({
  lang,
  rows,
  unread,
  olderHref,
  before,
}: {
  lang: Lang;
  rows: NotificationListRow[];
  unread: number;
  /** 还有更早的通知时的下一页地址（loader 算好），没有时为 null。 */
  olderHref: string | null;
  /**
   * 当前页的翻页游标（loader 校验后的 ?before= 值，第一页为 null）：
   * 放进每条通知的 Form，点没有目标页的通知落回本页时保留它（#994）。
   */
  before?: string | null;
}) {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "common.ui.notifications")}
        description={t(lang, "notifications.unread")
          .split("{count}")
          .join(String(unread))}
      />
      {rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Bell className="size-6" />}
            title={t(lang, "notifications.empty.title")}
            description={t(lang, "notifications.empty.description")}
          />
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          <ul className="flex flex-col gap-3">
            {rows.map((row) => (
              <li key={row.id}>
                <Form method="post">
                  <input type="hidden" name="id" value={row.id} />
                  {/* 翻页中多带当前游标：action 落回本页时保留 ?before=
                      （#994）。值来自 loader 校验后的 URL，不是自由输入。 */}
                  {before !== null && before !== undefined ? (
                    <input type="hidden" name="before" value={before} />
                  ) : null}
                  {/* 整条通知是提交按钮（min-h-11 ≥ 44px）；未读的用
                      primary 左边框 + 加粗 + 圆点区分，不只靠颜色。
                      手机上纵向排列，时间放到文案下方，长文案才能用满
                      卡片宽度（#1470）；sm: 起恢复左右两栏。 */}
                  <button
                    type="submit"
                    data-unread={row.read ? undefined : true}
                    className={`flex min-h-11 w-full cursor-pointer flex-col items-start gap-3 rounded-card border bg-card p-4 text-left transition-colors hover:border-primary sm:flex-row sm:justify-between ${
                      row.read
                        ? "border-border text-muted-foreground"
                        : "border-border border-l-4 border-l-primary font-medium text-foreground"
                    }`}
                  >
                    <span className="flex min-w-0 items-start gap-2">
                      {!row.read ? (
                        <span
                          aria-hidden="true"
                          className="mt-1 size-2 shrink-0 rounded-full bg-primary"
                        />
                      ) : null}
                      <span className="min-w-0">{row.text}</span>
                    </span>
                    {/* 手机上时间与文案左对齐（未读前有圆点，缩进
                        pl-4；已读没有圆点，不缩进），sm: 起回到右列。 */}
                    <span
                      className={`text-sm tabular-nums text-muted-foreground sm:shrink-0${
                        row.read ? "" : " pl-4 sm:pl-0"
                      }`}
                    >
                      {row.createdAt}
                    </span>
                  </button>
                </Form>
                {/* 机翻标记与「查看原文」展开区只属于用了译文的条目
                    （#3536）：不能放进上面的 <button>（可点元素里嵌
                    details）也不能放进 <p>（p 里放不进 details，SSR 输出
                    会被解析器拆开、水合报错），放条目层级。同语言的行
                    （loader 不下发 original）DOM 与原来完全一致。summary
                    留 min-h-11（≥ 44px 触控），写法照 translated-text.tsx；
                    展开区不用 min-w-0（notificationTexts 测试 helper 靠
                    它抓正文，别让它抓到别的节点）。 */}
                {row.original !== undefined ? (
                  <>
                    <MachineTranslatedMark lang={lang} />
                    <details>
                      <summary className="min-h-11 cursor-pointer py-3 text-xs text-muted-foreground underline">
                        {t(lang, "common.translation.showOriginal")}
                      </summary>
                      <p className="mt-1 whitespace-pre-line">
                        {row.original}
                      </p>
                    </details>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      )}
      {/* 「更早的通知」在空状态（整页坏行，#846）下也要渲染：olderHref
          由 nextCursor 生成，与 rows 是否为空无关。间距交给外层容器的
          gap。 */}
      {olderHref !== null ? (
        /* 翻页游标只在 URL 里；链接与整行按钮同宽（MD 的 44px 高）。 */
        <Button as="link" variant="secondary" to={olderHref}>
          {t(lang, "notifications.ui.older")}
        </Button>
      ) : null}
    </div>
  );
}
