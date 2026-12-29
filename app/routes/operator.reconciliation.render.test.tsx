// 对账页渲染测试（#1498，#1446 拆 2/2）：四组的标题与三列表头、金额带
// NZ$ 前缀、Worker 显示名字不显示 id、PAIDOUT 说明、有差异的组标红并显示
// 「有差异」、Recovery 组列出「未结 < 0」的 Worker；Recovery 之后的一组
//「缺银行账户的待付」（#1448）：Worker / 金额两列、末行合计、空状态、
// 只是清单不标红。写法照
// app/routes/operator.payouts.render.test.tsx（createRoutesStub +
// hydrationData）；loader 数据直接手造，组件渲染不碰库。
// 仓库没有 testing-library：按元素取表格、表头、标题后逐个比对，不在整段
// HTML 里搜字（#1101）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Reconciliation } from "../core/reconciliation";
import type { Lang } from "../i18n";

import OperatorReconciliationPage, {
  type loader,
  meta,
} from "./operator.reconciliation";

// 夹具直接用 loader 的返回类型（金额仍为 cents）：loader 改了下发的形状，
// 这里不过类型检查。
type LoaderData = Awaited<ReturnType<typeof loader>>;

const ZERO = { ledger: 0, expected: 0, diff: 0 };

/** 缺银行账户的待付是空组：没有缺账户的 Worker。 */
const MISSING_EMPTY: Reconciliation["missingBankAccount"] = {
  byWorker: [],
  total: 0,
};

/** 正常数据：四组都对得上，也没有缺银行账户的待付。 */
const CLEAN: Reconciliation = {
  payoutPending: {
    total: { ledger: 10_000, expected: 10_000, diff: 0 },
    byWorker: [{ workerId: "worker-1", ledger: 10_000, expected: 10_000, diff: 0 }],
  },
  paidOut: { ledger: 6_000, expected: 6_000, diff: 0 },
  // 已赔付给发单方给非零金额：这两行在表格下面单独渲染（#3039 / #3335）。
  // 两列（#3403）都给非零金额，按顺序断言标签和金额时才不会空过。
  guarantee: { ...ZERO, paidToRequesters: 12_000, refundedToRequesters: 9_000, pendingToRequesters: 3_000 },
  recovery: {
    ...ZERO,
    ledger: 500,
    expected: 500,
    recovered: 0,
    writeOff: 0,
    externalReceipt: 0,
    outstanding: 500,
    overRecovered: [],
  },
  missingBankAccount: MISSING_EMPTY,
};

/** 两位 Worker 缺银行账户：应付进不了批次，列在最后一组。 */
const MISSING_ACCOUNT: Reconciliation = {
  ...CLEAN,
  missingBankAccount: {
    byWorker: [
      { workerId: "worker-1", amount: 12_000 },
      { workerId: "worker-2", amount: 5_500 },
    ],
    total: 17_500,
  },
};

/** 批次行是 pending、账本里没有 PAYOUT_PENDING 条目：只有 PAYOUT_PENDING 组有差异。 */
const PENDING_BROKEN: Reconciliation = {
  ...CLEAN,
  payoutPending: {
    total: { ledger: 10_000, expected: 20_000, diff: -10_000 },
    byWorker: [
      { workerId: "worker-1", ledger: 10_000, expected: 10_000, diff: 0 },
      { workerId: "worker-2", ledger: 0, expected: 10_000, diff: -10_000 },
    ],
  },
};

/** 多扣但汇总后相抵：守恒式四组差异都是 0，只有 overRecovered 不为空。 */
const OVER_RECOVERED: Reconciliation = {
  ...CLEAN,
  recovery: {
    ...CLEAN.recovery,
    recovered: 800,
    outstanding: -300,
    overRecovered: [{ workerId: "worker-2", amount: 800 }],
  },
};

function render(
  data: LoaderData["reconciliation"],
  lang: Lang = "en",
  workerNames: Record<string, string> = lang === "en"
    ? { "worker-1": "Worker 1", "worker-2": "Worker 2" }
    : { "worker-1": "工人 1", "worker-2": "工人 2" },
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.reconciliation",
      path: "/operator/reconciliation",
      Component: OperatorReconciliationPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/reconciliation"]}
      hydrationData={{
        loaderData: {
          "routes/operator.reconciliation": {
            lang,
            reconciliation: data,
            // 显示名由 loader 下发（取名口径见名字口径一节）；这里手造，
            // 默认和字典里的预置名字一致。
            workerNames,
          },
        },
      }}
    />,
  );
}

/** 去掉标签、还原转义、压缩空白的元素文字。 */
function text(fragment: string): string {
  return fragment
    .replace(/<[^>]*>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replaceAll("&#x27;", "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** 按元素取出每张表格：表头一格一项，数据行一行一项（单元格文字）。 */
function tables(html: string) {
  return [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/g)].map((table) => ({
    head: [...table[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((m) =>
      text(m[1]),
    ),
    rows: [...table[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)]
      .filter((row) => !row[1].includes("<th"))
      .map((row) =>
        [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((cell) =>
          text(cell[1]),
        ),
      ),
  }));
}

/** 每张组卡片的原始 HTML（按文档顺序）：从组卡片的开标签起，到下一张
 *  组卡片之前（最后一张到页面末尾）。#3340 起组卡片里还嵌着手机卡片
 *  （md:hidden 的 ul > li > Card，没有标题行），按「开标签后紧跟
 *  CardHeader」区分组卡片，切分不会切进手机卡片。 */
function cards(html: string): string[] {
  return html
    .split(
      /(?=<div class="bg-card border border-border rounded-card p-4[^"]*"><div class="flex items-start justify-between gap-4 ?")/,
    )
    .slice(1);
}

/** 全部 md:hidden 手机卡片列表的内容（按文档顺序）；一份布局一个列表，
 *  #3340 起页面有多个。列表不存在时为空数组。 */
function cardListsOf(html: string): string[] {
  return [
    ...html.matchAll(/<ul class="flex flex-col gap-3 md:hidden">([\s\S]*?)<\/ul>/g),
  ].map((match) => match[1]!);
}

/** 剥掉全部 md:hidden 手机卡片列表：桌面侧（表格、组内说明、组卡片里的
 *  dl 等）的计数断言用——同一内容两个布局各一份，按容器分别定位（#3340）。 */
function desktopPartOf(html: string): string {
  return html.replace(
    /<ul class="flex flex-col gap-3 md:hidden">[\s\S]*?<\/ul>/g,
    "",
  );
}

/** 手机卡片列表里文字等于 name 的 <dt> 个数。 */
function dtCountIn(list: string, name: string): number {
  return list.match(new RegExp(`<dt[^>]*>${name}</dt>`, "g"))?.length ?? 0;
}

/** 每张表格的原始 HTML（按文档顺序），用来看单元格里的加粗等样式。 */
function tableHtmls(html: string): string[] {
  return html.match(/<table\b[^>]*>[\s\S]*?<\/table>/g) ?? [];
}

/** 整页所有表格里第一格是合计标签（英文 Total / 中文 总计）的数据行
 *  （按元素取，顺序照文档）。 */
function totalRows(html: string, label = "Total") {
  return tables(html)
    .flatMap((table) => table.rows)
    .filter((row) => row[0] === label);
}

/** 一段 HTML 里弱化说明（<p class="text-sm text-muted-foreground">）的文字，
 *  按元素取、顺序照文档。 */
function notes(fragment: string): string[] {
  return [
    ...fragment.matchAll(
      /<p class="text-sm text-muted-foreground">([^<]*)<\/p>/g,
    ),
  ].map((m) => text(m[1]));
}

/** 每张卡片的标题（<h2>）和它是否标红。 */
function groupTitles(html: string) {
  return [...html.matchAll(/<h2\b([^>]*)>([\s\S]*?)<\/h2>/g)].map((m) => ({
    title: text(m[2]),
    red: m[1].includes("text-destructive"),
  }));
}

/** 「有差异」提示：Alert 的 destructive 色调里带 role="alert" 的那一块，取文字。 */
function diffFlags(html: string): string[] {
  return [
    ...html.matchAll(/<div\b[^>]*role="alert"[^>]*>([\s\S]*?)<\/div><\/div>/g),
  ].map((m) => text(m[1]));
}

/** 标红的差异单元格里的金额（按元素取，顺序照文档）。 */
function redAmounts(html: string): string[] {
  return [
    ...html.matchAll(
      /<span class="font-semibold text-destructive"><span class="tabular-nums">([^<]*)<\/span><\/span>/g,
    ),
  ].map((m) => m[1]);
}

/** 标红的卡片：Card 的边框换成 destructive。 */
function redCards(html: string): number {
  return (
    html.match(/<div class="bg-card border border-border rounded-card p-4 border-destructive">/g)
      ?.length ?? 0
  );
}

describe("对账页：四组三列", () => {
  it("五组标题各出现一次，顺序是 PAYOUT_PENDING、PAIDOUT、Guarantee、Recovery、缺银行账户的待付（按 <h2> 元素）", () => {
    const html = render(CLEAN);

    expect(groupTitles(html).map((group) => group.title)).toEqual([
      "Payouts pending transfer",
      "Paid out",
      "Guarantee",
      "Recovery",
      "Payables waiting on a bank account",
    ]);
  });

  it("表头：PAYOUT_PENDING 四列（Worker 在前），中间三组是账本 / 对照 / 差异三列，缺银行账户的待付是 Worker / 金额两列（按 <th> 元素）", () => {
    const html = render(CLEAN);

    expect(tables(html).map((table) => table.head)).toEqual([
      ["Worker", "Ledger", "Expected", "Difference"],
      ["Ledger", "Expected", "Difference"],
      ["Ledger", "Expected", "Difference"],
      ["Ledger", "Expected", "Difference"],
      ["Worker", "Amount"],
    ]);
    // 金额列右对齐：前四张表各三个金额列 th 带 text-right，最后一张一个。
    const rightAligned = tableHtmls(html).map((table) =>
      table.match(/<th [^>]*class="[^"]*text-right[^"]*"/g),
    );
    expect(rightAligned).toHaveLength(5);
    for (const ths of rightAligned.slice(0, 4)) {
      expect(ths).toHaveLength(3);
    }
    expect(rightAligned[4]).toHaveLength(1);
  });

  it("正常数据：每格金额都是 NZ$ 格式，四组的差异都是 NZ$0.00；缺银行账户的待付是空状态", () => {
    const html = render(CLEAN);

    expect(tables(html).map((table) => table.rows)).toEqual([
      [
        ["Worker 1", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
        ["Total", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
      ],
      [["NZ$60.00", "NZ$60.00", "NZ$0.00"]],
      [["NZ$0.00", "NZ$0.00", "NZ$0.00"]],
      [["NZ$5.00", "NZ$5.00", "NZ$0.00"]],
      [["No pay is waiting on a bank account."]],
    ]);
  });

  it("正常数据：没有「有差异」，五个标题都不标红、没有卡片标红", () => {
    const html = render(CLEAN);

    // 先确认五组标题都在且唯一，否定断言才不会空过。
    expect(groupTitles(html)).toHaveLength(5);
    expect(groupTitles(html).every((group) => group.red)).toBe(false);
    expect(groupTitles(html).filter((group) => group.red)).toHaveLength(0);
    expect(diffFlags(html)).toEqual([]);
    expect(html).not.toContain("Difference found");
    expect(redCards(html)).toBe(0);
  });

  it("没有待转账的 Worker：PAYOUT_PENDING 组只剩总计一行（都是 NZ$0.00）", () => {
    const empty: Reconciliation = {
      ...CLEAN,
      payoutPending: { total: { ...ZERO }, byWorker: [] },
    };

    expect(tables(render(empty))[0].rows).toEqual([
      ["Total", "NZ$0.00", "NZ$0.00", "NZ$0.00"],
    ]);
  });

  it("Worker 显示名字，不显示 id", () => {
    const html = render(CLEAN);

    // 先确认这一行渲染出来了（第一张表的第一行是 Worker 1）。
    expect(tables(html)[0].rows[0][0]).toBe("Worker 1");
    expect(html).not.toContain("worker-1");
    expect(html).not.toContain("worker-2");
  });

  it("PAIDOUT 组有一段说明：老 runPayout 中途失败留下的历史数据（出现且只出现一次）", () => {
    const html = render(CLEAN);

    // 按卡片取：页面还有另一段同样式的说明（缺银行账户的待付那一组）。
    const paidOutCard = cards(html)[1];
    expect(groupTitles(html)[1].title).toBe("Paid out");
    const paidOutNotes = notes(paidOutCard);
    expect(paidOutNotes).toHaveLength(1);
    expect(paidOutNotes[0]).toContain("Run payout that failed halfway");
    expect(paidOutNotes[0]).toContain("no batch record");
    expect(paidOutNotes[0]).toContain("positive difference");
    expect(paidOutNotes[0]).toContain("historical data, not a new problem");
  });

  it("Guarantee 组在表格下面有两行「已退成功 / 处理中 / 失败」：标签和金额按元素各出现一次、按顺序成对（#3335 之二）", () => {
    const html = render(CLEAN);

    // 先确认第三张卡是 Guarantee 组，后面按下标取卡才不会空过。
    expect(groupTitles(html)[2].title).toBe("Guarantee");
    // #3340 双布局：组卡片里嵌着手机卡片（里面也有 dt/dd），剥掉卡片
    // 列表再数这两行的 dt/dd。
    const guaranteeCard = desktopPartOf(cards(html)[2]);
    // 这两行是表格下面的 <dl>（<dt> 标签 + <dd> 金额），恰好两对
    const dts = [...guaranteeCard.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>/g)].map(
      (m) => text(m[1]),
    );
    const dds = [...guaranteeCard.matchAll(/<dd\b[^>]*>([\s\S]*?)<\/dd>/g)].map(
      (m) => text(m[1]),
    );
    expect(dts).toHaveLength(2);
    expect(dds).toHaveLength(2);
    expect(dts).toEqual(["Refunded", "Processing or failed"]);
    // 夹具 12_000 = 9_000 + 3_000：金额分别对应两列，顺序不换。
    expect(dds).toEqual(["NZ$90.00", "NZ$30.00"]);
    // 原来的单行「已赔付给发单方」不再出现（先确认了卡的位置再否定断言）。
    expect(html).not.toContain("Paid to requesters");
  });

  it("页面标题与说明（meta 和 PageHeader）", () => {
    const html = render(CLEAN);

    expect(
      meta({ loaderData: { lang: "en" } } as Parameters<typeof meta>[0])[0]
        .title,
    ).toBe("Reconciliation · Worko");
    expect(html).toContain("<h1 class=\"text-2xl font-semibold\">Reconciliation</h1>");
  });
});

describe("对账页：有差异的组标红", () => {
  it("PAYOUT_PENDING 组有差异：显示且只显示一个「有差异」，这一组标红，其余四组不标红", () => {
    const html = render(PENDING_BROKEN);

    expect(diffFlags(html)).toEqual(["Difference found"]);
    expect(html.match(/Difference found/g)).toHaveLength(1);
    expect(groupTitles(html)).toEqual([
      { title: "Payouts pending transfer", red: true },
      { title: "Paid out", red: false },
      { title: "Guarantee", red: false },
      { title: "Recovery", red: false },
      { title: "Payables waiting on a bank account", red: false },
    ]);
    expect(redCards(html)).toBe(1);
  });

  it("差异金额按 NZ$ 格式显示（负数带负号），不为 0 的差异单元格标红，为 0 的不标红", () => {
    const html = render(PENDING_BROKEN);

    expect(tables(html)[0].rows).toEqual([
      ["Worker 1", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
      ["Worker 2", "NZ$0.00", "NZ$100.00", "-NZ$100.00"],
      ["Total", "NZ$100.00", "NZ$200.00", "-NZ$100.00"],
    ]);
    // 标红的差异单元格恰好两个：worker-2 那行和总计行；其余三组的差异都是 0，不标红。
    // #3340 双布局：手机卡片里还有一份，按容器只数表格里的。
    expect(redAmounts(tableHtmls(html).join(""))).toEqual([
      "-NZ$100.00",
      "-NZ$100.00",
    ]);
    // worker-1 那行的差异是 0：上面标红金额的清单里没有第三项，说明它不标红。
  });

  it("两位 Worker 的差异在总计里相抵（总计是 0）：PAYOUT_PENDING 组照样标红", () => {
    const nettedOut: Reconciliation = {
      ...CLEAN,
      payoutPending: {
        total: { ledger: 10_000, expected: 10_000, diff: 0 },
        byWorker: [
          { workerId: "worker-1", ledger: 0, expected: 10_000, diff: -10_000 },
          { workerId: "worker-2", ledger: 10_000, expected: 0, diff: 10_000 },
        ],
      },
    };

    const html = render(nettedOut);

    expect(diffFlags(html)).toEqual(["Difference found"]);
    expect(groupTitles(html).filter((group) => group.red)).toEqual([
      { title: "Payouts pending transfer", red: true },
    ]);
    expect(tables(html)[0].rows).toEqual([
      ["Worker 1", "NZ$0.00", "NZ$100.00", "-NZ$100.00"],
      ["Worker 2", "NZ$100.00", "NZ$0.00", "NZ$100.00"],
      ["Total", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
    ]);
  });

  it("多扣但汇总后相抵：Recovery 组标红并显示「有差异」（只这一个），组内按名字列出这位 Worker 和多扣的金额，标明「未结 < 0」", () => {
    const html = render(OVER_RECOVERED);

    expect(diffFlags(html)).toEqual(["Difference found"]);
    expect(groupTitles(html)).toEqual([
      { title: "Payouts pending transfer", red: false },
      { title: "Paid out", red: false },
      { title: "Guarantee", red: false },
      { title: "Recovery", red: true },
      { title: "Payables waiting on a bank account", red: false },
    ]);
    expect(redCards(html)).toBe(1);
    // 多扣的 Worker：Recovery 组里多出一张「Worker / 金额」表，一行是名字和金额。
    const all = tables(html);
    expect(all).toHaveLength(6);
    expect(all[4]).toEqual({
      head: ["Worker", "Amount"],
      rows: [["Worker 2", "NZ$8.00"]],
    });
    expect(all[3].rows).toEqual([["NZ$5.00", "NZ$5.00", "NZ$0.00"]]);

    const subtitles = [
      ...html.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/g),
    ].map((m) => text(m[1]));
    expect(subtitles).toEqual(["Outstanding < 0"]);
    // 名字出现、id 不出现。
    expect(html).not.toContain("worker-2");
    // 名字下面的说明也在。
    expect(html).toContain("More was deducted from these Workers");
  });

  it("没有多扣的 Worker：Recovery 组里没有「未结 < 0」这一块", () => {
    const html = render(CLEAN);

    // 五张表：四组各一张，加缺银行账户的待付那张。
    expect(tables(html)).toHaveLength(5);
    expect(html).not.toContain("Outstanding &lt; 0");
    expect(html).not.toContain("<h3");
  });

  it("PAIDOUT 组自己的差异不为 0：这一组标红，差异金额标红", () => {
    const paidOutOff: Reconciliation = {
      ...CLEAN,
      paidOut: { ledger: 6_000, expected: 0, diff: 6_000 },
    };

    const html = render(paidOutOff);

    expect(diffFlags(html)).toEqual(["Difference found"]);
    expect(groupTitles(html).filter((group) => group.red)).toEqual([
      { title: "Paid out", red: true },
    ]);
    expect(tables(html)[1].rows).toEqual([["NZ$60.00", "NZ$0.00", "NZ$60.00"]]);
    // #3340 双布局：标红金额表格、卡片各一份，按容器只数表格里的。
    expect(redAmounts(tableHtmls(html).join(""))).toEqual(["NZ$60.00"]);
    const paidOutCards = cardListsOf(html);
    expect(paidOutCards).toHaveLength(4); // 四组各一份列表，paidOut 是第 2 份
    expect(paidOutCards[1]).toContain("font-semibold text-destructive");
  });

  it("Guarantee 组自己的差异不为 0：这一组标红，差异金额标红，其余三组不标红", () => {
    const guaranteeOff: Reconciliation = {
      ...CLEAN,
      guarantee: { ledger: 2_500, expected: 5_000, diff: -2_500, paidToRequesters: 0, refundedToRequesters: 0, pendingToRequesters: 0 },
    };

    const html = render(guaranteeOff);

    expect(diffFlags(html)).toEqual(["Difference found"]);
    expect(groupTitles(html).filter((group) => group.red)).toEqual([
      { title: "Guarantee", red: true },
    ]);
    expect(tables(html)[2].rows).toEqual([
      ["NZ$25.00", "NZ$50.00", "-NZ$25.00"],
    ]);
    // #3340 双布局：标红金额表格、卡片各一份，按容器只数表格里的。
    expect(redAmounts(tableHtmls(html).join(""))).toEqual(["-NZ$25.00"]);
  });
});

describe("对账页：手机卡片（#3340）", () => {
  it("每组一份卡片列表：三列组卡片里是 账本 / 对照 / 差异 三个标签，金额都带 NZ$（按元素）", () => {
    const html = render(CLEAN);

    const lists = cardListsOf(html);
    // 四份列表：待转账（Worker + 总计各一张卡）、已打款、Guarantee、
    // Recovery；缺银行账户的待付是空组，没有卡片列表（空态文案单独
    // 补，见下面用例）。
    expect(lists).toHaveLength(4);
    for (const list of lists.slice(1)) {
      expect(dtCountIn(list, "Ledger")).toBe(1);
      expect(dtCountIn(list, "Expected")).toBe(1);
      expect(dtCountIn(list, "Difference")).toBe(1);
      expect(list).toContain("NZ$");
    }
    // 待转账列表每位 Worker 与总计各一张卡，字段同名。
    expect(dtCountIn(lists[0]!, "Ledger")).toBe(2);
    expect(dtCountIn(lists[0]!, "Expected")).toBe(2);
    expect(dtCountIn(lists[0]!, "Difference")).toBe(2);
  });

  it("差异非 0 时卡片里的差异金额也标红（Worker 行与总计行），差异为 0 的卡不标红", () => {
    const html = render(PENDING_BROKEN);

    const pendingList = cardListsOf(html)[0]!;
    // 三张卡：Worker 1（差异 0）、Worker 2（-NZ$100.00）、总计（-NZ$100.00）。
    const items = pendingList.split(/(?=<li>)/);
    expect(items).toHaveLength(3);
    // 标红的差异串在卡片里恰好两处，都是 -NZ$100.00；Worker 1 那张没有。
    expect(redAmounts(pendingList)).toEqual(["-NZ$100.00", "-NZ$100.00"]);
    const worker1Card = items.find((item) => item.includes(">Worker 1<"));
    expect(worker1Card).toBeDefined();
    expect(worker1Card!).not.toContain("font-semibold");
  });

  it("总计卡的标题与金额都加粗，Worker 卡不加粗（与桌面表格的 totalBold 同一口径）", () => {
    const html = render(PENDING_BROKEN);

    const items = cardListsOf(html)[0]!.split(/(?=<li>)/);
    const totalCard = items.find((item) => item.includes(">Total<"));
    expect(totalCard).toBeDefined();
    // 加粗：标题、账本、对照各一层；差异是 totalBold 再包一层
    // font-semibold、里面才是标红串，所以明面上的 font-semibold 是 4 层。
    expect(totalCard!.match(/<span class="font-semibold">/g)).toHaveLength(4);
    expect(
      totalCard!.match(/<span class="font-semibold text-destructive">/g),
    ).toHaveLength(1);
    // 对照：Worker 卡一张都没有加粗。
    const worker2Card = items.find((item) => item.includes(">Worker 2<"));
    expect(worker2Card).toBeDefined();
    expect(worker2Card!.match(/font-semibold/g)).toHaveLength(1); // 只标红的差异
  });

  it("缺银行账户的待付卡片：每位 Worker 一张（名字标题 + 金额行），合计行标题与金额都加粗", () => {
    const html = render(MISSING_ACCOUNT);

    const lists = cardListsOf(html);
    expect(lists).toHaveLength(5); // 四组 + 缺银行账户的待付
    const items = lists[4]!.split(/(?=<li>)/);
    expect(items).toHaveLength(3);
    expect(items[0]).toContain(">Worker 1<");
    expect(items[0]).toContain("NZ$120.00");
    expect(items[1]).toContain(">Worker 2<");
    expect(items[1]).toContain("NZ$55.00");
    expect(dtCountIn(lists[4]!, "Amount")).toBe(3);
    // 合计卡标题与金额各一层加粗；Worker 卡没有加粗、也不标红。
    expect(items[2]).toContain(">Total<");
    expect(items[2]!.match(/<span class="font-semibold">/g)).toHaveLength(2);
    expect(items[0]).not.toContain("font-semibold");
    expect(lists[4]).not.toContain("text-destructive");
  });

  it("「未结 < 0」的 Worker 也有手机卡片（名字标题 + 金额），在 Recovery 组里", () => {
    const html = render(OVER_RECOVERED);

    const lists = cardListsOf(html);
    expect(lists).toHaveLength(5); // 四组 + 未结 < 0
    expect(dtCountIn(lists[4]!, "Amount")).toBe(1);
    expect(lists[4]).toContain(">Worker 2<");
    expect(lists[4]).toContain("NZ$8.00");
    // 说明文字（h3 与弱化说明）不进卡片：组里只有一份。
    expect(lists[4]).not.toContain("<h3");
  });

  it("缺银行账户的待付是空组：手机段只补一份空态文案、没有卡片列表；桌面表格的空态行照旧", () => {
    const html = render(CLEAN);

    expect(cardListsOf(html)).toHaveLength(4);
    expect(
      html.match(
        /<p class="text-sm text-muted-foreground md:hidden">No pay is waiting on a bank account\.<\/p>/g,
      ),
    ).toHaveLength(1);
    // 桌面表格的空态行仍在（hidden md:block 的容器里，md 以上可见）。
    expect(tables(html)[4].rows).toEqual([
      ["No pay is waiting on a bank account."],
    ]);
  });

  it("zh-CN：卡片标签与表格列头同 key（账本 / 对照 / 差异、金额）", () => {
    const html = render(MISSING_ACCOUNT, "zh-CN");

    const lists = cardListsOf(html);
    expect(dtCountIn(lists[0]!, "账本")).toBe(2);
    expect(dtCountIn(lists[0]!, "对照")).toBe(2);
    expect(dtCountIn(lists[0]!, "差异")).toBe(2);
    expect(dtCountIn(lists[1]!, "差异")).toBe(1);
    expect(dtCountIn(lists[4]!, "金额")).toBe(3);
    expect(lists[0]).toContain("总计");
  });
});

describe("对账页：缺银行账户的待付（#1448）", () => {
  it("Recovery 之后多一组：每位缺账户的 Worker 一行（显示名、金额），末行是合计；合计行加粗，Worker 行不加粗", () => {
    const html = render(MISSING_ACCOUNT);

    expect(groupTitles(html).map((group) => group.title)).toEqual([
      "Payouts pending transfer",
      "Paid out",
      "Guarantee",
      "Recovery",
      "Payables waiting on a bank account",
    ]);
    // 四组各一张，加这一组一张（这份数据里没有多扣的 Worker）。
    const all = tables(html);
    expect(all).toHaveLength(5);
    expect(all[4]).toEqual({
      head: ["Worker", "Amount"],
      rows: [
        ["Worker 1", "NZ$120.00"],
        ["Worker 2", "NZ$55.00"],
        ["Total", "NZ$175.00"],
      ],
    });
    // 合计取 reconcile 算好的 total；整页的合计行只有 PAYOUT_PENDING 的总计
    // 和这一行。
    expect(totalRows(html)).toEqual([
      ["Total", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
      ["Total", "NZ$175.00"],
    ]);
    // 前四组照旧（多出来的这一组不改它们的数据）。
    expect(all[0].rows).toEqual([
      ["Worker 1", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
      ["Total", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
    ]);
    expect(all[3].rows).toEqual([["NZ$5.00", "NZ$5.00", "NZ$0.00"]]);
    // 加粗：表格四行（表头 + 两位 Worker + 合计），只有合计那一行的两格
    // 带 font-semibold。
    const rowHtmls = [
      ...tableHtmls(html)[4].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g),
    ].map((m) => m[1]);
    expect(rowHtmls).toHaveLength(4);
    expect(rowHtmls[3].match(/<span class="font-semibold">/g)).toHaveLength(2);
    for (const row of rowHtmls.slice(1, 3)) {
      expect(row).not.toContain("font-semibold");
    }
  });

  it("只显示名字，不显示 id；说明文字在卡片里出现且只出现一次", () => {
    const html = render(MISSING_ACCOUNT);

    // 先确认两位 Worker 的行都在（上面一张表的第 5、6 行），id 不出现。
    expect(tables(html)[4].rows.slice(0, 2)).toEqual([
      ["Worker 1", "NZ$120.00"],
      ["Worker 2", "NZ$55.00"],
    ]);
    expect(html).not.toContain("worker-1");
    expect(html).not.toContain("worker-2");
    // 说明在这一张卡片里出现且只出现一次，整句一致。
    const groupNotes = notes(cards(html)[4]);
    expect(groupNotes).toHaveLength(1);
    expect(groupNotes[0]).toBe(
      "These Workers have money payable but no bank account, so they aren't included in any payout batch. Their pay stays payable and joins the next payout once they add an account.",
    );
  });

  it("没有缺账户的 Worker：空状态文案，没有合计行；这一组的卡片、标题照旧存在", () => {
    const html = render(CLEAN);

    expect(tables(html)).toHaveLength(5);
    expect(tables(html)[4]).toEqual({
      head: ["Worker", "Amount"],
      rows: [["No pay is waiting on a bank account."]],
    });
    // 合计只在有行的时候出现：整页第一格是「Total」的行只有 PAYOUT_PENDING
    // 的总计那一行。
    expect(totalRows(html)).toEqual([
      ["Total", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
    ]);
  });

  it("只是清单、不参与对账：有缺账户的待付时这一组不标红、没有「有差异」；别的组有差异时也不会多出一个", () => {
    // 四组都对得上：整页没有「有差异」。
    const clean = render(MISSING_ACCOUNT);
    expect(groupTitles(clean)[4]).toEqual({
      title: "Payables waiting on a bank account",
      red: false,
    });
    expect(redCards(clean)).toBe(0);
    expect(diffFlags(clean)).toEqual([]);
    expect(clean).not.toContain("Difference found");

    // PAYOUT_PENDING 组有差异：整页只有它的那一个「有差异」。
    const broken: Reconciliation = {
      ...PENDING_BROKEN,
      missingBankAccount: MISSING_ACCOUNT.missingBankAccount,
    };
    const html = render(broken);
    expect(diffFlags(html)).toEqual(["Difference found"]);
    expect(html.match(/Difference found/g)).toHaveLength(1);
    expect(groupTitles(html)).toEqual([
      { title: "Payouts pending transfer", red: true },
      { title: "Paid out", red: false },
      { title: "Guarantee", red: false },
      { title: "Recovery", red: false },
      { title: "Payables waiting on a bank account", red: false },
    ]);
    expect(redCards(html)).toBe(1);
  });

  it("zh-CN：标题、表头、合计都是中文，说明和空状态是中文", () => {
    const html = render(MISSING_ACCOUNT, "zh-CN");

    expect(groupTitles(html)[4].title).toBe("缺银行账户的待付");
    expect(tables(html)[4]).toEqual({
      head: ["工人", "金额"],
      rows: [
        ["工人 1", "NZ$120.00"],
        ["工人 2", "NZ$55.00"],
        ["总计", "NZ$175.00"],
      ],
    });
    const zhNotes = notes(cards(html)[4]);
    expect(zhNotes).toHaveLength(1);
    expect(zhNotes[0]).toBe(
      "这些工人有待打款余额，但没有填写银行账户，不计入任何打款批次；补填后随下一次打款一起转出。",
    );
    expect(totalRows(html, "总计")).toEqual([
      ["总计", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
      ["总计", "NZ$175.00"],
    ]);
    const empty = render(CLEAN, "zh-CN");
    expect(tables(empty)[4]).toEqual({
      head: ["工人", "金额"],
      rows: [["没有缺银行账户的待付。"]],
    });
  });
});

describe("对账页：zh-CN", () => {
  it("标题、表头、总计都是中文；Recovery、Guarantee 保留英文", () => {
    const html = render(CLEAN, "zh-CN");

    expect(html).toContain("<h1 class=\"text-2xl font-semibold\">对账</h1>");
    expect(groupTitles(html).map((group) => group.title)).toEqual([
      "待转账的打款",
      "已打款",
      "Guarantee",
      "Recovery",
      "缺银行账户的待付",
    ]);
    expect(tables(html)[0]).toEqual({
      head: ["工人", "账本", "对照", "差异"],
      rows: [
        ["工人 1", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
        ["总计", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
      ],
    });
  });

  it("有差异时显示「有差异」，多扣的 Worker 标明「未结 < 0」", () => {
    const html = render(OVER_RECOVERED, "zh-CN");

    expect(diffFlags(html)).toEqual(["有差异"]);
    expect(groupTitles(html).filter((group) => group.red)).toEqual([
      { title: "Recovery", red: true },
    ]);
    expect(tables(html)[4]).toEqual({
      head: ["工人", "金额"],
      rows: [["工人 2", "NZ$8.00"]],
    });
    expect(
      [...html.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/g)].map((m) => text(m[1])),
    ).toEqual(["未结 < 0"]);
    expect(html).not.toContain("worker-2");
  });

  it("Guarantee 组同一处显示中文标签「已退成功 / 处理中 / 失败」，金额照旧（#3335 之二）", () => {
    const html = render(CLEAN, "zh-CN");

    expect(groupTitles(html)[2].title).toBe("Guarantee");
    // #3340 双布局：同上，剥掉组卡片里嵌的手机卡片列表再数 dt/dd。
    const guaranteeCard = desktopPartOf(cards(html)[2]);
    const dts = [...guaranteeCard.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>/g)].map(
      (m) => text(m[1]),
    );
    const dds = [...guaranteeCard.matchAll(/<dd\b[^>]*>([\s\S]*?)<\/dd>/g)].map(
      (m) => text(m[1]),
    );
    expect(dts).toHaveLength(2);
    expect(dds).toHaveLength(2);
    expect(dts).toEqual(["已退成功", "处理中 / 失败"]);
    expect(dds).toEqual(["NZ$90.00", "NZ$30.00"]);
    // 原来的单行「已赔付给发单方」不再出现。
    expect(html).not.toContain("已赔付给发单方");
  });
});

// 名字口径（#1689）：三处 Worker 名（PAYOUT_PENDING 按 Worker 分行、
// Recovery 的「未结 < 0」、缺银行账户的待付）都按 loader 下发的
// workerNames 逐格渲染——有 displayName 的姓名、非种子无显示名的 id
// 本身都要原样出现，不出现「Unknown user」。取名顺序的选择逻辑在
// loader 测试（operator.reconciliation.test.ts）与 helper 测试覆盖。
describe("对账页：名字口径（#1689）", () => {
  it("PAYOUT_PENDING 按 Worker 分行（数据行首格）：displayName 与 id 本身都按下发值渲染", () => {
    const withName = render(CLEAN, "en", { "worker-1": "王大锤" });

    expect(tables(withName)[0].rows.map((row) => row[0])).toEqual([
      "王大锤",
      "Total",
    ]);
    expect(withName).not.toContain("Unknown user");

    const fallback = render(CLEAN, "en", { "worker-1": "w-x" });

    expect(tables(fallback)[0].rows.map((row) => row[0])).toEqual([
      "w-x",
      "Total",
    ]);
    expect(fallback).not.toContain("Unknown user");
  });

  it("Recovery 的「未结 < 0」（工人金额表首格）：displayName 与 id 本身都按下发值渲染", () => {
    const withName = render(OVER_RECOVERED, "en", { "worker-2": "王大锤" });

    expect(tables(withName)[4].head).toEqual(["Worker", "Amount"]);
    expect(tables(withName)[4].rows.map((row) => row[0])).toEqual(["王大锤"]);
    expect(withName).not.toContain("Unknown user");

    const fallback = render(OVER_RECOVERED, "en", { "worker-2": "w-x" });

    expect(tables(fallback)[4].rows.map((row) => row[0])).toEqual(["w-x"]);
    expect(fallback).not.toContain("Unknown user");
  });

  it("缺银行账户的待付（工人金额表首格）：displayName 与 id 本身都按下发值渲染", () => {
    const withName = render(MISSING_ACCOUNT, "en", {
      "worker-1": "王大锤",
      "worker-2": "Worker 2",
    });

    expect(tables(withName)[4].head).toEqual(["Worker", "Amount"]);
    expect(tables(withName)[4].rows.map((row) => row[0])).toEqual([
      "王大锤",
      "Worker 2",
      "Total",
    ]);
    expect(withName).not.toContain("Unknown user");

    const fallback = render(MISSING_ACCOUNT, "en", {
      "worker-1": "w-x",
      "worker-2": "w-y",
    });

    expect(tables(fallback)[4].rows.map((row) => row[0])).toEqual([
      "w-x",
      "w-y",
      "Total",
    ]);
    expect(fallback).not.toContain("Unknown user");
  });
});
