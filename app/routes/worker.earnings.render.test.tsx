// Worker「收入」页的渲染测试（#686 拆 1/3）：五个汇总数各有标签与 NZ$
// 金额（#1705 起含「转账中」，总是显示）；未结 Recovery 为 0 时不渲染
// 这一项与扣回提示（#686 口径），> 0 时出现并显示下一次扣回额；按单
// 列表（#1706）每行显示 Job 标题、金额（#2811 起是这一单进账的金额，
// 下方小字逐行列出非 0 分项，之和等于行金额；#3446 起返修费与 Dispute
// 裁决单独成项、不再落「其他调整」）与资金状态徽章；标题下有
// 口径说明（#2811：Recovery 扣回在打款批次里扣、不在按单列出；#3446 起
// 写明返修费与 Dispute 裁决的含义）；行金额
// 不按 Recovery 扣减（#1707：Recovery 只在汇总卡里单独显示）；Payout
// 记录列出日期与实付，「本次扣回」列只在至少一行带扣回时出现，状态列
// 常驻（#1705：待转账 / 已转账，失败行 loader 不会下发）；没有记录时
// 显示空状态。en / zh-CN 都测。
// 写法照 app/routes/worker.assignments.render.test.tsx（createRoutesStub
// + 两层 hydrationData + renderToStaticMarkup 查串），布局与页面两层
// 一起挂进 stub。#1706 起页面有两个表，行 / 表头断言各按小节标题锚定，
// 不在整页里数 <tr>（#1101）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import WorkerLayout from "./worker";
import WorkerEarningsPage from "./worker.earnings";
import type { Lang } from "../i18n";

// 与 worker.earnings.tsx loader 下发的结构一致（recovered 有才写）。
type PayoutRow = {
  id: string;
  at: string;
  amount: number;
  recovered?: number;
  status: "pending" | "paid";
};

type AssignmentFundRow = {
  jobId: string;
  title: string;
  amount: number;
  breakdown: {
    jobPrice: number;
    variation: number;
    callOutFee: number;
    repairFee: number;
    dispute: number;
    other: number;
  };
  status: "locked" | "payable" | "inTransfer" | "paid";
};

type EarningsData = {
  lang?: Lang;
  locked?: number;
  payable?: number;
  inTransfer?: number;
  recoveryOutstanding?: number;
  recoveryNextDeduction?: number;
  paidTotal?: number;
  payouts?: PayoutRow[];
  assignmentFunds?: AssignmentFundRow[];
};

function renderEarnings(data: EarningsData = {}): string {
  const lang = data.lang ?? "en";
  const Stub = createRoutesStub([
    {
      id: "routes/worker",
      path: "/worker",
      Component: WorkerLayout,
      children: [
        {
          id: "routes/worker.earnings",
          path: "earnings",
          Component: WorkerEarningsPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/worker/earnings"]}
      hydrationData={{
        loaderData: {
          "routes/worker": { lang },
          "routes/worker.earnings": {
            lang,
            locked: data.locked ?? 12_000,
            payable: data.payable ?? 8_000,
            inTransfer: data.inTransfer ?? 0,
            recoveryOutstanding: data.recoveryOutstanding ?? 0,
            recoveryNextDeduction: data.recoveryNextDeduction ?? 0,
            paidTotal: data.paidTotal ?? 0,
            payouts: data.payouts ?? [],
            assignmentFunds: data.assignmentFunds ?? [],
          },
        },
      }}
    />,
  );
}

function stripTags(markup: string): string {
  return markup.replace(/<[^>]+>/g, "");
}

/** 汇总卡逐张取（Card 的 div）：标签与金额在同一张卡里比对，不在整段
 *  HTML 里搜字（#1101）。锚定 rounded-card：外壳与导航不会出现这个类。 */
function statCards(html: string): string[] {
  return [
    ...html.matchAll(
      /<div class="bg-card border border-border rounded-card p-4 [^"]*">([\s\S]*?)<\/div>/g,
    ),
  ].map((card) => stripTags(card[1]!));
}

/** 按小节标题截取该 <section> 的片段：页面有两个表（按单列表 / 打款
 *  记录），行与表头断言各取各的，不在整页里数 <tr> / 搜 <th>（#1101）。 */
function sectionOf(html: string, heading: string): string {
  const sections = html.match(/<section\b[\s\S]*?<\/section>/g) ?? [];
  const found = sections.find((s) => s.includes(heading));
  if (!found) {
    throw new Error(`section not found: ${heading}`);
  }
  return found;
}

/** 打款记录表的每行单元格文本（<td> 逐个取）。 */
function historyRows(html: string): string[][] {
  return [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)]
    .map((row) =>
      [...row[1]!.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((cell) =>
        stripTags(cell[1]!),
      ),
    )
    .filter((cells) => cells.length > 0);
}

/** 表头文本（<th> 逐个取）。 */
function headerTexts(html: string): string[] {
  return [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((match) =>
    stripTags(match[1]!),
  );
}

/** 只有 Job 价格一项分价的按单行（#2811：金额单元格含金额与分项小字）。 */
function priceOnlyRow(
  title: string,
  cents: number,
  status: AssignmentFundRow["status"],
): AssignmentFundRow {
  return {
    jobId: `job-${title}`,
    title,
    amount: cents,
    breakdown: { jobPrice: cents, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 },
    status,
  };
}

describe("/worker/earnings 渲染（en）", () => {
  it("页头标题与五个汇总数的标签、金额（转账中总是显示，含 NZ$0.00）", () => {
    const html = renderEarnings({
      locked: 12_000,
      payable: 8_000,
      inTransfer: 6_000,
      paidTotal: 20_000,
    });
    expect(html).toContain("Earnings");
    const cards = statCards(html);
    expect(cards).toHaveLength(4);
    expect(cards[0]).toContain("Locked in assignments");
    expect(cards[0]).toContain("NZ$120.00");
    expect(cards[1]).toContain("Ready for payout");
    expect(cards[1]).toContain("NZ$80.00");
    // 「转账中」卡按卡片元素断言（#1705）
    expect(cards[2]).toContain("In transfer");
    expect(cards[2]).toContain("NZ$60.00");
    expect(cards[3]).toContain("Total paid out");
    expect(cards[3]).toContain("NZ$200.00");
  });

  it("转账中为 0：同样显示这一张卡（#1705）", () => {
    const html = renderEarnings({ inTransfer: 0 });

    const cards = statCards(html);
    expect(cards).toHaveLength(4);
    expect(cards[2]).toContain("In transfer");
    expect(cards[2]).toContain("NZ$0.00");
  });

  it("未结 Recovery 为 0：不渲染这一项与扣回提示（标题与金额都不出现）", () => {
    const html = renderEarnings({ recoveryOutstanding: 0 });

    expect(html).not.toContain("Outstanding Recovery");
    expect(html).not.toContain("Your next payout will deduct");
  });

  it("未结 Recovery > 0：出现这一项与下一次扣回额", () => {
    const html = renderEarnings({
      recoveryOutstanding: 8_000,
      recoveryNextDeduction: 4_000,
    });

    expect(html).toContain("Outstanding Recovery");
    expect(html).toContain("NZ$80.00");
    expect(html).toContain("Your next payout will deduct");
    expect(html).toContain("NZ$40.00");
  });

  it("Payout 记录：日期、实付、「本次扣回」与状态列（状态常驻，待转账 / 已转账，#1705）", () => {
    const html = renderEarnings({
      payouts: [
        { id: "line-1", at: "10 Jan 2027, 9:00 am", amount: 6_000, recovered: 6_000, status: "pending" },
        { id: "po-1", at: "3 Jan 2027, 9:00 am", amount: 5_000, status: "paid" },
      ],
    });
    const history = sectionOf(html, "Payout history");

    expect(html).toContain("Payout history");
    expect(headerTexts(history)).toContain("Date");
    expect(headerTexts(history)).toContain("Amount paid");
    expect(headerTexts(history)).toContain("Recovered");
    expect(headerTexts(history)).toContain("Status");
    expect(historyRows(history)).toHaveLength(2);
    expect(historyRows(history)[0]).toEqual([
      "10 Jan 2027, 9:00 am",
      "NZ$60.00",
      "NZ$60.00",
      "Pending transfer",
    ]);
    expect(historyRows(history)[1]).toEqual([
      "3 Jan 2027, 9:00 am",
      "NZ$50.00",
      "—",
      "Transferred",
    ]);
  });

  it("Payout 记录：失败状态不在页面上（loader 不下发失败行；先断言行数恰好是预期，#1705）", () => {
    const html = renderEarnings({
      payouts: [
        { id: "line-1", at: "10 Jan 2027, 9:00 am", amount: 6_000, status: "pending" },
        { id: "po-1", at: "3 Jan 2027, 9:00 am", amount: 5_000, status: "paid" },
      ],
    });
    const history = sectionOf(html, "Payout history");

    expect(historyRows(history)).toHaveLength(2);
    // 状态列在行尾，两行各有一个状态值，没有失败状态
    expect(historyRows(history).map((cells) => cells.at(-1))).toEqual([
      "Pending transfer",
      "Transferred",
    ]);
    expect(html).not.toContain("Failed");
  });

  it("按单列表：每行 Job 标题、金额（列名 Amount to you）与四种资金状态徽章（#1706、#2811）", () => {
    const html = renderEarnings({
      assignmentFunds: [
        priceOnlyRow("Garden tidy-up", 12_000, "locked"),
        priceOnlyRow("Fix leaking tap", 8_000, "payable"),
        priceOnlyRow("Move a sofa", 9_000, "inTransfer"),
        priceOnlyRow("Move packed boxes", 7_000, "paid"),
      ],
    });
    const list = sectionOf(html, "Funds by assignment");

    // 表头与每行的标题 / 金额（含分项小字）/ 徽章文字按单元格断言
    // （徽章的 svg 已剥掉，文字在 td 里），不在整页 HTML 里搜字（#1101）。
    expect(headerTexts(list)).toEqual(["Job", "Amount to you", "Status"]);
    expect(historyRows(list)).toEqual([
      ["Garden tidy-up", "NZ$120.00Job price NZ$120.00", "Locked"],
      ["Fix leaking tap", "NZ$80.00Job price NZ$80.00", "Ready for payout"],
      ["Move a sofa", "NZ$90.00Job price NZ$90.00", "In transfer"],
      ["Move packed boxes", "NZ$70.00Job price NZ$70.00", "Paid out"],
    ]);

    // 徽章色调也断言（MASTER.md 第 7 节：状态 = 颜色 + 图标 + 文字）：
    // FUND_BADGE_STATUS 把资金状态映射错时文字不变、只有色调变，光看
    // 单元格文字抓不住。locked 中性 / payable 信息 / inTransfer 警告 /
    // paid 成功（status-badge.tsx 的 STATUS_META）。
    const badgeClass = (label: string): string => {
      const badges = [
        ...list.matchAll(/<span class="([^"]*)"[^>]*>([\s\S]*?)<\/span>/g),
      ].filter((badge) => stripTags(badge[2]!).includes(label));
      if (badges.length !== 1) {
        throw new Error(`badge not unique: ${label}`);
      }
      return badges[0]![1]!;
    };
    expect(badgeClass("Locked")).toContain("bg-muted");
    expect(badgeClass("Ready for payout")).toContain("bg-info-soft");
    expect(badgeClass("In transfer")).toContain("bg-warning-soft");
    expect(badgeClass("Paid out")).toContain("bg-success-soft");
  });

  it("按单列表：金额列头「Amount to you」可折行，iPhone 15 下表格不被表头撑宽（#2811）", () => {
    const html = renderEarnings({
      assignmentFunds: [priceOnlyRow("Fix leaking tap", 8_000, "payable")],
    });
    const list = sectionOf(html, "Funds by assignment");
    // DataTable 窄屏表头 nowrap；「Amount to you」不折时列宽 125px，393
    // 宽下表格 380px > 容器 357px，状态徽章被截。列头文字包一层
    // whitespace-normal，窄屏折成两行。
    const amountHeader = [...list.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)]
      .map((th) => th[1]!)
      .find((inner) => stripTags(inner) === "Amount to you");
    expect(amountHeader).toMatch(
      /<span class="[^"]*whitespace-normal[^"]*">Amount to you<\/span>/,
    );
  });

  it("按单列表：Variation 行金额下方列出 Job 价格与 Variation 两项分项（#2811）", () => {
    const html = renderEarnings({
      assignmentFunds: [
        {
          jobId: "job-1",
          title: "Garden tidy-up",
          // UAT X15 的例子：Job NZ$150 加 Variation NZ$20，行金额 NZ$170。
          amount: 17_000,
          breakdown: { jobPrice: 15_000, variation: 2_000, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 },
          status: "payable",
        },
      ],
    });
    const list = sectionOf(html, "Funds by assignment");

    const rows = historyRows(list);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual([
      "Garden tidy-up",
      "NZ$170.00Job price NZ$150.00Variation NZ$20.00",
      "Ready for payout",
    ]);
    // 分项为 0 的不显示。
    expect(rows[0]![1]).not.toContain("Call-out Fee");
    expect(rows[0]![1]).not.toContain("Other adjustments");
  });

  it("按单列表：分项行不整行 nowrap，窄屏可在标签与金额之间折行（#2811 验收：不撑宽表格）", () => {
    const html = renderEarnings({
      assignmentFunds: [
        {
          jobId: "job-1",
          title: "Garden tidy-up",
          amount: 17_000,
          breakdown: { jobPrice: 15_000, variation: 2_000, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 },
          status: "payable",
        },
      ],
    });
    const list = sectionOf(html, "Funds by assignment");

    // 整行 nowrap 会让「Amount to you」列按最长分项撑宽，iPhone 15 /
    // Pixel 8 上表格溢出、状态徽章被截。标签与金额各自不折，之间可折行。
    expect(list).not.toMatch(/<div class="[^"]*whitespace-nowrap[^"]*">Job price/);
    expect(list).toContain('<span class="whitespace-nowrap">Job price</span>');
    expect(list).toContain('<span class="whitespace-nowrap">Variation</span>');
  });

  it("按单列表：withdrawn 拿 Call-out Fee 的行只列 Call-out Fee 一项（#2811）", () => {
    const html = renderEarnings({
      assignmentFunds: [
        {
          jobId: "job-1",
          title: "Emergency unlock",
          amount: 2_000,
          breakdown: { jobPrice: 0, variation: 0, callOutFee: 2_000, repairFee: 0, dispute: 0, other: 0 },
          status: "payable",
        },
      ],
    });
    const list = sectionOf(html, "Funds by assignment");

    const rows = historyRows(list);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual([
      "Emergency unlock",
      "NZ$20.00Call-out Fee NZ$20.00",
      "Ready for payout",
    ]);
    expect(rows[0]![1]).not.toContain("Job price");
  });

  it("按单列表：Dispute 裁决单独成「Dispute ruling」分项，页面不出现「Other adjustments」（#3446）", () => {
    const html = renderEarnings({
      assignmentFunds: [
        {
          jobId: "job-1",
          title: "Garden tidy-up",
          amount: 8_000,
          breakdown: { jobPrice: 0, variation: 0, callOutFee: 0, repairFee: 0, dispute: 8_000, other: 0 },
          status: "payable",
        },
      ],
    });
    const list = sectionOf(html, "Funds by assignment");

    // 先断言行存在且唯一（#1101），金额与改前一致，再对整页做否定断言。
    const rows = historyRows(list);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual([
      "Garden tidy-up",
      "NZ$80.00Dispute ruling NZ$80.00",
      "Ready for payout",
    ]);
    // 改前这笔落在「Other adjustments」分项里；拆出后页面上不再出现。
    expect(html).not.toContain("Other adjustments");
  });

  it("按单列表：返修费单独成「Repair fee」分项（另派工人收到返修费的行，#3446）", () => {
    const html = renderEarnings({
      assignmentFunds: [
        {
          jobId: "job-1",
          title: "Garden tidy-up",
          amount: 4_000,
          breakdown: { jobPrice: 0, variation: 0, callOutFee: 0, repairFee: 4_000, dispute: 0, other: 0 },
          status: "payable",
        },
      ],
    });
    const list = sectionOf(html, "Funds by assignment");

    // 先断言行存在且唯一（#1101），再否定断言：返修费不落「Other
    // adjustments」。
    const rows = historyRows(list);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual([
      "Garden tidy-up",
      "NZ$40.00Repair fee NZ$40.00",
      "Ready for payout",
    ]);
    expect(html).not.toContain("Other adjustments");
  });

  it("按单列表：不属于返修费 / Dispute 裁决的差额仍落在「Other adjustments」（#3446 后兜底分项不变）", () => {
    const html = renderEarnings({
      assignmentFunds: [
        {
          jobId: "job-1",
          title: "Garden tidy-up",
          amount: 1_000,
          breakdown: { jobPrice: 0, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 1_000 },
          status: "payable",
        },
      ],
    });
    const list = sectionOf(html, "Funds by assignment");

    const rows = historyRows(list);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual([
      "Garden tidy-up",
      "NZ$10.00Other adjustments NZ$10.00",
      "Ready for payout",
    ]);
  });

  it("按单列表：空列表显示空态、不出数据行（#1706）", () => {
    const html = renderEarnings({ assignmentFunds: [] });
    const list = sectionOf(html, "Funds by assignment");

    expect(list).toContain("No assignments yet.");
    expect(list).toContain("Each assignment will appear here");
    // 没有数据行：四种徽章文字都不出现
    expect(list).not.toContain("Locked");
    expect(list).not.toContain("Ready for payout");
    expect(list).not.toContain("In transfer");
    expect(list).not.toContain("Paid out");
  });

  it("行金额不按 Recovery 扣减，Recovery 在汇总里单独一张卡（#1707）", () => {
    const html = renderEarnings({
      recoveryOutstanding: 4_000,
      recoveryNextDeduction: 4_000,
      assignmentFunds: [priceOnlyRow("Garden tidy-up", 12_000, "paid")],
    });
    const list = sectionOf(html, "Funds by assignment");

    // 行存在且唯一，金额单元格等于这一单进账 NZ$120.00——不按 Recovery
    // 扣减成 NZ$80.00（#1101：先断言行数恰好是 1，再逐格比对）。
    const rows = historyRows(list);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual([
      "Garden tidy-up",
      "NZ$120.00Job price NZ$120.00",
      "Paid out",
    ]);

    // Recovery 只在汇总卡里单独显示：recoveryOutstanding > 0 时共 5 张卡，
    // Recovery 是第 4 张（cards[3]，locked / payable / inTransfer 之后）。
    const cards = statCards(html);
    expect(cards).toHaveLength(5);
    expect(cards[3]).toContain("Outstanding Recovery");
    expect(cards[3]).toContain("NZ$40.00");
  });

  it("按单列表标题下有口径说明：含返修费与 Dispute 裁决的含义（#2811、#3446）", () => {
    const html = renderEarnings({
      assignmentFunds: [priceOnlyRow("Garden tidy-up", 12_000, "paid")],
    });
    const list = sectionOf(html, "Funds by assignment");

    // 说明是按单列表区块里的一段小字，比对完整文案（不在整页 HTML 里搜）。
    const note = list.match(
      /<p class="text-sm text-muted-foreground">([\s\S]*?)<\/p>/,
    );
    expect(note).not.toBeNull();
    expect(stripTags(note![1]!)).toBe(
      "The amount on each row is what you will receive for that assignment; the items under it add up to it. Repair fee is what the platform Guarantee pays a reassigned worker for a warranty repair. Dispute ruling is what an operator awarded you when settling a dispute. Recovery deductions (taken in the payout batch) and Additional Bonuses are not listed per assignment and are counted only in the totals above.",
    );
  });

  it("没有 Payout 记录：显示空状态、不出「本次扣回」列", () => {
    const html = renderEarnings({ payouts: [] });

    expect(html).toContain("Payout history");
    expect(html).toContain("No payouts yet.");
    expect(html).toContain("Each payout will appear here");
    expect(html).not.toContain("Recovered");
    expect(html).not.toContain("—");
  });
});

describe("/worker/earnings 渲染（zh-CN）", () => {
  it("页头标题、五个汇总数与扣回提示的中文文案（转账中总是显示）", () => {
    const html = renderEarnings({
      lang: "zh-CN",
      locked: 12_000,
      payable: 8_000,
      recoveryOutstanding: 8_000,
      recoveryNextDeduction: 4_000,
      paidTotal: 20_000,
    });

    expect(html).toContain("收入");
    expect(html).toContain("锁定中");
    expect(html).toContain("待打款");
    expect(html).toContain("转账中");
    expect(html).toContain("未结 Recovery");
    expect(html).toContain("已打款累计");
    expect(html).toContain("待扣回金额");
    expect(html).toContain("下一次打款将扣回");
  });

  it("按单列表的中文表头与四种徽章（#1706）", () => {
    const html = renderEarnings({
      lang: "zh-CN",
      assignmentFunds: [
        priceOnlyRow("整理花园", 12_000, "locked"),
        priceOnlyRow("修水龙头", 8_000, "payable"),
        priceOnlyRow("搬沙发", 9_000, "inTransfer"),
        priceOnlyRow("搬纸箱", 7_000, "paid"),
      ],
    });
    const list = sectionOf(html, "按单资金状态");

    expect(headerTexts(list)).toEqual(["工单", "到手金额", "状态"]);
    expect(historyRows(list)).toEqual([
      ["整理花园", "NZ$120.00工单价格 NZ$120.00", "已锁定"],
      ["修水龙头", "NZ$80.00工单价格 NZ$80.00", "待打款"],
      ["搬沙发", "NZ$90.00工单价格 NZ$90.00", "转账中"],
      ["搬纸箱", "NZ$70.00工单价格 NZ$70.00", "已打款"],
    ]);
    const empty = renderEarnings({ lang: "zh-CN", assignmentFunds: [] });
    expect(empty).toContain("还没有接的单");
  });

  it("按单列表的分项中文文案：工单价格 / Variation / Call-out Fee / 返修费 / Dispute 裁决 / 其他调整（#2811、#3446）", () => {
    const html = renderEarnings({
      lang: "zh-CN",
      assignmentFunds: [
        {
          jobId: "job-1",
          title: "整理花园",
          amount: 17_000,
          breakdown: { jobPrice: 15_000, variation: 2_000, callOutFee: 0, repairFee: 0, dispute: 0, other: 0 },
          status: "payable",
        },
        {
          jobId: "job-2",
          title: "开锁",
          amount: 2_000,
          breakdown: { jobPrice: 0, variation: 0, callOutFee: 2_000, repairFee: 0, dispute: 0, other: 0 },
          status: "payable",
        },
        {
          jobId: "job-3",
          title: "修水龙头",
          amount: 8_000,
          breakdown: { jobPrice: 0, variation: 0, callOutFee: 0, repairFee: 0, dispute: 8_000, other: 0 },
          status: "payable",
        },
        {
          jobId: "job-4",
          title: "返修花园",
          amount: 4_000,
          breakdown: { jobPrice: 0, variation: 0, callOutFee: 0, repairFee: 4_000, dispute: 0, other: 0 },
          status: "payable",
        },
        {
          jobId: "job-5",
          title: "搬纸箱",
          amount: 1_000,
          breakdown: { jobPrice: 0, variation: 0, callOutFee: 0, repairFee: 0, dispute: 0, other: 1_000 },
          status: "payable",
        },
      ],
    });
    const list = sectionOf(html, "按单资金状态");

    // Dispute 裁决 / 返修费行存在且唯一后再否定断言（#1101）：这两类金额
    // 改前落「其他调整」，拆出后该行不再出现「其他调整」分项。
    expect(historyRows(list)).toEqual([
      ["整理花园", "NZ$170.00工单价格 NZ$150.00Variation NZ$20.00", "待打款"],
      ["开锁", "NZ$20.00Call-out Fee NZ$20.00", "待打款"],
      ["修水龙头", "NZ$80.00Dispute 裁决 NZ$80.00", "待打款"],
      ["返修花园", "NZ$40.00返修费 NZ$40.00", "待打款"],
      // 真正的其他调整仍落兜底分项。
      ["搬纸箱", "NZ$10.00其他调整 NZ$10.00", "待打款"],
    ]);
    // 修水龙头（Dispute 裁决）与返修花园（返修费）两行的金额单元格都不含
    // 「其他调整」。
    for (const title of ["修水龙头", "返修花园"]) {
      const row = historyRows(list).find((cells) => cells[0] === title);
      expect(row).toBeDefined();
      expect(row![1]).not.toContain("其他调整");
    }
  });

  it("按单列表标题下有口径说明（zh-CN，#2811、#3446）", () => {
    const html = renderEarnings({
      lang: "zh-CN",
      assignmentFunds: [priceOnlyRow("整理花园", 12_000, "paid")],
    });
    const list = sectionOf(html, "按单资金状态");

    const note = list.match(
      /<p class="text-sm text-muted-foreground">([\s\S]*?)<\/p>/,
    );
    expect(note).not.toBeNull();
    expect(stripTags(note![1]!)).toBe(
      "每行金额是这一单进账的金额，下方分项相加等于行金额。返修费是质保返修改派给其他工人时由平台 Guarantee 出资支付的费用；Dispute 裁决是运营就 Dispute 作出裁决后判给你的金额。Recovery 扣回（在打款批次里扣）和 Additional Bonus 不在按单列表里，只计入上方汇总。",
    );
  });

  it("Payout 记录的中文表头、状态与空状态（#1705）", () => {
    const html = renderEarnings({
      lang: "zh-CN",
      payouts: [
        { id: "line-1", at: "2027年1月10日 09:00", amount: 6_000, status: "pending" },
        { id: "po-1", at: "2027年1月3日 09:00", amount: 5_000, status: "paid" },
      ],
    });

    expect(html).toContain("打款记录");
    const history = sectionOf(html, "打款记录");
    expect(headerTexts(history)).toContain("状态");
    expect(historyRows(history)).toHaveLength(2);
    expect(historyRows(history).map((cells) => cells.at(-1))).toEqual([
      "待转账",
      "已转账",
    ]);
    const empty = renderEarnings({ lang: "zh-CN", payouts: [] });
    expect(empty).toContain("还没有打款记录");
  });
});

// ADR 0004（无 Retention，取代 ADR 0002 的 Retention 部分）与 ADR 0002
//（不预付、无 Deposit）：收入页不出现定金、尾款、质保金类说法。文案只有
// en、zh-CN（仓库没有 zh-TW 字典）。布局也挂进 stub（renderEarnings），
// 断言覆盖整页含外壳导航。「质保期」是合法词，正则只禁「质保金」。
describe.each(["en", "zh-CN"] as const)(
  "/worker/earnings 全页不出现禁用说法（%s，#910）",
  (lang) => {
    it("有数据（未结 Recovery > 0、一行带扣回、按单列表有数据）：不出现 Deposit / Retention / 定金 / 尾款 / 质保金", () => {
      const html = renderEarnings({
        lang,
        recoveryOutstanding: 8_000,
        recoveryNextDeduction: 4_000,
        payouts: [
          { id: "line-1", at: "10 Jan 2027, 9:00 am", amount: 6_000, recovered: 6_000, status: "pending" },
          { id: "po-1", at: "3 Jan 2027, 9:00 am", amount: 5_000, status: "paid" },
        ],
        // 按单列表（#1706）也在页面上：四种徽章与分项小字一起过禁用说法检查。
        assignmentFunds: [
          priceOnlyRow("Garden tidy-up", 12_000, "locked"),
          {
            jobId: "job-2",
            title: "Emergency unlock",
            amount: 2_000,
            breakdown: { jobPrice: 0, variation: 0, callOutFee: 2_000, repairFee: 0, dispute: 0, other: 0 },
            status: "paid",
          },
        ],
      });

      expect(html).not.toMatch(/Deposit|Retention|定金|尾款|质保金/i);
    });

    it("空状态（没有 Payout 记录）：同样不出现", () => {
      const html = renderEarnings({ lang, payouts: [] });

      expect(html).not.toMatch(/Deposit|Retention|定金|尾款|质保金/i);
    });
  },
);
