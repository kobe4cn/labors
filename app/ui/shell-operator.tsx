// Operator 应用外壳（MASTER.md 第 6 节，PC）：左侧 240px 侧栏可折叠到 64px 只显示图标，
// 顶栏显示当前 Operator 名字与权限标签。权限只是展示传入的文字，判断不在这层（红线）。
// 外壳不 import 字典，文案与 aria-label 由页面传入。
import { useState } from "react";

import { BRAND_INITIAL } from "./brand";
import { Menu, User } from "./icons";
import { NavItemControl, type NavItem } from "./nav";

export function OperatorShell({
  nav,
  activeKey,
  operatorName,
  permissionLabel,
  collapseLabel,
  expandLabel,
  navLabel,
  badgeLabel,
  collapsed = false,
  children,
}: {
  nav: NavItem[];
  activeKey: string;
  operatorName: string;
  /** 权限标签文字（普通 / 财务），只展示。 */
  permissionLabel: string;
  collapseLabel: string;
  expandLabel: string;
  navLabel: string;
  /** 品牌旁的小标签文字（由页面从字典取），不传则不渲染。 */
  badgeLabel?: string;
  /** 折叠初值；之后由组件内部状态控制。 */
  collapsed?: boolean;
  children: React.ReactNode;
}) {
  const [isCollapsed, setIsCollapsed] = useState(collapsed);

  return (
    <div className="flex h-full bg-background text-foreground">
      <aside
        className={[
          "flex flex-none flex-col border-r border-border bg-card py-4",
          isCollapsed ? "w-16" : "w-60",
        ].join(" ")}
      >
        <div
          className={[
            "flex items-center gap-2 pb-5",
            isCollapsed ? "justify-center px-2" : "px-4",
          ].join(" ")}
        >
          <span className="flex h-7 w-7 flex-none items-center justify-center rounded-control bg-primary text-sm font-bold text-on-primary">
            {BRAND_INITIAL}
          </span>
          {!isCollapsed && (
            <>
              <span className="text-lg font-bold">Labors</span>
              {badgeLabel !== undefined && (
                <span className="rounded-sm bg-muted px-1.5 py-0.5 text-xs font-semibold text-muted-foreground">
                  {badgeLabel}
                </span>
              )}
            </>
          )}
        </div>
        <nav
          aria-label={navLabel}
          className="flex flex-col gap-2 px-2"
        >
          {nav.map((item) => {
            const active = item.key === activeKey;
            return (
              <NavItemControl
                key={item.key}
                item={item}
                active={active}
                // 折叠时只剩图标，文字转为 aria-label + title 补回。
                ariaLabel={isCollapsed ? item.label : undefined}
                title={isCollapsed ? item.label : undefined}
                className={[
                  "flex min-h-11 cursor-pointer items-center gap-2.5 rounded-control px-2.5 text-sm font-medium",
                  isCollapsed ? "justify-center" : "",
                  active
                    ? "bg-info-soft font-semibold text-primary"
                    : "text-muted-foreground",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                <item.icon size={20} />
                {!isCollapsed && (
                  <span className="truncate">{item.label}</span>
                )}
              </NavItemControl>
            );
          })}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 flex-none items-center gap-3 border-b border-border bg-card px-4 md:px-6">
          <button
            type="button"
            onClick={() => setIsCollapsed((value) => !value)}
            aria-label={isCollapsed ? expandLabel : collapseLabel}
            aria-expanded={!isCollapsed}
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-control text-muted-foreground hover:bg-muted"
          >
            <Menu size={20} />
          </button>
          <div className="ml-auto flex items-center gap-2 text-sm">
            <User size={20} className="text-muted-foreground" />
            <span className="font-medium">{operatorName}</span>
            <span className="rounded-control bg-muted px-2 py-0.5 text-xs font-semibold text-muted-foreground">
              {permissionLabel}
            </span>
          </div>
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
          {children}
        </main>
      </div>
    </div>
  );
}
