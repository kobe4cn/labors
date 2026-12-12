// 两个通知页（/requester/notifications、/worker/notifications）共用的
// 列表组件（#654，站内通知 4b）：页头（标题 + 未读数）+ 第一页通知。
// 每条通知是一个提交到本页 action 的 Form（hidden id）：点它先标记已读
// 再跳转（跳哪由服务端按事件算）。未读条目有视觉区分（primary 左边框
// + 加粗 + 圆点），并带 data-unread 属性方便断言；文案与时间都是服务端
// 算好的字符串，组件只负责摆。样式只用 app/ui 基础组件与语义 token
// （MASTER.md），可点元素 ≥ 44px、整行可点。
import { Form } from "react-router";

import { t, type Lang } from "../i18n";
import { Bell } from "../ui/icons";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { PageHeader } from "../ui/page-header";

/** 与 notifications-page.server 的 NotificationRow 同形（loader 序列化后）。 */
export interface NotificationListRow {
  id: string;
  text: string;
  read: boolean;
  createdAt: string;
}

export function NotificationList({
  lang,
  rows,
  unread,
}: {
  lang: Lang;
  rows: NotificationListRow[];
  unread: number;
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
        <ul className="flex flex-col gap-3">
          {rows.map((row) => (
            <li key={row.id}>
              <Form method="post">
                <input type="hidden" name="id" value={row.id} />
                {/* 整条通知是提交按钮（min-h-11 ≥ 44px）；未读的用
                    primary 左边框 + 加粗 + 圆点区分，不只靠颜色。 */}
                <button
                  type="submit"
                  data-unread={row.read ? undefined : true}
                  className={`flex min-h-11 w-full cursor-pointer items-start justify-between gap-3 rounded-card border bg-card p-4 text-left transition-colors hover:border-primary ${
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
                  <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
                    {row.createdAt}
                  </span>
                </button>
              </Form>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
