// Operator 应用外壳（MASTER.md 第 6 节）：左侧 240px 侧栏可折叠到 64px 只显示图标，
// 顶栏显示当前 Operator 名字与权限标签，右侧可带「退出登录」（传 signOutLabel 才有，
// #1526）。权限只是展示传入的文字，判断不在这层（红线）。
// 窄屏（< 1024px，#813）：侧栏默认不占位，点顶栏 ☰ 以完整 w-60 浮层展开，点导航项
// 或遮罩后收起；显隐全靠 max-lg: 前缀的 CSS 类，不在 JS 里读宽度（SSR 水合一致），
// lg: 下桌面布局与原先完全一样。
// 键盘可达（#1058）：浮层打开时焦点进第一个导航项、Esc 关闭，Esc / 遮罩关闭后
// 焦点还给窄屏 ☰。点导航项是整页跳转，页面重载后不要求焦点回到 ☰。
// 焦点陷阱（#1150）：浮层打开期间主区域整列 inert，Tab / Shift+Tab 由 keydown
// 在导航链接首尾手动循环——inert 挡不住 root 里的语言切换器，只加 inert 做不到
// 「循环」。1280（lg）下窄屏 ☰ 不渲染浮层，桌面布局不受影响。
// 外壳不 import 字典，文案与 aria-label 由页面传入。
import { useEffect, useRef, useState } from "react";

import { BRAND_INITIAL } from "./brand";
import { Button } from "./button";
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
  signOutLabel,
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
  /** 「退出登录」按钮文字（由页面从字典取，#1526），不传则不渲染。 */
  signOutLabel?: string;
  /** 折叠初值；之后由组件内部状态控制。 */
  collapsed?: boolean;
  children: React.ReactNode;
}) {
  const [isCollapsed, setIsCollapsed] = useState(collapsed);
  const [mobileOpen, setMobileOpen] = useState(false);
  // 窄屏 ☰ 与浮层导航的 ref：打开时把焦点移进导航，关闭时还给 ☰。
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  // 只在 mobileOpen 从 true 变 false 时还焦点；首次渲染（false）不抢焦点。
  const wasMobileOpenRef = useRef(false);

  useEffect(() => {
    if (mobileOpen) {
      wasMobileOpenRef.current = true;
      // 焦点进浮层：给第一个导航项。NavItemControl 有 to 才渲染 <a>，
      // 无 to 的项是禁用 span（不可聚焦），querySelector 自然跳过。
      navRef.current?.querySelector<HTMLElement>("a[href]")?.focus();
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          setMobileOpen(false);
          return;
        }
        if (event.key !== "Tab") return;
        // 焦点陷阱（#1150）：焦点在最后一个链接（或不在 nav 内）时 Tab
        // 回到第一个，在第一个链接（或不在 nav 内）时 Shift+Tab 到最后
        // 一个。只有一个链接时首尾是同一个元素，等于停在原地。
        const links = navRef.current?.querySelectorAll<HTMLElement>("a[href]");
        if (!links || links.length === 0) return;
        const first = links[0];
        const last = links[links.length - 1];
        const current = document.activeElement;
        const inNav =
          current !== null &&
          navRef.current?.contains(current) === true &&
          current instanceof HTMLElement;
        const atEdge = event.shiftKey
          ? !inNav || current === first
          : !inNav || current === last;
        if (atEdge) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      };
      document.addEventListener("keydown", onKeyDown);
      return () => document.removeEventListener("keydown", onKeyDown);
    }
    if (wasMobileOpenRef.current) {
      mobileMenuButtonRef.current?.focus();
      wasMobileOpenRef.current = false;
    }
  }, [mobileOpen]);
  // 浮层里的侧栏固定完整展开（w-60 带文字），不受桌面折叠影响；桌面折叠
  // 中打开浮层时，文字只给 max-lg（lg:hidden），lg 下仍保持只剩图标。
  const showText = !isCollapsed || mobileOpen;
  const textMobileOnlyClass = isCollapsed && mobileOpen ? "lg:hidden" : "";

  return (
    <div className="flex h-full bg-background text-foreground">
      {mobileOpen && (
        // 遮罩与 drawer 的 backdrop 同色（bg-foreground/45，MASTER.md 第 7 节）；
        // 纯装饰不加文案键，lg 下不渲染浮层自然也点不到它。
        <div
          aria-hidden="true"
          onClick={() => setMobileOpen(false)}
          className="fixed inset-0 z-30 bg-foreground/45 lg:hidden"
        />
      )}
      <aside
        className={[
          "flex flex-none flex-col border-r border-border bg-card py-4",
          // 窄屏浮层：固定在左侧、完整 240px；默认 hidden 不占位。
          // lg 下这些类都不生效，桌面布局不变。
          "max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-40 max-lg:w-60 max-lg:shadow-lg",
          mobileOpen ? "" : "max-lg:hidden",
          isCollapsed ? "w-16" : "w-60",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <div
          className={[
            "flex items-center gap-2 pb-5",
            isCollapsed
              ? "justify-center px-2 max-lg:justify-start max-lg:px-4"
              : "px-4",
          ].join(" ")}
        >
          <span className="flex h-7 w-7 flex-none items-center justify-center rounded-control bg-primary text-sm font-bold text-on-primary">
            {BRAND_INITIAL}
          </span>
          {showText && (
            <>
              <span
                className={[
                  "text-lg font-bold",
                  textMobileOnlyClass,
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                Labors
              </span>
              {badgeLabel !== undefined && (
                <span
                  className={[
                    "rounded-sm bg-muted px-1.5 py-0.5 text-xs font-semibold text-muted-foreground",
                    textMobileOnlyClass,
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  {badgeLabel}
                </span>
              )}
            </>
          )}
        </div>
        <nav
          ref={navRef}
          aria-label={navLabel}
          // 事件委托：NavItemControl 渲染普通 <a>（无 onClick prop），
          // 挂在 nav 上让点任意导航项都收起窄屏浮层。
          onClick={() => setMobileOpen(false)}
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
                  isCollapsed
                    ? "justify-center max-lg:justify-start"
                    : "",
                  active
                    ? "bg-info-soft font-semibold text-primary"
                    : "text-muted-foreground",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                <item.icon size={20} />
                {showText && (
                  <span
                    className={[
                      "truncate",
                      textMobileOnlyClass,
                    ]
                      .filter(Boolean)
                      .join(" ")}
                  >
                    {item.label}
                  </span>
                )}
              </NavItemControl>
            );
          })}
        </nav>
      </aside>
      {/* 浮层打开期间整列（header + main）inert：Tab / 点按都进不去，
          焦点只能留在浮层导航里（#1150）。☰ 一并禁用没有影响：打开期间
          它本来就被 z-30 的遮罩盖住；关闭时先摘 inert、effect 再 focus ☰。 */}
      <div className="flex min-w-0 flex-1 flex-col" inert={mobileOpen}>
        <header className="flex h-14 flex-none items-center gap-3 border-b border-border bg-card px-4 md:px-6">
          {/* 窄屏 ☰：切 mobileOpen 浮层；宽屏 ☰：保持 w-60 / w-16 切换。
              各管一套 state，不需要在 JS 里判断宽度。 */}
          <button
            type="button"
            ref={mobileMenuButtonRef}
            onClick={() => setMobileOpen((value) => !value)}
            aria-label={mobileOpen ? collapseLabel : expandLabel}
            aria-expanded={mobileOpen}
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-control text-muted-foreground hover:bg-muted lg:hidden"
          >
            <Menu size={20} />
          </button>
          <button
            type="button"
            onClick={() => setIsCollapsed((value) => !value)}
            aria-label={isCollapsed ? expandLabel : collapseLabel}
            aria-expanded={!isCollapsed}
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-control text-muted-foreground hover:bg-muted max-lg:hidden"
          >
            <Menu size={20} />
          </button>
          {/* 右侧这一组自己能收缩（min-w-0）、名字可截断、其余不收缩（flex-none）：
              lg 以下宽度不够时省略的是名字，权限标签和退出按钮不会被挤出屏幕。
              外层不写 min-w-0 的话，flex 项的最小宽度是内容宽度，truncate 不生效。 */}
          <div className="ml-auto flex min-w-0 items-center gap-2 text-sm">
            <User size={20} className="flex-none text-muted-foreground" />
            <span className="min-w-0 truncate font-medium">{operatorName}</span>
            <span className="flex-none rounded-control bg-muted px-2 py-0.5 text-xs font-semibold text-muted-foreground">
              {permissionLabel}
            </span>
            {/* 退出登录（#1480 拆 3/4）：/logout 是没有组件的 resource route，必须用
                原生 <form> 整页提交（React Router 的 <Form> 走 fetch）。form 是行内
                button 的容器，设成 flex 高度才收成按钮的 44px、不留行距。 */}
            {signOutLabel !== undefined && (
              <form method="post" action="/logout" className="flex flex-none">
                <Button type="submit" variant="secondary">
                  {signOutLabel}
                </Button>
              </form>
            )}
          </div>
        </header>
        {/* data-scroll-reset（#160）：pathname 变化时由 root 布局归零，见 scroll-reset.tsx。 */}
        <main
          className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6"
          data-scroll-reset
        >
          {children}
        </main>
      </div>
    </div>
  );
}
