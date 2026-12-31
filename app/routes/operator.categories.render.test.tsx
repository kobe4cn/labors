// Category 列表页渲染测试（#180：每行带「编辑」链接，href 指向
// /operator/categories/<id>；#3028：跟随全局的 Service Fee 显示
// 「跟随全局（当前 …）」；#3046：Payment Fee 列按三种覆盖模式显示；
// #3383：跟随全局在单元格里只显示短文案「Global · …」，整句放 title，
// Completion evidence 用短标签；#3480：服务费「不收」单独设置 0/0 显示
// 「不收」）。写法照 app/routes/requester.jobs.render.test.tsx
//（createRoutesStub + hydrationData）；repository.server 顶层不建连接池，
// 组件渲染不碰库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCategoriesPage from "./operator.categories";
import type { Lang } from "../i18n";

// 与 operator.categories.tsx loader 下发的行结构一致（展示串已拼好）。
// 支付手续费列（#3046）三种模式各一行：plumbing 跟随全局、delivery 自定义
//（paymentFeeMode custom，Service Fee 仍单独设置——#3028 块对这行做的
// 整行否定断言才能继续成立）、gasfitting 关闭。服务费列（#3480）另加
// painting：单独设置 0/0、无跟随标记（serviceFeeOff true），其余三行都是
// serviceFeeOff false——「按值渲染」的旧写法会把 painting 显示成
// 0% + NZ$0.00，在这里变红。
const ROWS = [
  {
    id: "plumbing",
    sortOrder: 13,
    name: "Plumbing",
    callOutFee: "NZ$80.00",
    minPhotos: 2,
    warrantyDays: 90,
    serviceFee: "5% + NZ$0.00",
    feeFollowsGlobal: true,
    serviceFeeOff: false,
    paymentFee: "2.7% + NZ$0.30",
    paymentFeeMode: "global",
    evidenceType: "Before / after photos",
    evidenceShort: "Before / after",
    priceGuide: "—",
    status: "Active",
  },
  {
    id: "delivery",
    sortOrder: 1,
    name: "Delivery",
    callOutFee: "NZ$40.00",
    minPhotos: 2,
    warrantyDays: 0,
    serviceFee: "6% + NZ$0.00",
    feeFollowsGlobal: false,
    serviceFeeOff: false,
    paymentFee: "3% + NZ$0.50",
    paymentFeeMode: "custom",
    evidenceType: "Pickup + delivery photos",
    evidenceShort: "Pickup + delivery",
    priceGuide: "—",
    status: "Active",
  },
  {
    id: "gasfitting",
    sortOrder: 8,
    name: "Gasfitting",
    callOutFee: "NZ$60.00",
    minPhotos: 2,
    warrantyDays: 90,
    serviceFee: "5% + NZ$0.00",
    feeFollowsGlobal: true,
    serviceFeeOff: false,
    paymentFee: "0% + NZ$0.00",
    paymentFeeMode: "off",
    evidenceType: "Before / after photos",
    evidenceShort: "Before / after",
    priceGuide: "—",
    status: "Active",
  },
  {
    id: "painting",
    sortOrder: 9,
    name: "Painting",
    callOutFee: "NZ$50.00",
    minPhotos: 2,
    warrantyDays: 90,
    serviceFee: "0% + NZ$0.00",
    feeFollowsGlobal: false,
    serviceFeeOff: true,
    paymentFee: "2.7% + NZ$0.30",
    paymentFeeMode: "global",
    evidenceType: "Before / after photos",
    evidenceShort: "Before / after",
    priceGuide: "—",
    status: "Active",
  },
] as const;

function renderCategories(rows: typeof ROWS, lang: Lang = "en"): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.categories",
      path: "/operator/categories",
      Component: OperatorCategoriesPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/categories"]}
      hydrationData={{
        loaderData: { "routes/operator.categories": { lang, rows } },
      }}
    />,
  );
}

/** 取出含指定 Category 编辑链接的那一行（<tr>…</tr>）的 HTML。 */
function rowHtml(html: string, id: string): string {
  // (?!</tr) 保证匹配不跨行（#1101：不在整页 HTML 里搜字）。
  const row = html.match(
    new RegExp(
      `<tr[^>]*>(?:(?!</tr)[\\s\\S])*?href="/operator/categories/${id}"(?:(?!</tr)[\\s\\S])*?</tr>`,
    ),
  )?.[0];
  expect(row, `找不到 ${id} 的表格行`).toBeDefined();
  return row!;
}

/** 第 n 列（0 起）的表头内层 HTML。 */
function thInner(html: string, index: number): string {
  const all = [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map(
    (match) => match[1],
  );
  expect(all.length, "表头列数不对").toBe(10);
  return all[index]!;
}

/** 含指定 Category 编辑链接那一行的第 n 列（0 起）单元格内层 HTML。 */
function cellInner(html: string, id: string, index: number): string {
  const cells = [
    ...rowHtml(html, id).matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g),
  ].map((match) => match[1]);
  expect(cells.length, "单元格列数不对").toBe(10);
  return cells[index]!;
}

describe("Category 列表页：分类名最多 2 行（#3383）", () => {
  it("名称单元格 clamp 到 2 行、完整名称在 title", () => {
    const html = renderCategories(ROWS);

    // 按单元格元素全等断言：clamp 挡住 1440 宽下被压成 3～5 行，完整
    // 名称只在 title 上。
    expect(cellInner(html, "plumbing", 0)).toBe(
      '<span class="font-medium line-clamp-2 lg:min-w-48" title="Plumbing">Plumbing</span>',
    );
  });
});

describe("Category 列表页：参考价 / 状态 / 编辑三列 1440 宽不折行（#3306）", () => {
  it("priceGuide / status / edit 三列的表头包 whitespace-nowrap 的 span（列序 7/8/9）", () => {
    const html = renderCategories(ROWS);

    expect(thInner(html, 7)).toBe(
      '<span class="whitespace-nowrap">Price Guide</span>',
    );
    expect(thInner(html, 8)).toBe('<span class="whitespace-nowrap">Status</span>');
    expect(thInner(html, 9)).toBe('<span class="whitespace-nowrap">Actions</span>');
  });

  it("状态单元格与「编辑」链接不折行，文案不变", () => {
    const html = renderCategories(ROWS);

    expect(cellInner(html, "plumbing", 8)).toBe(
      '<span class="whitespace-nowrap">Active</span>',
    );
    expect(cellInner(html, "plumbing", 9)).toMatch(
      /^<a [^>]*class="[^"]*whitespace-nowrap[^"]*"[^>]*>\s*Edit\s*<\/a>$/,
    );
  });
});

describe("Category 列表页：编辑链接（#180）", () => {
  it("每行有「编辑」链接，href 指向 /operator/categories/<id>", () => {
    const html = renderCategories(ROWS);

    expect(html).toContain('href="/operator/categories/plumbing"');
    expect(html).toContain('href="/operator/categories/delivery"');
    expect(html).toContain(">Edit</a>");
  });

  it("每行的「编辑」链接带 44px 触控高度（#338）", () => {
    const html = renderCategories(ROWS);

    // 只数表格行的编辑链接：页头的「新增」链接也匹配
    // /operator/categories/<xxx>，用 (?!new") 排除（id 不可能等于
    // "new"，是保留字）。
    const links = [
      ...html.matchAll(
        /<a [^>]*href="\/operator\/categories\/(?!new")[^"]*"[^>]*>/g,
      ),
    ].map((match) => match[0]);
    expect(links).toHaveLength(ROWS.length);
    for (const link of links) {
      expect(link).toContain("inline-flex");
      expect(link).toContain("min-h-11");
      expect(link).toContain("items-center");
    }
  });

  it("页头有「新增 Category」链接，指向 /operator/categories/new 且带 44px 触控高度（#365）", () => {
    const html = renderCategories(ROWS);

    const link = html.match(
      /<a [^>]*href="\/operator\/categories\/new"[^>]*>/,
    )?.[0];
    expect(link).toBeDefined();
    expect(link).toContain("inline-flex");
    expect(link).toContain("min-h-11");
    expect(link).toContain("items-center");
    expect(html).toContain(">New category</a>");
  });

  it("页头有「Tier rules」链接，指向 /operator/tiers 且带 44px 触控高度（#485）", () => {
    const html = renderCategories(ROWS);

    const link = html.match(/<a [^>]*href="\/operator\/tiers"[^>]*>/)?.[0];
    expect(link).toBeDefined();
    expect(link).toContain("inline-flex");
    expect(link).toContain("min-h-11");
    expect(link).toContain("items-center");
    expect(html).toContain(">Tier rules</a>");
  });

  it("zh-CN：链接文案随界面语言", () => {
    const html = renderCategories(ROWS, "zh-CN");

    expect(html).toContain(">编辑</a>");
    expect(html).toContain(">Tier 规则</a>");
  });

  describe("Service Fee 列：跟随全局显示短文案，整句放 title（#3028、#3383）", () => {
    it("en：跟随全局的行显示 Global · 费率、title 是整句，单独设置的只显示自己的费率", () => {
      const html = renderCategories(ROWS);

      // 按单元格元素断言（#1101）：内容是短文案，完整整句只在 title 上。
      expect(cellInner(html, "plumbing", 4)).toBe(
        '<span title="Follows global (currently 5% + NZ$0.00)"><span class="whitespace-nowrap">Global ·</span> <span class="whitespace-nowrap">5% + NZ$0.00</span></span>',
      );
      // 单独设置的行只有费率，没有 title（#1101：先断言 plumbing 行有，
      // 这里再反断言 delivery 行没有）。
      expect(cellInner(html, "delivery", 4)).toBe(
        '<span class="whitespace-nowrap">6% + NZ$0.00</span>',
      );
    });

    it("zh-CN：跟随全局的行显示「全局 · 费率」、title 是整句", () => {
      const html = renderCategories(ROWS, "zh-CN");

      expect(cellInner(html, "plumbing", 4)).toBe(
        '<span title="跟随全局（当前 5% + NZ$0.00）"><span class="whitespace-nowrap">全局 ·</span> <span class="whitespace-nowrap">5% + NZ$0.00</span></span>',
      );
      expect(cellInner(html, "delivery", 4)).toBe(
        '<span class="whitespace-nowrap">6% + NZ$0.00</span>',
      );
    });

    // 「不收」（#3480）：单独设置 0/0（serviceFeeOff）显示「不收」，不是
    // 0% + NZ$0.00，也没有跟随标签；文案用 feeMode.off（中英一致是
    // 「Not charged」/「不收」），不是支付手续费列的
    // notCharged（「不收（平台承担）」）。
    it("en：「不收」的行显示 Not charged，不显示 0% + NZ$0.00（#3480）", () => {
      const html = renderCategories(ROWS);

      expect(cellInner(html, "painting", 4)).toBe(
        '<span class="whitespace-nowrap">Not charged</span>',
      );
    });

    it("zh-CN：「不收」的行显示「不收」（#3480），与支付手续费列的「不收（平台承担）」不同文案", () => {
      const html = renderCategories(ROWS, "zh-CN");

      expect(cellInner(html, "painting", 4)).toBe(
        '<span class="whitespace-nowrap">不收</span>',
      );
    });
  });

  describe("Payment Fee 列：实际生效的支付手续费（#3046、#3383）", () => {
    it("en：表头 Payment Fee；global 显示短文案、title 整句；custom 显示自己的费率、off 显示不收", () => {
      const html = renderCategories(ROWS);

      // 表头按 <th> 元素断言（#1101）。
      expect(html).toContain(">Payment Fee</th>");
      // 跟随全局：单元格显示短文案，loader 下发的全局当前生效值在
      // 短文案与 title 里。
      expect(cellInner(html, "plumbing", 5)).toBe(
        '<span title="Follows global (currently 2.7% + NZ$0.30)"><span class="whitespace-nowrap">Global ·</span> <span class="whitespace-nowrap">2.7% + NZ$0.30</span></span>',
      );
      // custom：只显示自己的费率，没有 title（#3028 块已断言这行没有
      // 跟随标签）。
      expect(cellInner(html, "delivery", 5)).toBe(
        '<span class="whitespace-nowrap">3% + NZ$0.50</span>',
      );
      // off：显示 notCharged，不透出费率值（夹具残留 0% + NZ$0.00，
      // 按值渲染的写法这里变红），也没有 title。
      expect(cellInner(html, "gasfitting", 5)).toBe(
        '<span class="whitespace-nowrap">Not charged (covered by the platform)</span>',
      );
    });

    it("zh-CN：表头「支付手续费」；global「全局 · …」、title「跟随全局（当前 …）」、off「不收（平台承担）」", () => {
      const html = renderCategories(ROWS, "zh-CN");

      expect(html).toContain(">支付手续费</th>");
      expect(cellInner(html, "plumbing", 5)).toBe(
        '<span title="跟随全局（当前 2.7% + NZ$0.30）"><span class="whitespace-nowrap">全局 ·</span> <span class="whitespace-nowrap">2.7% + NZ$0.30</span></span>',
      );
      expect(cellInner(html, "delivery", 5)).toBe(
        '<span class="whitespace-nowrap">3% + NZ$0.50</span>',
      );
      expect(cellInner(html, "gasfitting", 5)).toBe(
        '<span class="whitespace-nowrap">不收（平台承担）</span>',
      );
    });
  });

  describe("Completion evidence 列：短标签 + title 完整标签（#3383）", () => {
    it("en：单元格显示短标签，title 是完整标签；截断层由 DataTable 的 truncate 选项统一加（#3669）", () => {
      const html = renderCategories(ROWS);

      // 按单元格元素断言（#1101）：完整标签只在 title 上。
      expect(cellInner(html, "plumbing", 6)).toBe(
        '<span class="block max-w-[240px] truncate" title="Before / after photos">Before / after</span>',
      );
      expect(cellInner(html, "delivery", 6)).toBe(
        '<span class="block max-w-[240px] truncate" title="Pickup + delivery photos">Pickup + delivery</span>',
      );
    });
  });

  describe("末列 sticky（#3669，#3645 LAY-022）", () => {
    it("打开 stickyLastColumn：末列（Actions / Edit）表头与单元格固定在右，首列固定在左，中间列不固定", () => {
      const html = renderCategories(ROWS);

      const ths = [...html.matchAll(/<th\b([^>]*)>/g)].map(
        (match) => match[1]!,
      );
      expect(ths).toHaveLength(10);
      // 首列仍是左固定（#1623）；末列右固定：内容超宽表格内部横滚时，
      // 编辑入口始终可见。
      expect(ths[0]).toContain("left-0");
      expect(ths[0]).not.toContain("right-0");
      for (const th of ths.slice(1, 9)) {
        expect(th, "中间列表头不应固定").not.toContain("right-0");
      }
      expect(ths[9]).toContain("sticky");
      expect(ths[9]).toContain("right-0");
      expect(ths[9]).toContain("z-20");

      const tds = [
        ...rowHtml(html, "plumbing").matchAll(/<td\b([^>]*)>/g),
      ].map((match) => match[1]!);
      expect(tds).toHaveLength(10);
      expect(tds[0]).toContain("sticky left-0");
      for (const td of tds.slice(1, 9)) {
        expect(td, "中间列单元格不应固定").not.toContain("sticky");
      }
      expect(tds[9]).toContain("sticky right-0");
      // 不透明底色盖住滑过的列，行 hover 跟色（写法同首列）。
      expect(tds[9]).toContain("bg-background");
      expect(tds[9]).toContain("group-hover:bg-muted");
    });
  });
});
