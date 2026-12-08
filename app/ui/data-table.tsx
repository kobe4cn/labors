// 数据表基础版（MASTER.md 第 7 节，Operator 页为主）：外层 overflow-auto 容器、
// 表头 sticky、数字列右对齐 + tabular-nums、行 hover、空数据渲染一行全宽空态。
// 分页与手机宽度转卡片列表留给后续按需扩展。文案由调用方传入，组件不 import 字典。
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
}: {
  columns: DataTableColumn<T>[];
  rows: T[];
  getRowKey: (row: T) => string;
  /** rows 为空时渲染在一行 colSpan 全宽单元格里的空态内容。 */
  empty: React.ReactNode;
}) {
  return (
    <div className="overflow-auto rounded-control border border-border">
      <table className="w-full text-sm">
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.key}
                // sticky 放在 th 上：Chrome 不支持 thead/tr 的 position: sticky。
                className={`sticky top-0 bg-muted px-3 py-2 text-left font-semibold ${CELL_ALIGN_CLASS[column.align ?? "left"]}`}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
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
              <tr key={getRowKey(row)} className="border-t border-border hover:bg-muted">
                {columns.map((column) => (
                  <td
                    key={column.key}
                    className={`px-3 py-2 ${CELL_ALIGN_CLASS[column.align ?? "left"]}`}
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
