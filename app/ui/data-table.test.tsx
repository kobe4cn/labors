// DataTable 渲染测试：表头 sticky、数字列右对齐 tabular-nums、空数据渲染全宽空态
// （MASTER.md 第 7 节）。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { DataTable } from "./data-table";

type Row = { id: string; name: string; amount: string };

const COLUMNS = [
  {
    key: "name",
    header: <span>Name header</span>,
    render: (row: Row) => row.name,
  },
  {
    key: "amount",
    header: "Amount header",
    align: "right" as const,
    render: (row: Row) => row.amount,
  },
];

describe("DataTable", () => {
  it("有数据：表头 sticky、右对齐列的 th 和 td 都带 text-right tabular-nums", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={COLUMNS}
        rows={[{ id: "r1", name: "Row one", amount: "12.00" }]}
        getRowKey={(row) => row.id}
        empty="should not show"
      />,
    );

    // sticky 放在 th 上（Chrome 不支持 sticky 的 thead/tr）。
    expect(html).toMatch(/<th[^>]*sticky top-0 bg-muted/);
    expect(html).toMatch(/<th[^>]*text-right tabular-nums/);
    expect(html).toMatch(/<td[^>]*text-right tabular-nums/);
    expect(html).toContain("Row one");
    expect(html).toContain("12.00");
    expect(html).not.toContain("should not show");
  });

  it("传 onRowClick：数据行带 tabindex=\"0\" 可聚焦；不传时不带", () => {
    const rows = [{ id: "r1", name: "Row one", amount: "12.00" }];
    const clickable = renderToStaticMarkup(
      <DataTable
        columns={COLUMNS}
        rows={rows}
        getRowKey={(row) => row.id}
        empty="unused"
        onRowClick={() => {}}
      />,
    );
    expect(clickable).toMatch(/<tr[^>]*tabindex="0"/);

    const plain = renderToStaticMarkup(
      <DataTable
        columns={COLUMNS}
        rows={rows}
        getRowKey={(row) => row.id}
        empty="unused"
      />,
    );
    expect(plain).not.toContain("tabindex");
  });

  it("rows 为空：tbody 渲染一行 colSpan 全宽的空态", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={COLUMNS}
        rows={[]}
        getRowKey={(row) => row.id}
        empty="nothing here yet"
      />,
    );

    // React 19 静态标记保留驼峰写法，浏览器按 HTML 属性大小写不敏感解析。
    expect(html).toContain('colSpan="2"');
    expect(html).toContain("nothing here yet");
    expect(html).not.toContain("<tbody><tr><td></td></tr></tbody>");
  });
});
