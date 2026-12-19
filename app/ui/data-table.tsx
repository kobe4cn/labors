// 数据表基础版（MASTER.md 第 7 节，Operator 页为主）：外层 overflow-auto 容器、
// 表头 sticky、数字列右对齐 + tabular-nums、行 hover、空数据渲染一行全宽空态、
// 窄屏横向滚动时首列固定（#1623）。
// 分页留给后续按需扩展。文案由调用方传入，组件不 import 字典。
export type DataTableColumn<T> = {
  key: string;
  header: React.ReactNode;
  /** 数字列用 "right"（th / td 都会加 text-right tabular-nums）。 */
  align?: "left" | "right";
  render: (row: T) => React.ReactNode;
};

const CELL_ALIGN_CLASS = {
  left: "",
  right: "text-right tabular-nums",
} as const;

export function DataTable<T>({
  columns,
  rows,
  getRowKey,
  empty,
  onRowClick,
}: {
  columns: DataTableColumn<T>[];
  rows: T[];
  getRowKey: (row: T) => string;
  /** rows 为空时渲染在一行 colSpan 全宽单元格里的空态内容；不传时
      空表只渲染表头（调用方自己管空态，#1324 拆 3/3：Bad-faith 卡片
      空表整块不渲染，走不到的空态行不传）。 */
  empty?: React.ReactNode;
  /** 传入时数据行可点击（tabIndex + Enter 同 onClick，供行点开抽屉等）。 */
  onRowClick?: (row: T) => void;
}) {
  return (
    <div className="overflow-auto rounded-control border border-border">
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
                // 首列再加 left-0 横向固定（#1623）：z-20 压住其他 sticky 表头
                // （z-10）和横滚过来的首列数据格（z-[1]），角落重叠时表头在上。
                className={`sticky top-0 bg-muted px-3 py-2 text-left font-semibold max-lg:whitespace-nowrap ${index === 0 ? "left-0 z-20" : "z-10"} ${CELL_ALIGN_CLASS[column.align ?? "left"]}`}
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
            rows.map((row) => (
              <tr
                key={getRowKey(row)}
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
                    // 首列随横滚固定（#1623）：bg-background 与外壳 main、Drawer
                    // 一致，宽屏下看不出差别，滚动时盖住后面的列；不透明底会盖住
                    // 行的 hover 色，所以再用 group-hover:bg-muted 跟着行变色。
                    className={`px-3 py-2 ${index === 0 ? "sticky left-0 z-[1] bg-background group-hover:bg-muted" : ""} ${CELL_ALIGN_CLASS[column.align ?? "left"]}`}
                  >
                    {column.render(row)}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
