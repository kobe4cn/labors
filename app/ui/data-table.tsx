// 数据表基础版（MASTER.md 第 7 节，Operator 页为主）：外层 overflow-auto 容器、
// 表头 sticky、数字列右对齐 + tabular-nums、行 hover、空数据渲染一行全宽空态、
// 窄屏横向滚动时首列固定、右侧还有内容时显示渐隐提示（#1623）。
// 分页留给后续按需扩展。文案由调用方传入，组件不 import 字典。
import { useEffect, useRef, useState } from "react";

export type DataTableColumn<T> = {
  key: string;
  header: React.ReactNode;
  /** 数字列用 "right"（th / td 都会加 text-right tabular-nums）。 */
  align?: "left" | "right";
  /** 长文本列（#3645 AUD-008 / LAY-022）：内容套 block max-w-[240px] truncate
      单行截断，宽屏不再把表撑出横向滚动；完整文本放 title 悬停看。 */
  truncate?: boolean;
  /** truncate 列悬停显示的全文；只对 truncate 列生效，返回 undefined 不加 title。 */
  title?: (row: T) => string | undefined;
  /** 截断宽度上限类，默认 "max-w-[240px]"（列少的表够用）；列多的表按
      1440 的内容宽摊派更小的上限（#3669 审计表 7 列用 max-w-[128px]），
      最坏数据（长组织名、长显示名）也不会把表撑出视口。只对 truncate
      列生效。 */
  maxWidthClass?: string;
  render: (row: T) => React.ReactNode;
};

/** 边列表头的 z 序（#3669）：首列与打开 stickyLastColumn 时的末列都是
    sticky 边列，要压住横滚滑过来的其他表头（z-10）和边列数据格（z-[1]）；
    首末两列同时存在的极窄表格里二者重叠，按 DOM 顺序末列（通常是操作列）
    在上。 */
function thSideClass(isFirst: boolean, isStickyLast: boolean): string {
  if (isFirst) return "left-0 z-20";
  if (isStickyLast) return "right-0 z-20";
  return "z-10";
}

/** 边列数据格（#3669）：写法与首列（#1623）一致——不透明底色盖住后面
    滑过的列，行 hover 时跟着行变色（不透明底会盖住 hover 色，所以用
    group-hover 补回）。 */
function tdSideClass(isFirst: boolean, isStickyLast: boolean): string {
  if (isFirst) return "sticky left-0 z-[1] bg-background group-hover:bg-muted";
  if (isStickyLast) {
    return "sticky right-0 z-[1] bg-background group-hover:bg-muted";
  }
  return "";
}

const CELL_ALIGN_CLASS = {
  left: "",
  right: "text-right tabular-nums",
} as const;

/** 滚动容器右侧是否还有没露出的内容。1px 容差吃掉缩放带来的小数像素，
    否则滚到底时还差零点几像素，提示会一直不消失。 */
export function hasMoreToRight(
  scrollWidth: number,
  clientWidth: number,
  scrollLeft: number,
): boolean {
  return scrollWidth - clientWidth - scrollLeft > 1;
}

/** 横滚提示：滚动容器右侧的渐隐边。必须是滚动容器的兄弟节点（放在里面会随
    内容滚走）；z-30 压过首列表头的 z-20，二者在外层 relative 的同一层叠上下文里。 */
export function ScrollHint({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div
      aria-hidden="true"
      data-testid="table-scroll-hint"
      className="pointer-events-none absolute inset-y-px right-px z-30 w-6 rounded-r-control bg-linear-to-l from-background to-transparent"
    />
  );
}

export function DataTable<T>({
  columns,
  rows,
  getRowKey,
  empty,
  onRowClick,
  stickyLastColumn,
}: {
  columns: DataTableColumn<T>[];
  rows: T[];
  /** 行的 React key；没有稳定 id 的行（如不下发 workerId 的名单页）用 index。 */
  getRowKey: (row: T, index: number) => string;
  /** rows 为空时渲染在一行 colSpan 全宽单元格里的空态内容；不传时
      空表只渲染表头（调用方自己管空态，#1324 拆 3/3：Bad-faith 卡片
      空表整块不渲染，走不到的空态行不传）。 */
  empty?: React.ReactNode;
  /** 传入时数据行可点击（tabIndex + Enter 同 onClick，供行点开抽屉等）。 */
  onRowClick?: (row: T) => void;
  /** 末列固定在右边（#3645 LAY-022）：表格内部横滚时操作列（Edit 等）
      始终可见——页面不横滚、最后一列完整落在视口内的口径就靠它守住。
      默认关闭，不传的表渲染不变。 */
  stickyLastColumn?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // 初始必须是 false：SSR 量不到宽度，首屏不渲染提示，否则水合不一致、宽屏还会闪一下。
  const [hint, setHint] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () =>
      setHint(hasMoreToRight(el.scrollWidth, el.clientWidth, el.scrollLeft));
    update();
    el.addEventListener("scroll", update, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      observer.observe(el);
      // 数据变了、列变宽时容器尺寸不一定变，table 本身也要观察。
      const table = el.querySelector("table");
      if (table) observer.observe(table);
    }
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, []);

  return (
    <div className="relative">
      <div
        ref={scrollRef}
        className="overflow-auto rounded-control border border-border"
      >
        <table className="w-full text-sm">
          <thead>
            <tr>
              {columns.map((column, index) => (
                <th
                  key={column.key}
                  // sticky 放在 th 上：Chrome 不支持 thead/tr 的 position: sticky。
                  // max-lg:whitespace-nowrap：窄屏（#697 的 390，#813 收起
                  // 侧栏的 <1024 区间）表头不折成一字一行，溢出交给外层
                  // overflow-auto 容器横滚（#814）；宽屏保持可折行——无条件
                  // nowrap 会让表比宽屏容器还宽（tiers 在 1280 溢出 55px）。
                  // 首列横向固定靠 left-0（#1623）；打开 stickyLastColumn 时
                  // 末列同样固定在右（#3669），z 序见 thSideClass。
                  className={`sticky top-0 bg-muted px-3 py-2 text-left font-semibold max-lg:whitespace-nowrap ${thSideClass(
                    index === 0,
                    index === columns.length - 1 && stickyLastColumn === true,
                  )} ${CELL_ALIGN_CLASS[column.align ?? "left"]}`}
                >
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && empty !== undefined ? (
              <tr>
                <td
                  colSpan={columns.length}
                  className="px-3 py-6 text-center text-muted-foreground"
                >
                  {empty}
                </td>
              </tr>
            ) : (
              rows.map((row, index) => (
                <tr
                  key={getRowKey(row, index)}
                  className={`group border-t border-border hover:bg-muted${onRowClick ? " cursor-pointer" : ""}`}
                  tabIndex={onRowClick ? 0 : undefined}
                  onClick={onRowClick ? () => onRowClick(row) : undefined}
                  onKeyDown={
                    onRowClick
                      ? (event) => {
                          // 键盘可达性：Enter 触发与点击相同的行为（Space 留给
                          // 按钮类控件，行内没有专门的激活键语义）。
                          if (event.key === "Enter") {
                            // 必须 preventDefault：Enter 的默认激活行为发生在
                            // 事件分发之后，此时 onRowClick 打开的抽屉已把焦点
                            // 移到自己的关闭按钮上，默认行为会点到它——抽屉同一
                            // 个按键即开即关。
                            event.preventDefault();
                            onRowClick(row);
                          }
                        }
                      : undefined
                  }
                >
                  {columns.map((column, index) => (
                    <td
                      key={column.key}
                      // 边列随横滚固定：首列 left-0（#1623），末列 right-0
                      // （#3669，写法同首列），底色与 hover 跟色见 tdSideClass。
                      className={`px-3 py-2 ${tdSideClass(
                        index === 0,
                        index === columns.length - 1 && stickyLastColumn === true,
                      )} ${CELL_ALIGN_CLASS[column.align ?? "left"]}`}
                    >
                      {column.truncate ? (
                        // 长文本列（#3645）：单行截断，完整文本悬停看（title
                        // 在截断层上，整格都能悬出提示）。上限类见
                        // maxWidthClass 注释。
                        <span
                          className={`block ${column.maxWidthClass ?? "max-w-[240px]"} truncate`}
                          title={column.title?.(row)}
                        >
                          {column.render(row)}
                        </span>
                      ) : (
                        column.render(row)
                      )}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <ScrollHint visible={hint} />
    </div>
  );
}
