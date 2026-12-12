// 通知铃铛（#836，站内通知 5a）：顶栏的通知图标链接 + 未读数角标。只是
// 展示组件：to 与 label（已含未读数的完整 aria-label 文案，由调用方用 t()
// 拼好）传入，组件不 import 字典（#574）；「99+」不含字母可直写。图标按钮
// 的样式照 dev.ui 顶栏的 ICON_BUTTON_CLASS（h-11 w-11，语义 token）；链接带
// relative 作角标 absolute 的定位容器。
import { Link } from "react-router";

import { Bell } from "./icons";

export function NotificationBell({
  to,
  unreadCount,
  label,
}: {
  /** 链接目的地（Worker 布局传 /worker/notifications）。 */
  to: string;
  /** 未读数：<=0 不渲染角标，>99 显示 99+。 */
  unreadCount: number;
  /** 链接的 aria-label：没未读时是「通知」，有未读时带未读数。 */
  label: string;
}) {
  return (
    <Link
      to={to}
      aria-label={label}
      className="relative flex h-11 w-11 items-center justify-center rounded-control text-muted-foreground hover:bg-muted"
    >
      <Bell size={20} />
      {unreadCount > 0 ? (
        // 角标对读屏隐藏：未读数已在链接的 aria-label 里，不要念两遍。
        <span
          aria-hidden="true"
          className="absolute right-0.5 top-0.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 text-xs font-semibold tabular-nums text-on-primary"
        >
          {unreadCount > 99 ? "99+" : unreadCount}
        </span>
      ) : null}
    </Link>
  );
}
