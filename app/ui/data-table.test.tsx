// DataTable 渲染测试：表头 sticky、数字列右对齐 tabular-nums、空数据渲染全宽空态、
// 横向滚动时首列固定、超出宽度时右侧渐隐提示（MASTER.md 第 7 节，#1623）。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { DataTable, hasMoreToRight, ScrollHint } from "./data-table";

// 逐个元素取 class：不在整段 HTML 里搜子串，别的元素碰巧带同样的词会漏判（#1101）。
function tagAttrs(html: string, tag: string): string[] {
  return [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "g"))].map(
    (match) => match[1]!,
  );
}

function classAttr(attrs: string): string {
  const match = attrs.match(/class="([^"]*)"/);
  return match ? match[1]! : "";
}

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
    // #814：390 窄屏下表头不折成一字一行，th 在窄屏（<1024，#813 的
    // 收起侧栏区间）不换行；宽屏保持可折行——无条件 nowrap 会让表比
    // 宽屏容器更宽（tiers 在 1280 溢出 55px）。表格的横向滚动由外层
    // overflow-auto 容器承担。
    expect(html).toMatch(/<th[^>]*max-lg:whitespace-nowrap/);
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
    // 空态行是全宽单格，不随横向滚动固定（#1623）。
    const emptyTd = classAttr(tagAttrs(html, "td")[0]!);
    expect(emptyTd).not.toContain("sticky");
    expect(emptyTd).not.toContain("left-0");
  });

  it("横向滚动首列固定：首列 th/td 带 sticky left-0 与不透明背景、th 层级更高，第二列起不带 left-0（#1623）", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={COLUMNS}
        rows={[
          { id: "r1", name: "Row one", amount: "12.00" },
          { id: "r2", name: "Row two", amount: "34.00" },
        ]}
        getRowKey={(row) => row.id}
        empty="should not show"
      />,
    );

    const ths = tagAttrs(html, "th");
    expect(ths).toHaveLength(2);
    // 首列 th：sticky 定住左边缘，bg-muted 不透明，后面的列从它下面滑过。
    const firstTh = classAttr(ths[0]!);
    expect(firstTh).toContain("sticky");
    expect(firstTh).toContain("left-0");
    expect(firstTh).toContain("bg-muted");
    // 层级高于首列 td：角落重叠时（横滚 + 表头 sticky top）表头压住数据格。
    expect(firstTh).toContain("z-20");

    // 第二列表头存在且唯一（上面的 toHaveLength(2)），再取 class 断言不固定。
    const secondTh = classAttr(ths[1]!);
    expect(secondTh).not.toContain("left-0");
    // 其他表头仍要压在横滚过来的首列数据格之上。
    expect(secondTh).toContain("z-10");

    // 两行 × 两列：每行第一个 td 固定，第二个不固定。
    const tds = tagAttrs(html, "td");
    expect(tds).toHaveLength(4);
    for (const firstCell of [tds[0]!, tds[2]!]) {
      const cls = classAttr(firstCell);
      expect(cls).toContain("sticky");
      expect(cls).toContain("left-0");
      // bg-background 与外壳 main 一致：宽屏下看不出差别，滚动时盖住后面的列。
      expect(cls).toContain("bg-background");
      expect(cls).toContain("z-[1]");
      // 行 hover 时首列跟着变色：tr 带 group、首列 td 用 group-hover。
      expect(cls).toContain("group-hover:bg-muted");
    }
    for (const otherCell of [tds[1]!, tds[3]!]) {
      const cls = classAttr(otherCell);
      expect(cls).not.toContain("sticky");
      expect(cls).not.toContain("left-0");
    }

    // 首列 td 的 hover 变色靠行上的 group 生效。
    expect(html).toMatch(/<tr[^>]*class="[^"]*\bgroup\b/);
  });

  it("SSR 首屏不渲染横滚提示；外层只带 relative，内层滚动容器 class 不变（#1623）", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={COLUMNS}
        rows={[{ id: "r1", name: "Row one", amount: "12.00" }]}
        getRowKey={(row) => row.id}
      />,
    );

    const divs = tagAttrs(html, "div");
    // 只有外层 relative 和内层滚动容器两个 div，提示 div 不在 SSR 输出里。
    expect(divs).toHaveLength(2);
    expect(classAttr(divs[0]!)).toBe("relative");
    expect(classAttr(divs[1]!)).toBe(
      "overflow-auto rounded-control border border-border",
    );
    expect(html).not.toContain("table-scroll-hint");
    // 表格在内层滚动容器里：外层 div 紧接内层 div，内层紧接 table。
    expect(html).toMatch(/^<div class="relative"><div class="[^"]*"><table\b/);
  });
});

describe("DataTable stickyLastColumn / truncate（#3669）", () => {
  type WideRow = { id: string; name: string; amount: string; note: string };

  const WIDE_COLUMNS = [
    ...COLUMNS,
    {
      key: "note",
      header: "Note header",
      render: (row: WideRow) => row.note,
    },
  ];

  const wideRows: WideRow[] = [
    { id: "r1", name: "Row one", amount: "12.00", note: "Note one" },
    { id: "r2", name: "Row two", amount: "34.00", note: "Note two" },
  ];

  it("打开 stickyLastColumn：末列表头 sticky right-0 z-20，末列数据格 sticky right-0 带不透明底色，首列与中间列不变", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={WIDE_COLUMNS}
        rows={wideRows}
        getRowKey={(row) => row.id}
        empty="should not show"
        stickyLastColumn
      />,
    );

    const ths = tagAttrs(html, "th");
    expect(ths).toHaveLength(3);
    // 首列仍是左固定（#1623 的写法原样）。
    const firstTh = classAttr(ths[0]!);
    expect(firstTh).toContain("left-0");
    expect(firstTh).toContain("z-20");
    expect(firstTh).not.toContain("right-0");
    // 中间列：普通表头，不固定。
    const middleTh = classAttr(ths[1]!);
    expect(middleTh).toContain("z-10");
    expect(middleTh).not.toContain("right-0");
    expect(middleTh).not.toContain("sticky right");
    // 末列：右固定（写法照首列），层级压过滑进来的其他表头（z-10）
    // 与边列数据格（z-[1]）。
    const lastTh = classAttr(ths[2]!);
    expect(lastTh).toContain("sticky");
    expect(lastTh).toContain("right-0");
    expect(lastTh).toContain("z-20");
    expect(lastTh).not.toContain("left-0");

    // 两行 × 三列：每行首格左固定、中格不固定、末格右固定（底色与
    // hover 跟色同首列）。
    const tds = tagAttrs(html, "td");
    expect(tds).toHaveLength(6);
    for (const [first, middle, last] of [
      [tds[0]!, tds[1]!, tds[2]!],
      [tds[3]!, tds[4]!, tds[5]!],
    ]) {
      expect(classAttr(first)).toContain("sticky left-0");
      expect(classAttr(middle)).not.toContain("sticky");
      const lastCls = classAttr(last);
      expect(lastCls).toContain("sticky");
      expect(lastCls).toContain("right-0");
      expect(lastCls).toContain("z-[1]");
      expect(lastCls).toContain("bg-background");
      expect(lastCls).toContain("group-hover:bg-muted");
      expect(lastCls).not.toContain("left-0");
    }
  });

  it("不开 stickyLastColumn（默认）：末列渲染与旧版一致——表头 z-10 无 right-0，末列数据格不固定", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={WIDE_COLUMNS}
        rows={wideRows}
        getRowKey={(row) => row.id}
        empty="should not show"
      />,
    );

    const ths = tagAttrs(html, "th");
    expect(ths).toHaveLength(3);
    const lastTh = classAttr(ths[2]!);
    expect(lastTh).toContain("z-10");
    expect(lastTh).not.toContain("right-0");

    const tds = tagAttrs(html, "td");
    expect(tds).toHaveLength(6);
    // 末列数据格没有 sticky：右边缘就在表格自然位置，不钉在容器右边。
    for (const lastCell of [tds[2]!, tds[5]!]) {
      const cls = classAttr(lastCell);
      expect(cls).not.toContain("sticky");
      expect(cls).not.toContain("right-0");
    }
  });

  it("truncate 列：内容包进 block max-w-[240px] truncate 的单行 span，title 放悬停全文；没有 title 函数就不加 title", () => {
    const truncated = renderToStaticMarkup(
      <DataTable
        columns={[
          {
            key: "reason",
            header: "Reason header",
            truncate: true,
            title: (row: Row) => `full ${row.name}`,
            render: (row: Row) => row.name,
          },
        ]}
        rows={[{ id: "r1", name: "Row one", amount: "12.00" }]}
        getRowKey={(row) => row.id}
      />,
    );

    const tds = tagAttrs(truncated, "td");
    expect(tds).toHaveLength(1);
    // 截断包在 td 内容外层：class 与 title 都在这一层（悬停整格都有提示）。
    expect(classAttr(tds[0]!)).not.toContain("truncate");
    expect(truncated).toContain(
      '<span class="block max-w-[240px] truncate" title="full Row one">',
    );
    expect(truncated).toContain(">Row one</span>");

    const untitled = renderToStaticMarkup(
      <DataTable
        columns={[
          {
            key: "reason",
            header: "Reason header",
            truncate: true,
            render: (row: Row) => row.name,
          },
        ]}
        rows={[{ id: "r1", name: "Row one", amount: "12.00" }]}
        getRowKey={(row) => row.id}
      />,
    );
    expect(untitled).toContain('<span class="block max-w-[240px] truncate">');
    expect(untitled).not.toContain("title=");
  });

  it("maxWidthClass 覆盖默认的 max-w-[240px]（#3669 审计表 7 列用 128px）；只对 truncate 列生效", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={[
          {
            key: "scope",
            header: "Scope header",
            truncate: true,
            maxWidthClass: "max-w-[128px]",
            title: (row: Row) => row.name,
            render: (row: Row) => row.name,
          },
        ]}
        rows={[{ id: "r1", name: "Row one", amount: "12.00" }]}
        getRowKey={(row) => row.id}
      />,
    );

    expect(html).toContain(
      '<span class="block max-w-[128px] truncate" title="Row one">',
    );
    expect(html).not.toContain("max-w-[240px]");
  });

  it("默认（不开 truncate）：td 内容原样渲染，不包截断 span", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={COLUMNS}
        rows={[{ id: "r1", name: "Row one", amount: "12.00" }]}
        getRowKey={(row) => row.id}
        empty="should not show"
      />,
    );
    expect(html).not.toContain("max-w-[240px]");
    expect(html).not.toContain("truncate");
  });
});

describe("hasMoreToRight", () => {
  it.each([
    ["内容不超出（差值 0）", 600, 600, 0, false],
    ["只差 1px（小数像素容差内）", 601, 600, 0, false],
    ["差 1.5px", 601.5, 600, 0, true],
    ["超出且在最左", 900, 390, 0, true],
    ["滚到中间", 900, 390, 200, true],
    ["滚到最右", 900, 390, 510, false],
    ["scrollLeft 带小数、差 0.5px 视为到底", 900, 390, 509.5, false],
  ])("%s → %s", (_label, scrollWidth, clientWidth, scrollLeft, expected) => {
    expect(hasMoreToRight(scrollWidth, clientWidth, scrollLeft)).toBe(expected);
  });
});

describe("ScrollHint", () => {
  it("visible：渲染一个纯装饰的右侧渐隐边，层级压过首列表头（z-20）", () => {
    const html = renderToStaticMarkup(<ScrollHint visible />);
    const divs = tagAttrs(html, "div");
    expect(divs).toHaveLength(1);
    const attrs = divs[0]!;
    expect(attrs).toContain('aria-hidden="true"');
    expect(attrs).toContain('data-testid="table-scroll-hint"');
    const cls = classAttr(attrs).split(" ");
    for (const token of [
      "pointer-events-none",
      "absolute",
      "right-px",
      "z-30",
      "bg-linear-to-l",
      "from-background",
      "to-transparent",
    ]) {
      expect(cls).toContain(token);
    }
  });

  it("不 visible：什么都不渲染", () => {
    expect(renderToStaticMarkup(<ScrollHint visible={false} />)).toBe("");
  });
});
