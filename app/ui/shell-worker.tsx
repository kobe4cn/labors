// Worker 应用外壳（MASTER.md 第 6 节，手机优先）：56px 顶栏 + 底部 4 项标签栏，
// 内容区在壳内滚动，标签栏始终贴底。只是布局组件：不含权限判断、不 import 字典，
// 标题、导航文案与 aria-label 都由页面传入；语言 / 通知等图标按钮走 headerActions。
// 顶栏左侧是品牌标识（W 方块 + Worko，与 Requester / Operator 一致），竖线隔开后是
// 当前屏幕标题；窄屏时只截断标题，品牌标识不缩。
import { BRAND_INITIAL } from "./brand";
import { TabBar, type NavItem } from "./nav";

export function WorkerShell({
  title,
  nav,
  activeKey,
  navLabel,
  headerActions,
  children,
}: {
  /** 顶栏标题（当前屏幕名）。 */
  title: string;
  nav: NavItem[];
  /** null 表示底栏一项都不高亮（当前页不在底栏四项里，#1051）。 */
  activeKey: string | null;
  navLabel: string;
  headerActions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <header className="flex h-14 flex-none items-center gap-2 border-b border-border bg-card pl-4 pr-2">
        <span className="flex flex-none items-center gap-2 text-base font-bold">
          <span className="flex h-7 w-7 items-center justify-center rounded-control bg-primary text-sm text-on-primary">
            {BRAND_INITIAL}
          </span>
          Worko
        </span>
        <h1 className="mr-auto min-w-0 truncate border-l border-border pl-2 text-lg font-semibold">
          {title}
        </h1>
        {headerActions && (
          <div className="flex items-center gap-2">{headerActions}</div>
        )}
      </header>
      {/* data-scroll-reset（#160）：pathname 变化时由 root 布局归零，见 scroll-reset.tsx。
          relative（#2507）：滚动容器是页面里 legend.sr-only 等绝对定位元素
          的定位祖先，缺定位时 sr-only 的位置按内容高度算，会把 html 的
          scrollHeight 撑过视口、整页拖出底部空白。 */}
      <div
        className="relative min-h-0 flex-1 overflow-y-auto px-4 py-4"
        data-scroll-reset
      >
        {children}
      </div>
      <TabBar items={nav} activeKey={activeKey} label={navLabel} />
    </div>
  );
}
