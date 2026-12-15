// 对账页渲染测试（#1498，#1446 拆 2/2）：四组的标题与三列表头、金额带
// NZ$ 前缀、Worker 显示名字不显示 id、PAIDOUT 说明、有差异的组标红并显示
// 「有差异」、Recovery 组列出「未结 < 0」的 Worker。写法照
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

/** 正常数据：四组都对得上。 */
const CLEAN: Reconciliation = {
  payoutPending: {
    total: { ledger: 10_000, expected: 10_000, diff: 0 },
    byWorker: [{ workerId: "worker-1", ledger: 10_000, expected: 10_000, diff: 0 }],
  },
  paidOut: { ledger: 6_000, expected: 6_000, diff: 0 },
  guarantee: { ...ZERO },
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

function render(data: LoaderData["reconciliation"], lang: Lang = "en"): string {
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
            // 显示名由 loader 下发；这里手造，和字典里的预置名字一致。
            workerNames:
              lang === "en"
                ? { "worker-1": "Worker 1", "worker-2": "Worker 2" }
                : { "worker-1": "工人 1", "worker-2": "工人 2" },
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
  it("四组标题各出现一次，顺序是 PAYOUT_PENDING、PAIDOUT、Guarantee、Recovery（按 <h2> 元素）", () => {
    const html = render(CLEAN);

    expect(groupTitles(html).map((group) => group.title)).toEqual([
      "Payouts pending transfer",
      "Paid out",
      "Guarantee",
      "Recovery",
    ]);
  });

  it("表头：PAYOUT_PENDING 四列（Worker 在前），其余三组都是账本 / 对照 / 差异三列（按 <th> 元素）", () => {
    const html = render(CLEAN);

    expect(tables(html).map((table) => table.head)).toEqual([
      ["Worker", "Ledger", "Expected", "Difference"],
      ["Ledger", "Expected", "Difference"],
      ["Ledger", "Expected", "Difference"],
      ["Ledger", "Expected", "Difference"],
    ]);
    // 金额列右对齐：每张表的金额列 th 都带 text-right。
    for (const table of html.match(/<table\b[^>]*>[\s\S]*?<\/table>/g) ?? []) {
      expect(table.match(/<th [^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(
        3,
      );
    }
  });

  it("正常数据：每格金额都是 NZ$ 格式，四组的差异都是 NZ$0.00", () => {
    const html = render(CLEAN);

    expect(tables(html).map((table) => table.rows)).toEqual([
      [
        ["Worker 1", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
        ["Total", "NZ$100.00", "NZ$100.00", "NZ$0.00"],
      ],
      [["NZ$60.00", "NZ$60.00", "NZ$0.00"]],
      [["NZ$0.00", "NZ$0.00", "NZ$0.00"]],
      [["NZ$5.00", "NZ$5.00", "NZ$0.00"]],
    ]);
  });

  it("正常数据：没有「有差异」，四个标题都不标红、没有卡片标红", () => {
    const html = render(CLEAN);

    // 先确认四组标题都在且唯一，否定断言才不会空过。
    expect(groupTitles(html)).toHaveLength(4);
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

    const notes = [
      ...html.matchAll(/<p class="text-sm text-muted-foreground">([^<]*)<\/p>/g),
    ].map((m) => m[1]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("Run payout that failed halfway");
    expect(notes[0]).toContain("no batch record");
    expect(notes[0]).toContain("positive difference");
    expect(notes[0]).toContain("historical data, not a new problem");
  });

  it("页面标题与说明（meta 和 PageHeader）", () => {
    const html = render(CLEAN);

    expect(
      meta({ loaderData: { lang: "en" } } as Parameters<typeof meta>[0])[0]
        .title,
    ).toBe("Reconciliation · Labors");
    expect(html).toContain("<h1 class=\"text-2xl font-semibold\">Reconciliation</h1>");
  });
});

describe("对账页：有差异的组标红", () => {
  it("PAYOUT_PENDING 组有差异：显示且只显示一个「有差异」，这一组标红，其余三组不标红", () => {
    const html = render(PENDING_BROKEN);

    expect(diffFlags(html)).toEqual(["Difference found"]);
    expect(html.match(/Difference found/g)).toHaveLength(1);
    expect(groupTitles(html)).toEqual([
      { title: "Payouts pending transfer", red: true },
      { title: "Paid out", red: false },
      { title: "Guarantee", red: false },
      { title: "Recovery", red: false },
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
    expect(redAmounts(html)).toEqual(["-NZ$100.00", "-NZ$100.00"]);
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
    ]);
    expect(redCards(html)).toBe(1);
    // 多扣的 Worker：Recovery 组里多出一张「Worker / 金额」表，一行是名字和金额。
    const all = tables(html);
    expect(all).toHaveLength(5);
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

    expect(tables(html)).toHaveLength(4);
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
    expect(redAmounts(html)).toEqual(["NZ$60.00"]);
  });

  it("Guarantee 组自己的差异不为 0：这一组标红，差异金额标红，其余三组不标红", () => {
    const guaranteeOff: Reconciliation = {
      ...CLEAN,
      guarantee: { ledger: 2_500, expected: 5_000, diff: -2_500 },
    };

    const html = render(guaranteeOff);

    expect(diffFlags(html)).toEqual(["Difference found"]);
    expect(groupTitles(html).filter((group) => group.red)).toEqual([
      { title: "Guarantee", red: true },
    ]);
    expect(tables(html)[2].rows).toEqual([
      ["NZ$25.00", "NZ$50.00", "-NZ$25.00"],
    ]);
    expect(redAmounts(html)).toEqual(["-NZ$25.00"]);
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
});
