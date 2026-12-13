// 外壳导航的共用约定（MASTER.md 第 6 节）：NavItem 类型、单项渲染分支与底部标签栏。
// 不用 react-router 的 Link——外壳因此不需要 router 上下文，可以在任何容器里直接渲染；
// 无 to 的项渲染成禁用 span（目标页面尚未实现），当前项加 aria-current="page"，
// 选中态颜色由各外壳通过 className 传入（统一用 text-primary）。
import type { IconComponent } from "./icons";

export type NavItem = {
  /** 与外壳 activeKey 匹配的标识，决定哪一项是当前项。 */
  key: string;
  label: string;
  icon: IconComponent;
  /** 目标路由；没有就渲染为禁用项。 */
  to?: string;
};

/**
 * 单项渲染分支：有 to 渲染 <a>，否则渲染禁用 span；当前项标 aria-current="page"。
 * 折叠成只剩图标时，用 ariaLabel / title 补回文字（如 Operator 侧栏收起）。
 */
export function NavItemControl({
  item,
  active,
  className,
  ariaLabel,
  title,
  children,
}: {
  item: NavItem;
  active: boolean;
  className: string;
  ariaLabel?: string;
  title?: string;
  children: React.ReactNode;
}) {
  const current = active ? { "aria-current": "page" as const } : undefined;
  if (item.to) {
    return (
      <a
        href={item.to}
        {...current}
        aria-label={ariaLabel}
        title={title}
        className={className}
      >
        {children}
      </a>
    );
  }
  return (
    <span
      aria-disabled="true"
      {...current}
      aria-label={ariaLabel}
      title={title}
      className={className}
    >
      {children}
    </span>
  );
}

/**
 * 底部标签栏（Worker 与 Requester 手机版共用骨架，MASTER.md 第 6 节）：
 * 图标在上、文字在下，各项平分宽度（#797：项数随实现进度增减，
 * 用 auto-cols-fr 均分，不再写死列数）；className 用来追加响应式显隐（如 md:hidden）。
 * activeKey 为 null 时一项都不高亮（当前页不在底栏里，如通知页 #1051）。
 */
export function TabBar({
  items,
  activeKey,
  label,
  className = "",
}: {
  items: NavItem[];
  activeKey: string | null;
  label: string;
  className?: string;
}) {
  return (
    <nav
      aria-label={label}
      className={[
        "grid flex-none grid-flow-col auto-cols-fr border-t border-border bg-card pb-[env(safe-area-inset-bottom)]",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {items.map((item) => {
        const active = item.key === activeKey;
        return (
          <NavItemControl
            key={item.key}
            item={item}
            active={active}
            className={[
              "flex min-h-11 min-w-11 cursor-pointer flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-xs",
              active
                ? "font-semibold text-primary"
                : "font-medium text-muted-foreground",
            ].join(" ")}
          >
            <item.icon size={20} />
            <span>{item.label}</span>
          </NavItemControl>
        );
      })}
    </nav>
  );
}
