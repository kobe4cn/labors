// 打款页渲染测试（#374）：统计卡数值、历史表格表头与金额、空态、中英文
// 文案，以及 #1309 的「缺银行账户」提醒。写法照
// app/routes/operator.categories.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库，无需 mock。
// #1443：历史行的三项合计「已转账 / 待转账 / 转账失败」逐格断言；抽屉要
// 选中行才渲染，底部的三项合计直接对导出的 PayoutTotals 组件渲染。
// #3532：确认弹窗提交的指纹用两个 mock 断言（vitest 环境是 node，点不了
// 按钮）——useFetcher 捕获 submit 的载荷，ConfirmDialog 捕获 onConfirm；
// 「点确认 → onConfirm」的接线由 app/ui/dialog.test.tsx 自己覆盖，这里
// 只测页面把 loaderData 的指纹放进了提交体。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import OperatorPayoutsPage, {
  PayoutConfirmLines,
  PayoutDrawerLines,
  PayoutTotals,
  type loader,
} from "./operator.payouts";
import type { Lang } from "../i18n";

// useFetcher 的 submit 载荷与 ConfirmDialog 的 onConfirm，测试里先渲染
// 再手动触发，断言两者接起来的结果。
const captured = vi.hoisted(() => ({
  submitTarget: undefined as unknown,
  confirmProps: undefined as
    | {
        title: string;
        confirmLabel: string;
        cancelLabel: string;
        onConfirm: () => void;
        onOpenChange: (open: boolean) => void;
        children?: React.ReactNode;
      }
    | undefined,
  fetcherData: undefined as unknown,
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    // 组件读 state / data / Form / submit；其余字段用不到，不给。
    useFetcher: () => ({
      state: "idle" as const,
      data: captured.fetcherData,
      Form: actual.Form,
      submit: (target: unknown) => {
        captured.submitTarget = target;
      },
    }),
  };
});

vi.mock("../ui/dialog", () => ({
  // 保留真实弹窗的骨架（标题、正文、两个按钮），把 props 记下来：
  // 确认按钮的文案断言照常工作，测试再手动调 onConfirm。
  ConfirmDialog: (props: {
    title: string;
    confirmLabel: string;
    cancelLabel: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
    children?: React.ReactNode;
  }) => {
    captured.confirmProps = props;
    return (
      <dialog>
        <h2>{props.title}</h2>
        <div>{props.children}</div>
        <button type="button" onClick={() => props.onOpenChange(false)}>
          {props.cancelLabel}
        </button>
        <button
          type="button"
          onClick={() => {
            props.onConfirm();
            props.onOpenChange(false);
          }}
        >
          {props.confirmLabel}
        </button>
      </dialog>
    );
  },
}));

// 夹具直接用 loader 的返回类型（金额仍为 cents）：loader 改了下发的形状，
// 这里不过类型检查。
type LoaderData = Awaited<ReturnType<typeof loader>>;

const FINGERPRINT = "a".repeat(64);

const EMPTY_DATA: LoaderData = {
  lang: "en",
  bonusNonce: "01234567-89ab-cdef-0123-456789abcdef",
  bonusPrefill: { workerId: "", reason: "" },
  total: 0,
  recoveredTotal: 0,
  payoutTotal: 0,
  workerCount: 0,
  previewFingerprint: FINGERPRINT,
  missingBankAccount: [],
  previewLines: [],
  lastPayoutAt: "—",
  rows: [],
};

const WITH_HISTORY: LoaderData = {
  ...EMPTY_DATA,
  total: 155_000,
  payoutTotal: 155_000,
  workerCount: 2,
  lastPayoutAt: "15 Dec 2026, 5:02 pm",
  rows: [
    {
      // 财务登记过的批次（#1443）：已转账两行、待转账一行、转账失败一行，
      // 金额互不相同——哪一项算进了别项都会红。
      id: "payout-3",
      seq: 3,
      at: "15 Dec 2026, 5:02 pm",
      operatorName: "Operator 3",
      workerCount: 4,
      totals: { paid: 11_266, pending: 6_150, failed: 12_000 },
      lines: [
        {
          workerId: "worker-1",
          workerName: "Worker 1",
          amount: 10_766,
          recovered: null,
          status: "paid",
        },
        {
          workerId: "worker-2",
          workerName: "Worker 2",
          amount: 6_150,
          recovered: 1_00,
          status: "pending",
        },
        {
          workerId: "worker-3",
          workerName: "Worker 3",
          amount: 12_000,
          recovered: null,
          status: "failed",
        },
        {
          workerId: "worker-4",
          workerName: "Worker 4",
          amount: 500,
          recovered: null,
          status: "paid",
        },
      ],
    },
    {
      id: "payout-1",
      seq: 2,
      at: "8 Dec 2026, 5:02 pm",
      operatorName: "Operator 1",
      workerCount: 2,
      // 刚建批：整笔在「待转账」，「实付合计」（已转账）是 0。
      totals: { paid: 0, pending: 111_50, failed: 0 },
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
      // 旧批次（jsonb lines）：行上没有 status 键，也没有三项合计（显示
      // 「—」，不把整笔猜成已转账）。
      totals: null,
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

function stripTags(markup: string): string {
  return markup.replace(/<[^>]+>/g, "");
}

/** 页面里 <dialog> 之外的标记：确认弹窗在 SSR 标记里始终渲染，里面还有
 *  工人明细表（#3329）——取历史表格 / 全页表头时先去掉弹窗，别把弹窗里
 *  的行列收进来（写法同 operator.warranty-claims.$claimId.test.tsx 的
 *  h2s）。 */
function outsideDialogs(html: string): string {
  return html.replace(/<dialog[^>]*>[\s\S]*?<\/dialog>/g, "");
}

/** 历史表格的数据行：每格去掉标签后的文字，按页面行序。SSR 只渲染历史
 *  这一张表（抽屉要选中行才渲染，确认弹窗里的明细表已去掉），表头行没有
 *  td、自然被滤掉。 */
function historyRows(html: string): string[][] {
  return [...outsideDialogs(html).matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)]
    .map((row) =>
      [...row[1]!.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)].map((cell) =>
        stripTags(cell[1]!),
      ),
    )
    .filter((cells) => cells.length > 0);
}

function headerTexts(html: string): string[] {
  return [...outsideDialogs(html).matchAll(/<th\b[^>]*>(.*?)<\/th>/gs)].map(
    (match) => stripTags(match[1]!),
  );
}

function paragraphTexts(html: string): string[] {
  return [...html.matchAll(/<p\b[^>]*>(.*?)<\/p>/gs)].map((match) =>
    stripTags(match[1]!),
  );
}

/** 名单的 listitem 文字（按出现顺序）：缺银行账户提醒的 <li>。 */
function listItemTexts(html: string): string[] {
  return [...html.matchAll(/<li>(.*?)<\/li>/g)].map((match) =>
    stripTags(match[1]!),
  );
}

function renderPayouts(data: LoaderData, actionData?: unknown): string {
  // actionData 走 mock 的 fetcher.data（组件读 fetcher，不读 useActionData）。
  captured.fetcherData = actionData;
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

beforeEach(() => {
  captured.submitTarget = undefined;
  captured.confirmProps = undefined;
  captured.fetcherData = undefined;
});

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
    expect(html).toContain("15 Dec 2026, 5:02 pm");
  });
});

describe("打款页：Bonus 候选名单入口（#2871）", () => {
  it("页头有指向 /operator/bonus-candidates 的链接，文字是「Bonus candidates」", () => {
    const html = renderPayouts(EMPTY_DATA);

    // 按元素断言链接（e2e 的 getByRole("link") 口径）：开标签 + 文字 +
    // 收尾整段断言，只有文字或只有 href 都不算数。
    expect(html).toMatch(
      /<a [^>]*href="\/operator\/bonus-candidates"[^>]*>Bonus candidates<\/a>/,
    );
    // 只有一个入口链接。
    expect(
      (html.match(/href="\/operator\/bonus-candidates"/g) ?? []).length,
    ).toBe(1);
  });

  it("zh-CN：链接文字是「Bonus 候选名单」", () => {
    const html = renderPayouts({ ...EMPTY_DATA, lang: "zh-CN" });

    expect(html).toMatch(
      /<a [^>]*href="\/operator\/bonus-candidates"[^>]*>Bonus 候选名单<\/a>/,
    );
    expect(html).not.toContain(">Bonus candidates</a>");
  });
});

describe("打款页：历史表格", () => {
  it("表头七列（按顺序）：时间、执行人、Worker 数、已转账、待转账、转账失败、批次；数字列右对齐", () => {
    const html = renderPayouts(WITH_HISTORY);

    // 按元素取全部表头再比顺序：整段 HTML 里搜字的话，列漏渲染也不会红。
    // 三项合计的表头沿用行状态的文案（#1443），和抽屉里逐行的状态对应。
    expect(headerTexts(html)).toEqual([
      "Time",
      "Run by",
      "Workers",
      "Transferred",
      "Pending transfer",
      "Failed",
      "Batch",
    ]);
    // 数字列（Worker 数 + 三项合计）的 th / td 都带 text-right
    // tabular-nums（DataTable 的 align）：表头 4 个，数据 3 行 × 4 个。
    // 只数 <dialog> 之外的：确认弹窗的明细表（#3329）也有右对齐的 th。
    const outside = outsideDialogs(html);
    expect(outside.match(/<th [^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(
      4,
    );
    expect(outside.match(/<td [^>]*class="[^"]*text-right[^"]*"/g)).toHaveLength(
      12,
    );
  });

  // #1443（人决定方案 B）：三项合计按行状态各算各的，逐格断言——转账
  // 失败与待转账的金额不能出现在「已转账」格，三格也不会互相串。
  it("三项合计逐格断言：同一批里已转账、待转账、转账失败的金额互不混入；全部待转账的批次「已转账」是 NZ$0.00；旧批次三格都是「—」（#1443）", () => {
    const html = renderPayouts(WITH_HISTORY);

    const rows = historyRows(html);
    // 先断言三行都在（每行七格），下面的逐格比对才不是空过。
    expect(rows.map((cells) => cells.length)).toEqual([7, 7, 7]);
    // 已转账 10,766 + 500、待转账 6,150、转账失败 12,000。
    expect(rows[0]).toEqual([
      "15 Dec 2026, 5:02 pm",
      "Operator 3",
      "4",
      "NZ$112.66",
      "NZ$61.50",
      "NZ$120.00",
      "P3",
    ]);
    // 失败那一行的 12,000 只在「转账失败」格；两行已转账的合计只在
    // 「已转账」格。
    expect(rows[0]!.slice(3, 6)).toEqual([
      "NZ$112.66",
      "NZ$61.50",
      "NZ$120.00",
    ]);
    // 刚建批、还没登记：整笔 11,150 在「待转账」，「已转账」与
    // 「转账失败」都是 NZ$0.00。
    expect(rows[1]).toEqual([
      "8 Dec 2026, 5:02 pm",
      "Operator 1",
      "2",
      "NZ$0.00",
      "NZ$111.50",
      "NZ$0.00",
      "P2",
    ]);
    // #1307 之前的旧批次没有转账状态：三格都是「—」。
    expect(rows[2]).toEqual([
      "1 Dec 2026, 5:00 pm",
      "Operator 2",
      "1",
      "—",
      "—",
      "—",
      "P1",
    ]);
  });

  // #1310：历史行末尾是批次链接 P<seq>，指向批次明细页。每行恰好一个，
  // 文案是批次序号而不是 id（同明细页的 Reference 前缀）。
  it("历史行带批次链接 P<seq>，href 是 /operator/payouts/<批次 id>（#1310）", () => {
    const html = renderPayouts(WITH_HISTORY);

    const links = [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>(P\d+)<\/a>/g)];
    expect(links.map((match) => [match[1], match[2]])).toEqual([
      ["/operator/payouts/payout-3", "P3"],
      ["/operator/payouts/payout-1", "P2"],
      ["/operator/payouts/payout-2", "P1"],
    ]);
    // 表头「批次」在最后一列
    expect(html).toContain(">Batch</th></tr>");
  });

  it("zh-CN：表头七列是「时间 / 执行人 / 工人数 / 已转账 / 待转账 / 转账失败 / 批次」", () => {
    const html = renderPayouts({ ...WITH_HISTORY, lang: "zh-CN" });

    expect(headerTexts(html)).toEqual([
      "时间",
      "执行人",
      "工人数",
      "已转账",
      "待转账",
      "转账失败",
      "批次",
    ]);
    expect(html).toContain(">批次</th></tr>");
    expect(html).not.toContain(">Batch</th>");
    // 旧表头「总金额」不再出现：合计已拆成三项。
    expect(html).not.toContain(">总金额</th>");
    // zh-CN 下三格的金额与「—」和 en 一致（金额仍带 NZ$）。
    expect(historyRows(html).map((cells) => cells.slice(3, 6))).toEqual([
      ["NZ$112.66", "NZ$61.50", "NZ$120.00"],
      ["NZ$0.00", "NZ$111.50", "NZ$0.00"],
      ["—", "—", "—"],
    ]);
  });

  it("发放表单带唯一的幂等键隐藏字段，值是 loader 下发的 bonusNonce（#1282）", () => {
    const html = renderPayouts(EMPTY_DATA);

    const inputs = html.match(/<input[^>]*name="idempotencyKey"[^>]*>/g) ?? [];
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain(`value="${EMPTY_DATA.bonusNonce}"`);
    // intent 隐藏字段仍在：路由按它分流。
    expect(
      (html.match(/<input[^>]*name="intent"[^>]*>/g) ?? []).length,
    ).toBeGreaterThan(0);
  });

  it("发放表单三个输入都带 required：清空后直接提交由浏览器挡住、不发请求（#2199 代理验收补充）", () => {
    const html = renderPayouts(EMPTY_DATA);

    for (const name of ["workerId", "amount"]) {
      const tags =
        html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`, "g")) ?? [];
      expect(tags, name).toHaveLength(1);
      expect(tags[0], name).toMatch(/\srequired(=""|\s|\/|>)/);
    }
    const reason = html.match(/<textarea[^>]*name="reason"[^>]*>/g) ?? [];
    expect(reason).toHaveLength(1);
    expect(reason[0]).toMatch(/\srequired(=""|\s|\/|>)/);
  });

  it("发放表单带唯一的 #grant-bonus 锚点；预填进 Worker id 与原因、金额保持为空（#2872）", () => {
    const html = renderPayouts({
      ...EMPTY_DATA,
      bonusPrefill: {
        workerId: "worker-1",
        reason: "2026-12 monthly performance bonus",
      },
    });

    // 名单页链接的 hash 直达这个锚点：存在且唯一。
    expect(html.match(/id="grant-bonus"/g) ?? []).toHaveLength(1);
    const workerId = html.match(/<input[^>]*name="workerId"[^>]*>/g) ?? [];
    expect(workerId).toHaveLength(1);
    expect(workerId[0]).toContain('value="worker-1"');
    // defaultValue 渲染成 textarea 的内容（React SSR）。
    const reason =
      html.match(/<textarea[^>]*name="reason"[^>]*>([^<]*)<\/textarea>/) ?? [];
    expect(reason[1]).toBe("2026-12 monthly performance bonus");
    // 金额不预填（ADR 0004 边界 2）：输入框不带 value 属性。
    const amount = html.match(/<input[^>]*name="amount"[^>]*>/g) ?? [];
    expect(amount).toHaveLength(1);
    expect(amount[0]).not.toContain("value=");
  });

  it("预填为空串时输入框保持空白（不合法参数 loader 清洗后下发空串）（#2872）", () => {
    const html = renderPayouts(EMPTY_DATA);

    const workerId = html.match(/<input[^>]*name="workerId"[^>]*>/g) ?? [];
    expect(workerId).toHaveLength(1);
    // React SSR 把 defaultValue="" 渲染成 value=""。
    expect(workerId[0]).toContain('value=""');
    const reason =
      html.match(/<textarea[^>]*name="reason"[^>]*>([^<]*)<\/textarea>/) ?? [];
    expect(reason[1]).toBe("");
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
    // 未选中行：抽屉内容（按 Worker 列头与三项合计）不在标记里。
    expect(html).not.toContain(">Worker</th>");
    expect(html).not.toContain("Total paid");
    expect(html).not.toContain("Total pending transfer");
    expect(html).not.toContain("Total failed");
    // 历史数据行带 cursor-pointer（可点击提示）。
    expect(html).toMatch(/<tr[^>]*cursor-pointer/);
  });

  it("zh-CN：抽屉标题与关闭按钮的中文文案（#376）", () => {
    const html = renderPayouts({ ...WITH_HISTORY, lang: "zh-CN" });

    expect(html).toContain("打款明细");
    expect(html).toContain(">关闭</button>");
  });
});

// 名字口径（#1396）：三处位置（抽屉行、缺账户名单、执行人列）都可能出现
// 三种情况——displayName 的姓名、种子账号的预置名、非种子又没有姓名的
// id 回落。loader 把字符串拼好下发，这里按元素断言渲染；三种取法的选择
// 逻辑在 loader 测试（operator.payouts.test.ts）覆盖。
describe("打款页：名字口径（#1396）", () => {
  // 同一份名字集合在三处出现：worker-1 走种子预置名、worker-3 有姓名、
  // w9 非种子又没有姓名（loader 回落下发 id 本身）。
  const DRAWER_LINES: LoaderData["rows"][number]["lines"] = [
    {
      workerId: "worker-1",
      workerName: "Worker 1",
      amount: 10_000,
      recovered: null,
      status: "paid",
    },
    {
      workerId: "worker-3",
      workerName: "王大锤",
      amount: 6_000,
      recovered: 100,
      status: "pending",
    },
    { workerId: "w9", workerName: "w9", amount: 500, recovered: null },
  ];

  const renderDrawerLines = (
    lines: LoaderData["rows"][number]["lines"],
    lang: Lang = "en",
  ) => renderToStaticMarkup(<PayoutDrawerLines lines={lines} totals={null} lang={lang} />);

  /** 抽屉明细每行的第一格（Worker 名列）：先按行分组再去首格。 */
  function drawerWorkerCells(html: string): string[] {
    return [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)]
      .map((row) =>
        [...row[1]!.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)].map((cell) =>
          stripTags(cell[1]!),
        ),
      )
      .filter((cells) => cells.length > 0)
      .map((cells) => cells[0]!);
  }

  it("抽屉行的 Worker 名（<td>）：displayName、种子预置名、非种子无姓名显示 id 各一行，不出现「Unknown user」", () => {
    const html = renderDrawerLines(DRAWER_LINES);

    // 先断言三行都在、名字逐一按元素对上，下面的否定断言才不是空过。
    expect(drawerWorkerCells(html)).toEqual(["Worker 1", "王大锤", "w9"]);
    expect(html).not.toContain("Unknown user");
  });

  it("执行人列（<td>）：displayName、种子预置名、非种子无姓名显示 id 各一行，不出现「Unknown user」", () => {
    const WITH_RUN_BY: LoaderData = {
      ...WITH_HISTORY,
      rows: WITH_HISTORY.rows.map((row, index) => ({
        ...row,
        operatorName: ["王大锤", "Operator 1", "op-9"][index]!,
      })),
    };
    const html = renderPayouts(WITH_RUN_BY);

    const rows = historyRows(html);
    expect(rows).toHaveLength(3);
    expect(rows.map((cells) => cells[1])).toEqual([
      "王大锤",
      "Operator 1",
      "op-9",
    ]);
    expect(html).not.toContain("Unknown user");
  });

  it("缺账户名单（listitem）：displayName、种子预置名、非种子无姓名显示 id 各一条，不出现「Unknown user」", () => {
    const WITH_NAMES_MISSING: LoaderData = {
      ...EMPTY_DATA,
      missingBankAccount: [
        { workerId: "worker-1", workerName: "Worker 1" },
        { workerId: "worker-3", workerName: "王大锤" },
        { workerId: "w9", workerName: "w9" },
      ],
    };
    const html = renderPayouts(WITH_NAMES_MISSING);

    // 名单恰好三条（下面的否定断言靠它不是空过）。
    expect(listItemTexts(html)).toEqual(["Worker 1", "王大锤", "w9"]);
    expect(html).not.toContain("Unknown user");
  });

  it("zh-CN：名字是 loader 拼好的字符串、原样渲染（种子预置名已是中文时不再翻译）", () => {
    const html = renderDrawerLines(
      DRAWER_LINES.map((line) =>
        line.workerId === "worker-1"
          ? { ...line, workerName: "工人 1" }
          : line,
      ),
      "zh-CN",
    );

    expect(drawerWorkerCells(html)).toEqual(["工人 1", "王大锤", "w9"]);
  });
});

// #2281（#2258 问题 3 选 A）：1280 宽下抽屉（w-96）放不下四列，逐行明细
// 表的单元格一律不折行，表格在 DataTable 自带的 overflow-auto 容器里横滚
// （不改 DataTable 本身）。「去掉 nowrap 就变红」：下面的断言直接在格子的
// HTML 里找 whitespace-nowrap，实现里去掉 span 测试即失败。
describe("打款页：抽屉明细表 1280 宽单元格不折行（#2281）", () => {
  const NOWRAP_LINES: LoaderData["rows"][number]["lines"] = [
    {
      workerId: "worker-1",
      workerName: "Worker 1",
      amount: 10_000,
      recovered: null,
      status: "paid",
    },
    {
      workerId: "worker-3",
      workerName: "王大锤",
      amount: 6_000,
      recovered: 100,
      status: "pending",
    },
    // 旧批次行：扣回与状态都没有，两格都是「—」，也要包住不折行。
    { workerId: "w9", workerName: "w9", amount: 500, recovered: null },
  ];

  const renderNowrapLines = (lang: Lang) =>
    renderToStaticMarkup(
      <PayoutDrawerLines lines={NOWRAP_LINES} totals={null} lang={lang} />,
    );

  /** 按行分组取每个数据格（<td>）的原始 HTML；表头与合计（<p>/<span>）不在内。 */
  function drawerDataRows(html: string): string[][] {
    return [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)]
      .map((row) => [...row[1]!.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)].map((cell) => cell[1]!))
      .filter((cells) => cells.length > 0);
  }

  function drawerCellTexts(html: string): string[][] {
    return drawerDataRows(html).map((cells) => cells.map((cell) => stripTags(cell)));
  }

  it.each([
    ["en", "Transferred", "Pending transfer"],
    ["zh-CN", "已转账", "待转账"],
  ] as const)(
    "%s：Worker、实付 / 扣回金额、Status 单元格内容带 whitespace-nowrap，表格外层是 DataTable 的 overflow-auto 容器",
    (lang, paidLabel, pendingLabel) => {
      const html = renderNowrapLines(lang);

      // 先确认三行、每行四格、内容逐格对上（含旧批次的「—」），下面的
      // nowrap 断言才不是对不存在的格子空过。
      expect(drawerCellTexts(html)).toEqual([
        ["Worker 1", "NZ$100.00", "—", paidLabel],
        ["王大锤", "NZ$60.00", "NZ$1.00", pendingLabel],
        ["w9", "NZ$5.00", "—", "—"],
      ]);

      const rows = drawerDataRows(html);
      for (const cells of rows) {
        expect(cells).toHaveLength(4);
        for (const cell of cells) {
          // 内容包在 <span class="whitespace-nowrap"> 里；金额格内层还有
          // Money 的 tabular-nums span。
          expect(cell).toContain(`class="whitespace-nowrap"`);
        }
      }

      // 列头也不折行：zh-CN 的「扣回」曾在 1280 宽被拆成上下两行（#2304
      // 代理验收）。抽屉是页面里唯一带这四列的表，取它的 thead。
      const thead = html.match(/<thead>(.*?)<\/thead>/s)![1]!;
      const ths = [...thead.matchAll(/<th\b[^>]*>(.*?)<\/th>/gs)].map(
        (m) => m[1]!,
      );
      expect(ths).toHaveLength(4);
      for (const th of ths) {
        expect(th).toMatch(/^<span class="whitespace-nowrap">/);
      }

      // 表格放不下时由 DataTable 自己的横向滚动容器兜住，不撑破抽屉。
      expect(html).toMatch(/<div class="overflow-auto[^"]*"><table/);
    },
  );
});

// #1443（人决定方案 B）：抽屉底部的合计拆成「实付合计（已转账）/ 待转账
// 合计 / 转账失败合计」三行，和历史行的三列是同一个 totals。项目没装
// jsdom，抽屉要选中行才渲染，所以直接渲染导出的 PayoutTotals 组件。
describe("打款页：抽屉底部的三项合计（#1443）", () => {
  const MIXED = { paid: 11_266, pending: 6_150, failed: 12_000 };
  const renderTotals = (totals: typeof MIXED | null, lang: Lang) =>
    renderToStaticMarkup(<PayoutTotals totals={totals} lang={lang} />);

  it("按已转账、待转账、转账失败的顺序渲染三行，每行是标签 + 金额；失败金额只在「转账失败合计」", () => {
    const html = renderTotals(MIXED, "en");

    // 先断言恰好三行，再逐行比对文字。
    const rows = paragraphTexts(html);
    expect(rows).toHaveLength(3);
    expect(rows).toEqual([
      "Total paidNZ$112.66",
      "Total pending transferNZ$61.50",
      "Total failedNZ$120.00",
    ]);
  });

  it("全部待转账的批次：「实付合计」是 NZ$0.00，不把待转账的金额算成实付", () => {
    const html = renderTotals({ paid: 0, pending: 111_50, failed: 0 }, "en");

    expect(paragraphTexts(html)).toEqual([
      "Total paidNZ$0.00",
      "Total pending transferNZ$111.50",
      "Total failedNZ$0.00",
    ]);
  });

  it("只有转账失败的批次：「实付合计」是 NZ$0.00", () => {
    const html = renderTotals({ paid: 0, pending: 0, failed: 12_000 }, "en");

    expect(paragraphTexts(html)).toEqual([
      "Total paidNZ$0.00",
      "Total pending transferNZ$0.00",
      "Total failedNZ$120.00",
    ]);
  });

  it("旧批次（totals 为 null）：三行都是「—」", () => {
    const html = renderTotals(null, "en");

    expect(paragraphTexts(html)).toEqual([
      "Total paid—",
      "Total pending transfer—",
      "Total failed—",
    ]);
  });

  it("zh-CN：「实付合计 / 待转账合计 / 转账失败合计」，金额仍带 NZ$", () => {
    const html = renderTotals(MIXED, "zh-CN");

    expect(paragraphTexts(html)).toEqual([
      "实付合计NZ$112.66",
      "待转账合计NZ$61.50",
      "转账失败合计NZ$120.00",
    ]);
    expect(html).not.toContain("Total paid");
  });

  it("zh-CN 旧批次：三行都是「—」", () => {
    expect(paragraphTexts(renderTotals(null, "zh-CN"))).toEqual([
      "实付合计—",
      "待转账合计—",
      "转账失败合计—",
    ]);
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
  /** 弹窗正文的文字（按页面出现顺序）：Workers / Payable /（扣回大于 0
   *  时）Recovery / Actual payout。en 与 zh 的标签都认，zh-CN 用例共用。 */
  function confirmRowTexts(html: string): string[] {
    const labels = [
      "Workers to pay:",
      "Payable:",
      "Recovery deducted:",
      "Actual payout:",
      "打款工人：",
      "应付总额：",
      "扣回 Recovery：",
      "实付总额：",
    ];
    return paragraphTexts(html).filter((text) =>
      labels.some((label) => text.startsWith(label)),
    );
  }

  it("页头有「执行打款」按钮，弹窗正文列 Worker 数与总额，确认按钮写明金额", () => {
    const html = renderPayouts(WITH_HISTORY);

    // 页头主操作是 type="button"（点击打开弹窗，不是表单提交）。
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>.*?Run payout/s);
    // 弹窗在 SSR 标记里始终渲染（open 由 effect 控制），正文与确认按钮
    // 的文案静态可断言。
    expect(html).toContain("Confirm payout");
    expect(html).toContain("Confirm payout NZ$1,550.00");
    // 取消按钮用共用的 common.ui.cancel。
    expect(html).toContain(">Cancel</button>");
  });

  it("扣回为 0 时不显示扣回行：只有 Workers、Payable、Actual payout 三行，Payable 等于实付（#3743）", () => {
    const html = renderPayouts(WITH_HISTORY);

    // confirmRowTexts 认 Recovery deducted 标签：扣回行一旦渲染就会多出
    // 一行，toEqual 逐行比较整组三行时失败。
    expect(confirmRowTexts(html)).toEqual([
      "Workers to pay: 2",
      "Payable: NZ$1,550.00",
      "Actual payout: NZ$1,550.00",
    ]);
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
    // 没有扣回：扣回行不显示（#3743），与英文一致只有三行。
    expect(confirmRowTexts(html)).toEqual([
      "打款工人：2",
      "应付总额：NZ$1,550.00",
      "实付总额：NZ$1,550.00",
    ]);
  });

  const WITH_RECOVERY = {
    ...WITH_HISTORY,
    total: 155_000,
    recoveredTotal: 5_000,
    payoutTotal: 150_000,
  };

  it("有 Recovery：确认按钮与「实付」是扣回后的金额，四行依次显示且 Payable − Recovery = Actual payout（#375 人工决定 2、#2812）", () => {
    const html = renderPayouts(WITH_RECOVERY);

    expect(html).toContain("Confirm payout NZ$1,500.00");
    expect(html).not.toContain("Confirm payout NZ$1,550.00");
    expect(confirmRowTexts(html)).toEqual([
      "Workers to pay: 2",
      "Payable: NZ$1,550.00",
      "Recovery deducted: -NZ$50.00",
      "Actual payout: NZ$1,500.00",
    ]);
    // 统计卡仍是应付总额
    expect(html).toContain(">NZ$1,550.00</span>");
  });

  it("zh-CN 有 Recovery：应付 / 扣回 / 实付三行与确认按钮", () => {
    const html = renderPayouts({ ...WITH_RECOVERY, lang: "zh-CN" });

    expect(html).toContain("确认打款 NZ$1,500.00");
    expect(confirmRowTexts(html)).toEqual([
      "打款工人：2",
      "应付总额：NZ$1,550.00",
      "扣回 Recovery：-NZ$50.00",
      "实付总额：NZ$1,500.00",
    ]);
  });

  // #3532：确认提交的表单带 loaderData 下发的预览指纹——vitest 环境是
  // node 点不了按钮，这里手动触发 mock 弹窗的 onConfirm，断言 submit
  // 载荷；「点确认 → onConfirm」由 app/ui/dialog.test.tsx 覆盖。
  it("确认提交的表单带 loaderData 的预览指纹（#3532）", () => {
    renderPayouts({ ...WITH_HISTORY, previewFingerprint: FINGERPRINT });

    expect(captured.confirmProps).toBeDefined();
    captured.confirmProps!.onConfirm();
    expect(captured.submitTarget).toEqual({
      intent: "runPayout",
      expectedFingerprint: FINGERPRINT,
    });
  });

  it("action 返回 payoutChanged：destructive Alert 显示英文提示", () => {
    const html = renderPayouts(WITH_HISTORY, { error: "payoutChanged" });

    // 打断性提示按 role="alert" 定位（#1101：不在整段 HTML 里搜字），
    // 文案比对完整固定串。
    const alert = html.match(/<div role="alert"[^>]*>(.*?)<\/div><\/div><\/div>/s);
    expect(alert).not.toBeNull();
    expect(stripTags(alert![1]!)).toBe(
      "The payout amount has changed. Please review and confirm again.",
    );
  });

  it("action 返回 payoutChanged：Alert 显示中文提示", () => {
    const html = renderPayouts({ ...WITH_HISTORY, lang: "zh-CN" }, {
      error: "payoutChanged",
    });

    const alert = html.match(/<div role="alert"[^>]*>(.*?)<\/div><\/div><\/div>/s);
    expect(alert).not.toBeNull();
    expect(stripTags(alert![1]!)).toBe("打款金额已变化，请重新确认");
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
      // 非种子又没有姓名：loader 回落下发 id 本身（#1396），不再有
      //「Unknown user」。
      { workerId: "worker-3", workerName: "worker-3" },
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
      /<ul[^>]*>\s*<li>worker-3<\/li>\s*<li>Worker 2<\/li>\s*<\/ul>/,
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
    // 原因框不带原生 maxLength（POUT-022）：原生截断会把粘贴的超长文字
    // 悄悄剪掉；改受控输入，计数随框显示（空框 0/500）。
    expect(html).toMatch(/<textarea[^>]*name="reason"/s);
    expect(html).not.toMatch(
      /<textarea[^>]*name="reason"[^>]*maxLength/s,
    );
    expect(html).toContain(">0/500 characters</p>");
    expect(html).toContain(">Grant bonus</button>");
  });

  it("zh-CN：标题保留 Additional Bonus 英文，字段与按钮为中文", () => {
    const html = renderPayouts({ ...EMPTY_DATA, lang: "zh-CN" });

    expect(html).toContain("发放 Additional Bonus</h2>");
    expect(html).toContain(">工人 id</label>");
    expect(html).toContain(">金额（NZD）</label>");
    expect(html).toContain(">原因</label>");
    // 计数的中文文案（POUT-022，键与英文一致由字典类型约束保证）。
    expect(html).toContain(">0/500 字</p>");
    expect(html).toContain(">发放奖励</button>");
    // 成功 / 错误提示只随 fetcher.data 出现（SSR 静态标记里没有），交互
    // 状态由 e2e 覆盖；键与英文一致由 i18n 字典的类型约束保证。
  });
});

// #3329：Run payout 确认弹窗里的工人明细表——项目没装 jsdom，弹窗要点
// 「Run payout」才渲染，直接渲染导出的 PayoutConfirmLines（PayoutDrawerLines
// 同款理由）。列按 <th>/<td> 断言；底部的合计金额就是弹窗的实付总额。
// POUT-042（#3800）起长显示名单行截断、title 放全名，Amount 列不再被
// 挤出手机弹窗。
describe("打款页：确认弹窗的工人明细表（#3329）", () => {
  const CONFIRM_LINES: LoaderData["previewLines"] = [
    {
      workerId: "worker-1",
      workerName: "Worker 1",
      entryCount: 2,
      amount: 12_050,
    },
    {
      workerId: "worker-3",
      workerName: "王大锤",
      entryCount: 1,
      amount: 6_000,
    },
  ];

  const renderConfirmLines = (
    lines: LoaderData["previewLines"],
    lang: Lang = "en",
  ) =>
    renderToStaticMarkup(
      <PayoutConfirmLines lines={lines} payoutTotal={18_050} lang={lang} />,
    );

  /** 明细表的数据行：每格去掉标签后的文字，按行序。合计行不在表里
   *  （是表格下面的 <p>），不会被收进来。 */
  function confirmCellTexts(html: string): string[][] {
    return [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)]
      .map((row) =>
        [...row[1]!.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)].map((cell) =>
          stripTags(cell[1]!),
        ),
      )
      .filter((cells) => cells.length > 0);
  }

  it("三列表头 Worker / Entries / Amount，每位待打款工人一行名字、笔数、金额", () => {
    const html = renderConfirmLines(CONFIRM_LINES);

    // 表头按 <th> 断言，行按 <td>（防空过：先确认两行都在）
    const thead = html.match(/<thead>(.*?)<\/thead>/s)![1]!;
    expect(headerTexts(thead)).toEqual(["Worker", "Entries", "Amount"]);
    expect(confirmCellTexts(html)).toEqual([
      ["Worker 1", "2", "NZ$120.50"],
      ["王大锤", "1", "NZ$60.00"],
    ]);
  });

  it("长名字（≥20 字符）：名字单元格由截断层单行截断、title 放完整名字，Amount 单元格仍是完整金额（POUT-042）", () => {
    const longName = "Tanumafili Tuiasosopo Leota";
    const html = renderConfirmLines([
      { workerId: "worker-long", workerName: longName, entryCount: 2, amount: 12_050 },
    ]);

    const thead = html.match(/<thead>(.*?)<\/thead>/s)![1]!;
    expect(headerTexts(thead)).toEqual(["Worker", "Entries", "Amount"]);
    const cells = [...html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(
      (cell) => cell[1]!,
    );
    expect(cells).toHaveLength(3);
    // 名字格整段精确匹配（照 audit-log #3669 的写法）：上限写错、漏
    // truncate、title 不放全名都会变红。单行由截断层保证（truncate 含
    // nowrap），格子里不再有 whitespace-nowrap。
    expect(cells[0]).toBe(
      `<span class="block max-w-[7rem] truncate" title="${longName}">${longName}</span>`,
    );
    // Amount 格是完整金额，不被长名字挤掉。
    expect(stripTags(cells[2])).toBe("NZ$120.50");
    expect(cells[2]).toContain("whitespace-nowrap");
  });

  it("底部合计行：金额 = payoutTotal（与弹窗的实付汇总、确认按钮一致），笔数 = 各行之和", () => {
    const html = renderConfirmLines(CONFIRM_LINES);

    expect(paragraphTexts(html)).toEqual(["Total3NZ$180.50"]);
  });

  it("zh-CN：表头与合计是中文（工人 / 笔数 / 实付金额 / 合计），行内容不变", () => {
    const html = renderConfirmLines(CONFIRM_LINES, "zh-CN");

    const thead = html.match(/<thead>(.*?)<\/thead>/s)![1]!;
    expect(headerTexts(thead)).toEqual(["工人", "笔数", "实付金额"]);
    expect(paragraphTexts(html)).toEqual(["合计3NZ$180.50"]);
    expect(confirmCellTexts(html)).toEqual([
      ["Worker 1", "2", "NZ$120.50"],
      ["王大锤", "1", "NZ$60.00"],
    ]);
  });
});
