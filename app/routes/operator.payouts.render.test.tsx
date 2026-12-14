// 打款页渲染测试（#374）：统计卡数值、历史表格表头与金额、空态、中英文
// 文案，以及 #1309 的「缺银行账户」提醒。写法照
// app/routes/operator.categories.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorPayoutsPage, { type loader } from "./operator.payouts";
import type { Lang } from "../i18n";

// 夹具直接用 loader 的返回类型（金额仍为 cents）：loader 改了下发的形状，
// 这里不过类型检查。
type LoaderData = Awaited<ReturnType<typeof loader>>;

const EMPTY_DATA: LoaderData = {
  lang: "en",
  total: 0,
  recoveredTotal: 0,
  payoutTotal: 0,
  workerCount: 0,
  missingBankAccount: [],
  lastPayoutAt: "—",
  rows: [],
};

const WITH_HISTORY: LoaderData = {
  ...EMPTY_DATA,
  total: 155_000,
  payoutTotal: 155_000,
  workerCount: 2,
  lastPayoutAt: "8 Dec 2026, 5:02 pm",
  rows: [
    {
      id: "payout-1",
      seq: 2,
      at: "8 Dec 2026, 5:02 pm",
      operatorName: "Operator 1",
      workerCount: 2,
      total: 111_50,
      // 新批次（#1307 起）：行来自批次行，带状态。
      lines: [
        {
          workerId: "worker-1",
          workerName: "Worker 1",
          amount: 6_150,
          recovered: null,
          status: "pending",
        },
        {
          workerId: "worker-2",
          workerName: "Worker 2",
          amount: 5_000,
          recovered: 1_00,
          status: "pending",
        },
      ],
    },
    {
      id: "payout-2",
      seq: 1,
      at: "1 Dec 2026, 5:00 pm",
      operatorName: "Operator 2",
      workerCount: 1,
      // 旧批次（jsonb lines）：行上没有 status 键。
      total: 60_00,
      lines: [
        {
          workerId: "worker-1",
          workerName: "Worker 1",
          amount: 60_00,
          recovered: null,
        },
      ],
    },
  ],
};

function renderPayouts(data: LoaderData): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.payouts",
      path: "/operator/payouts",
      Component: OperatorPayoutsPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/payouts"]}
      hydrationData={{
        loaderData: { "routes/operator.payouts": data },
      }}
    />,
  );
}

describe("打款页：统计卡", () => {
  it("三张统计卡的标题与数值（金额带 NZ$ 前缀，无 Payout 时上次打款为「—」）", () => {
    const html = renderPayouts(EMPTY_DATA);

    expect(html).toContain(">Payable now</p>");
    expect(html).toContain(">NZ$0.00</span>");
    expect(html).toContain(">Workers</p>");
    expect(html).toContain(">Last payout</p>");
    expect(html).toContain(">—</p>");
  });

  it("标题不带「测试打款」徽章（#1309：生产环境也建真实的「待转账」批次）", () => {
    const html = renderPayouts(EMPTY_DATA);

    expect(html).toContain("Payouts &amp; reconciliation");
    expect(html).not.toContain("Test payout");
  });

  it("有待打款时：总额与 Worker 数按 loader 下发值渲染", () => {
    const html = renderPayouts(WITH_HISTORY);

    expect(html).toContain(">NZ$1,550.00</span>");
    // Worker 数是纯数字节点，不是金额
    expect(html).toMatch(/<p class="[^"]*">2<\/p>/);
    expect(html).toContain("8 Dec 2026, 5:02 pm");
  });
});

describe("打款页：历史表格", () => {
  it("表头五列（按顺序）：时间、执行人、Worker 数、总金额、批次；金额列右对齐", () => {
    const html = renderPayouts(WITH_HISTORY);

    // 按元素取全部表头再比顺序：整段 HTML 里搜字的话，列漏渲染也不会红。
    expect(
      [...html.matchAll(/<th\b[^>]*>(.*?)<\/th>/g)].map((match) => match[1]),
    ).toEqual(["Time", "Run by", "Workers", "Total", "Batch"]);
    // 金额列的 th / td 都带 text-right tabular-nums（DataTable 的 align）
    expect(html.match(/<th [^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(
      2,
    );
    expect(html.match(/<td [^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(
      4,
    );
    expect(html).toContain(">NZ$111.50</span>");
    expect(html).toContain(">NZ$60.00</span>");
    expect(html).toContain(">Operator 2</td>");
  });

  // #1310：历史行末尾是批次链接 P<seq>，指向批次明细页。每行恰好一个，
  // 文案是批次序号而不是 id（同明细页的 Reference 前缀）。
  it("历史行带批次链接 P<seq>，href 是 /operator/payouts/<批次 id>（#1310）", () => {
    const html = renderPayouts(WITH_HISTORY);

    const links = [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>(P\d+)<\/a>/g)];
    expect(links.map((match) => [match[1], match[2]])).toEqual([
      ["/operator/payouts/payout-1", "P2"],
      ["/operator/payouts/payout-2", "P1"],
    ]);
    // 表头「批次」在最后一列
    expect(html).toContain(">Batch</th></tr>");
  });

  it("zh-CN：批次列的表头是「批次」", () => {
    const html = renderPayouts({ ...WITH_HISTORY, lang: "zh-CN" });

    expect(html).toContain(">批次</th></tr>");
    expect(html).not.toContain(">Batch</th>");
  });

  it("无记录时显示空状态「还没有打款记录」的英文文案", () => {
    const html = renderPayouts(EMPTY_DATA);

    expect(html).toContain("No payouts yet.");
    expect(html).toContain("Each payout will be listed here");
    expect(html).not.toContain("NZ$111.50");
  });

  it("历史行可点开抽屉：SSR 带抽屉壳（标题 + 关闭按钮），未选中行时明细表不渲染（#376）", () => {
    const html = renderPayouts(WITH_HISTORY);

    // 抽屉壳始终渲染（open 由 effect 控制，同确认弹窗）；点击行打开的
    // 交互由 e2e 覆盖（vitest 环境没有 DOM）。
    expect(html).toContain("Payout detail");
    expect(html).toContain(">Close</button>");
    // 未选中行：抽屉内容（按 Worker 列头与合计）不在标记里。
    expect(html).not.toContain(">Worker</th>");
    expect(html).not.toContain("Total paid");
    // 历史数据行带 cursor-pointer（可点击提示）。
    expect(html).toMatch(/<tr[^>]*cursor-pointer/);
  });

  it("zh-CN：抽屉标题与关闭按钮的中文文案（#376）", () => {
    const html = renderPayouts({ ...WITH_HISTORY, lang: "zh-CN" });

    expect(html).toContain("打款明细");
    expect(html).toContain(">关闭</button>");
  });
});

describe("打款页：zh-CN 文案", () => {
  it("标题、卡片、表头与空态随语言切换，金额仍带 NZ$", () => {
    const html = renderPayouts({
      ...EMPTY_DATA,
      lang: "zh-CN",
    });

    expect(html).toContain("打款与对账");
    expect(html).not.toContain("测试打款");
    expect(html).toContain("待打款总额");
    expect(html).toContain("待打款工人");
    expect(html).toContain("上次打款");
    expect(html).toContain("打款历史");
    expect(html).toContain("还没有打款记录");
    expect(html).toContain(">NZ$0.00</span>");
  });
});

describe("打款页：执行打款按钮与确认弹窗（#375）", () => {
  it("页头有「执行打款」按钮，弹窗正文列 Worker 数与总额，确认按钮写明金额", () => {
    const html = renderPayouts(WITH_HISTORY);

    // 页头主操作是 type="button"（点击打开弹窗，不是表单提交）。
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>.*?Run payout/s);
    // 弹窗在 SSR 标记里始终渲染（open 由 effect 控制），正文与确认按钮
    // 的文案静态可断言。
    expect(html).toContain("Confirm payout");
    expect(html).toContain("Confirm payout NZ$1,550.00");
    expect(html).toMatch(/Workers to pay[^<]*<span[^>]*>2<\/span>/);
    expect(html).toMatch(/Actual payout: [^<]*<span[^>]*>NZ\$1,550\.00<\/span>/);
    // 没有 Recovery：不列应付 / 扣回
    expect(html).not.toContain("Recovery deducted");
    // 取消按钮用共用的 common.ui.cancel。
    expect(html).toContain(">Cancel</button>");
  });

  it("没有待打款 Worker：按钮禁用并显示「没有待打款」提示", () => {
    const html = renderPayouts(EMPTY_DATA);

    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*?Run payout/s);
    expect(html).toContain("Nothing to pay out yet.");
  });

  it("zh-CN：按钮、弹窗与确认按钮金额的中文文案", () => {
    const html = renderPayouts({ ...WITH_HISTORY, lang: "zh-CN" });

    expect(html).toMatch(/<button[^>]*type="button"[^>]*>.*?执行打款</s);
    expect(html).toContain("确认打款 NZ$1,550.00");
    expect(html).toMatch(/打款工人：[^<]*<span[^>]*>2<\/span>/);
    expect(html).toMatch(/实付总额：[^<]*<span[^>]*>NZ\$1,550\.00<\/span>/);
  });

  const WITH_RECOVERY = {
    ...WITH_HISTORY,
    total: 155_000,
    recoveredTotal: 5_000,
    payoutTotal: 150_000,
  };

  it("有 Recovery：确认按钮与「实付」是扣回后的金额，正文另列应付与扣回（#375 人工决定 2）", () => {
    const html = renderPayouts(WITH_RECOVERY);

    expect(html).toContain("Confirm payout NZ$1,500.00");
    expect(html).not.toContain("Confirm payout NZ$1,550.00");
    expect(html).toMatch(/Payable: [^<]*<span[^>]*>NZ\$1,550\.00<\/span>/);
    expect(html).toMatch(
      /Recovery deducted: [^<]*<span[^>]*>-NZ\$50\.00<\/span>/,
    );
    expect(html).toMatch(/Actual payout: [^<]*<span[^>]*>NZ\$1,500\.00<\/span>/);
    // 统计卡仍是应付总额
    expect(html).toContain(">NZ$1,550.00</span>");
  });

  it("zh-CN 有 Recovery：应付 / 扣回 / 实付三行与确认按钮", () => {
    const html = renderPayouts({ ...WITH_RECOVERY, lang: "zh-CN" });

    expect(html).toContain("确认打款 NZ$1,500.00");
    expect(html).toMatch(/应付总额：[^<]*<span[^>]*>NZ\$1,550\.00<\/span>/);
    expect(html).toMatch(
      /扣回 Recovery：[^<]*<span[^>]*>-NZ\$50\.00<\/span>/,
    );
    expect(html).toMatch(/实付总额：[^<]*<span[^>]*>NZ\$1,500\.00<\/span>/);
  });
});

describe("打款页：「缺银行账户」提醒（#1309，ADR 0015）", () => {
  // 统计卡与弹窗的数字只算能入批的 Worker（loader 已按 preview.lines 累加）；
  // 组件只负责把缺银行账户的名单列出来，不再自己算。
  const WITH_MISSING = {
    ...EMPTY_DATA,
    total: 10_000,
    recoveredTotal: 2_000,
    payoutTotal: 8_000,
    workerCount: 1,
    missingBankAccount: [
      { workerId: "worker-3", workerName: "Unknown user" },
      { workerId: "worker-2", workerName: "Worker 2" },
    ],
  };

  it("有缺银行账户的 Worker：warning 提示列出名单与「不计入本次打款」说明，统计卡与弹窗仍是能入批的数字", () => {
    const html = renderPayouts(WITH_MISSING);

    // 打断性提示（role="alert"）+ 标题，名单按 loader 给的顺序逐个 <li>。
    expect(html).toMatch(
      /<div role="alert"[^>]*>.*?<p class="font-semibold">Missing bank account<\/p>/s,
    );
    expect(html).toMatch(
      /<ul[^>]*>\s*<li>Unknown user<\/li>\s*<li>Worker 2<\/li>\s*<\/ul>/,
    );
    expect(html).toContain(
      "<p>These Workers have money payable but no bank account, so they aren&#x27;t included in this payout.",
    );
    // 缺银行账户的 Worker 不计入：卡片与弹窗是 NZ$80.00 / 1 人。
    expect(html).toContain(">NZ$80.00</span>");
    expect(html).toContain("Confirm payout NZ$80.00");
    expect(html).toMatch(/Workers to pay[^<]*<span[^>]*>1<\/span>/);
  });

  it("没有缺银行账户的 Worker：不渲染提醒", () => {
    const html = renderPayouts(WITH_HISTORY);

    // 先确认页面与统计卡渲染了，否定断言才不是空过。
    expect(html).toContain("Payouts &amp; reconciliation");
    expect(html).toContain(">Payable now</p>");
    expect(html).not.toContain("Missing bank account");
    expect(html).not.toMatch(/<li>/);
  });

  it("zh-CN：标题「缺银行账户」与中文说明", () => {
    const html = renderPayouts({ ...WITH_MISSING, lang: "zh-CN" });

    expect(html).toMatch(
      /<div role="alert"[^>]*>.*?<p class="font-semibold">缺银行账户<\/p>/s,
    );
    expect(html).toContain("<p>这些工人有待打款余额，但没有填写银行账户，不计入本次打款；");
    expect(html).not.toContain("Missing bank account");
  });
});

describe("打款页：发放 Additional Bonus 表单（#1223）", () => {
  it("标题 heading、三个字段标签、隐藏 intent=grantBonus 与提交按钮都在标记里", () => {
    const html = renderPayouts(EMPTY_DATA);

    // e2e 按这个 heading 断言（Browser check）
    expect(html).toContain("Grant Additional Bonus</h2>");
    expect(html).toContain(">Worker id</label>");
    expect(html).toContain(">Amount (NZD)</label>");
    expect(html).toContain(">Reason</label>");
    // 隐藏 intent：发放分支的唯一入口
    expect(html).toMatch(
      /<input[^>]*type="hidden"[^>]*name="intent"[^>]*value="grantBonus"[^>]*>/,
    );
    expect(html).toMatch(/<input[^>]*name="workerId"/);
    // MoneyInput 把 name 放在展开属性之后，inputMode 在 name 前面
    expect(html).toMatch(/<input[^>]*inputMode="decimal"[^>]*name="amount"/);
    expect(html).toMatch(
      /<textarea[^>]*name="reason"[^>]*maxLength="500"/s,
    );
    expect(html).toContain(">Grant bonus</button>");
  });

  it("zh-CN：标题保留 Additional Bonus 英文，字段与按钮为中文", () => {
    const html = renderPayouts({ ...EMPTY_DATA, lang: "zh-CN" });

    expect(html).toContain("发放 Additional Bonus</h2>");
    expect(html).toContain(">工人 id</label>");
    expect(html).toContain(">金额（NZD）</label>");
    expect(html).toContain(">原因</label>");
    expect(html).toContain(">发放奖励</button>");
    // 成功 / 错误提示只随 fetcher.data 出现（SSR 静态标记里没有），交互
    // 状态由 e2e 覆盖；键与英文一致由 i18n 字典的类型约束保证。
  });
});
