// Requester 应用外壳（MASTER.md 第 6 节，PC + 手机响应式）：
// md: 以上是 64px 顶栏（Labors 标识、导航、常驻 primary「发布工单」、用户菜单），
// 用户菜单之后可带「退出登录」（传 signOutLabel 才有，#1526）；
// md: 以下隐藏顶栏导航、显示底部 4 项标签栏；内容区最大 1200px 居中。
// layout="mobile" 强制只渲染手机布局——展示页的窄预览框宽度触发不了 md: 断点，
// 且此时完全不输出桌面导航（不是 CSS 隐藏）。外壳不 import 字典，文案由页面传入。
import { BRAND_INITIAL } from "./brand";
import { Button } from "./button";
import { ChevronDown, Plus, User } from "./icons";
import { NavItemControl, TabBar, type NavItem } from "./nav";

/** 顶栏「发布工单」：有 postJobTo 时是链接，否则是不带导航的按钮。
 *  手机宽度要隐藏只能用 max-md:hidden 这类 variant 类：直接传 hidden 会输在
 *  同一层级，被 Button 基础类里的 inline-flex 按样式表顺序盖住，实际不会隐藏。 */
function PostJobButton({
  to,
  label,
}: {
  to: string | undefined;
  label: string;
}) {
  const content = (
    <>
      <Plus size={20} />
      {label}
    </>
  );
  if (to) {
    return (
      <Button as="link" to={to} className="max-md:hidden">
        {content}
      </Button>
    );
  }
  return <Button className="max-md:hidden">{content}</Button>;
}

export function RequesterShell({
  nav,
  mobileNav,
  activeKey,
  postJobLabel,
  postJobTo,
  userMenuLabel,
  navLabel,
  mobileNavLabel,
  headerActions,
  signOutLabel,
  layout = "responsive",
  children,
}: {
  /** PC 顶栏导航（手机隐藏）。 */
  nav: NavItem[];
  /** 手机底部标签栏（md: 以上隐藏）。 */
  mobileNav: NavItem[];
  /** 两套导航共用一个 activeKey，页面给对应项配相同的 key。
   *  null 表示一项都不高亮（当前页不在导航里，如通知页 #1051）。 */
  activeKey: string | null;
  postJobLabel: string;
  /** 发布页路由；有值时顶栏「发布工单」渲染为链接（142）。 */
  postJobTo?: string;
  userMenuLabel: string;
  navLabel: string;
  mobileNavLabel: string;
  /** 顶栏右侧的动作区（发布按钮与用户菜单之间），如通知铃铛（#837）。 */
  headerActions?: React.ReactNode;
  /** 「退出登录」按钮文字（由页面从字典取，#1526），不传则不渲染；
   *  responsive 与 mobile 两种布局都渲染在顶栏用户菜单之后。 */
  signOutLabel?: string;
  layout?: "responsive" | "mobile";
  children: React.ReactNode;
}) {
  // responsive 时用 md: 断点切换；mobile 时不输出任何 md: 响应式类。
  const forceMobile = layout === "mobile";

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <header
        className={[
          "flex flex-none items-center gap-4 border-b border-border bg-card pl-4 pr-2",
          forceMobile ? "h-14" : "h-14 md:h-16 md:px-8",
        ].join(" ")}
      >
        <span className="flex items-center gap-2 text-lg font-bold">
          <span className="flex h-7 w-7 items-center justify-center rounded-control bg-primary text-sm text-on-primary">
            {BRAND_INITIAL}
          </span>
          Labors
        </span>
        {!forceMobile && (
          <nav
            aria-label={navLabel}
            className="hidden h-full md:flex"
          >
            {nav.map((item) => {
              const active = item.key === activeKey;
              return (
                <NavItemControl
                  key={item.key}
                  item={item}
                  active={active}
                  className={[
                    "flex h-full cursor-pointer items-center border-b-2 px-3 text-[15px]",
                    active
                      ? "border-primary font-semibold text-foreground"
                      : "border-transparent font-medium text-muted-foreground",
                  ].join(" ")}
                >
                  <span>{item.label}</span>
                </NavItemControl>
              );
            })}
          </nav>
        )}
        <div className="ml-auto flex items-center gap-2">
          {/* 「发布工单」是 Requester 的主要行动，PC 顶栏常驻（手机由底栏「发布」承担）。 */}
          {!forceMobile && (
            <PostJobButton to={postJobTo} label={postJobLabel} />
          )}
          {/* 通知铃铛等顶栏动作：在发布按钮与用户菜单之间（MASTER.md 第 6 节）。 */}
          {headerActions}
          <button
            type="button"
            aria-label={userMenuLabel}
            className="flex h-11 min-w-11 cursor-pointer items-center justify-center gap-1 rounded-control px-2 text-muted-foreground hover:bg-muted"
          >
            <User size={20} />
            <ChevronDown size={16} />
          </button>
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
      {/* data-scroll-reset（#160）：pathname 变化时由 root 布局归零，见 scroll-reset.tsx。
          relative（#2507）：main 是页面里 legend.sr-only 等绝对定位元素的
          定位祖先，缺定位时 sr-only 的位置按内容高度算，会把 html 的
          scrollHeight 撑过视口、整页拖出底部空白（同 shell-worker）。 */}
      <main className="relative min-h-0 flex-1 overflow-y-auto" data-scroll-reset>
        <div className="mx-auto max-w-[1200px] px-4 py-6 md:px-6">
          {children}
        </div>
      </main>
      <TabBar
        items={mobileNav}
        activeKey={activeKey}
        label={mobileNavLabel}
        className={forceMobile ? "" : "md:hidden"}
      />
    </div>
  );
}
