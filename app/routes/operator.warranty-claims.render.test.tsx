// /operator/warranty-claims 与 /operator/warranty-claims/:claimId 渲染测试
//（#1544，质保 4a/6）：表头按 <th>、单元格按 <td>、详情按 <dt>/<dd> 断言
//（#1544 验收标准 1、3）；en / zh-CN 两套文案。loader 契约在
// operator.warranty-claims.test.ts，这里 loaderData 手造、渲染不碰库。写法
// 照 app/routes/operator.disputes.render.test.tsx（createRoutesStub +
// hydrationData）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorLayout from "./operator";
import OperatorWarrantyClaimsPage from "./operator.warranty-claims";
import OperatorWarrantyClaimDetailPage from "./operator.warranty-claims.$claimId";
import type { Lang } from "../i18n";

// 与 operator.warranty-claims.tsx loader 下发的行结构一致（已在服务端拼好）。
const ROWS = [
  {
    claimId: "c-1",
    title: "Fix kitchen tap",
    requesterName: "Requester 1",
    workerName: "Worker 1",
    statusLabel: "Refused",
    raisedAt: "8 Dec 2026, 9:00 pm",
  },
  {
    claimId: "c-2",
    title: "Water-blast exterior walls",
    requesterName: "Requester 1",
    workerName: "Worker 2",
    statusLabel: "Timed out",
    raisedAt: "10 Dec 2026, 9:00 pm",
  },
  {
    claimId: "c-3",
    title: "Paint the fence",
    // 非种子账号没有 displayName 时 loader 下发 id 本身（#1690）。
    requesterName: "requester-x",
    workerName: "Worker 1",
    statusLabel: "Reassigned",
    raisedAt: "9 Dec 2026, 9:00 pm",
  },
];

/** 表头（<th>）的文本，按出现顺序。 */
function headers(html: string): string[] {
  return [...html.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((match) =>
    text(match[1]),
  );
}

/** 数据行：每行是各 <td> 的内部 HTML（空态那一行也算一行）。 */
function dataRows(html: string): string[][] {
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
    .map((match) => match[1])
    .filter((row) => row.includes("<td"))
    .map((row) => [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]));
}

function text(cell: string): string {
  return cell.replace(/<[^>]+>/g, "");
}

/** 定义列表的 [标签, 值]，按出现顺序（多张卡片连在一起）。 */
function definitionRows(html: string): Array<[string, string]> {
  return [...html.matchAll(/<dt[^>]*>([\s\S]*?)<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/g)].map(
    (match) => [text(match[1]), text(match[2])],
  );
}

/**
 * 切出视图筛选的 <nav>。页面里还有 OperatorLayout 的主导航（在前面），
 * 不能从第一个 <nav> 切：从「全部」链接的 href 反查这段 nav 的起点。
 */
function filterNav(html: string): string {
  const anchorAt = html.indexOf('href="/operator/warranty-claims?view=all"');
  expect(anchorAt).toBeGreaterThan(-1);
  const start = html.lastIndexOf("<nav", anchorAt);
  const end = html.indexOf("</nav>", anchorAt);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end);
}

/** PageHeader 的说明元素（<p class="mt-1 …">，整页恰好一个）：完整文案断言用。 */
function headerDescription(html: string): string {
  const matches = [
    ...html.matchAll(/<p class="mt-1 text-sm text-muted-foreground">([\s\S]*?)<\/p>/g),
  ];
  expect(matches).toHaveLength(1);
  return text(matches[0]![1]!);
}

/** 切出确认弹窗（<dialog>…</dialog>），断言限定在弹窗内。 */
function dialogMarkup(html: string): string {
  const start = html.indexOf("<dialog");
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf("</dialog>", start);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end);
}

function renderList(
  rows: typeof ROWS,
  lang: Lang = "en",
  view: "queue" | "all" = "queue",
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator",
      path: "/operator",
      Component: OperatorLayout,
      children: [
        {
          id: "routes/operator.warranty-claims",
          path: "warranty-claims",
          Component: OperatorWarrantyClaimsPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[
        view === "all"
          ? "/operator/warranty-claims?view=all"
          : "/operator/warranty-claims",
      ]}
      hydrationData={{
        loaderData: {
          "routes/operator": { lang, userId: "user-1", isFinance: false },
          "routes/operator.warranty-claims": { lang, view, rows },
        },
      }}
    />,
  );
}

// 与 operator.warranty-claims.$claimId.tsx loader 下发的结构一致（#1546：
// 返修单带 id；表单入口的三个开关也是 loader 下发的）。
const DETAIL = {
  lang: "en" as Lang,
  // 返回队列的链接（#2983）：loader 按来源 ?from=all 拼好，默认队列不带 query。
  backHref: "/operator/warranty-claims",
  claimId: "c-3",
  jobId: "job-1",
  title: "Paint the fence",
  requesterName: "Requester 1",
  workerName: "Worker 1",
  statusLabel: "Reassigned" as string | null,
  raisedAt: "8 Dec 2026, 9:00 pm",
  description: "Tap is leaking again after the repair.",
  descriptionLangLabel: "English" as string | null,
  repair: {
    id: "repair-1",
    workerName: "Worker 2",
    fee: "NZ$80.00",
    statusLabel: "Assigned",
    assignedAt: "9 Dec 2026, 9:00 pm",
  } as null | {
    id: string;
    workerName: string;
    fee: string;
    statusLabel: string;
    assignedAt: string;
  },
  // 没有返修提交：返修凭证整块不渲染（#2804）。
  repairSubmittedAt: null as string | null,
  repairPhotos: [] as Array<{ src: string }>,
  repairNote: null as null | { text: string; lang: string | undefined },
  // 财务才有的表单入口：默认关着，名字口径的用例单独打开。
  isFinance: false,
  canAssign: false,
  canCancel: false,
};

function renderDetail(overrides: Partial<typeof DETAIL> = {}): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.warranty-claims.$claimId",
      path: "/operator/warranty-claims/:claimId",
      Component: OperatorWarrantyClaimDetailPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/warranty-claims/c-3"]}
      hydrationData={{
        loaderData: {
          "routes/operator.warranty-claims.$claimId": { ...DETAIL, ...overrides },
        },
      }}
    />,
  );
}

describe("/operator/warranty-claims 渲染（en）", () => {
  it("标题、五个表头按 <th> 断言", () => {
    const html = renderList(ROWS);

    expect(html).toContain("<h1");
    expect(html).toContain(">Warranty claims</h1>");
    expect(headers(html)).toEqual([
      "Job",
      "Requester",
      "Original Worker",
      "Status",
      "Raised",
    ]);
  });

  it("每个 <td> 的内容：Job 标题、Requester、原 Worker、状态、提出时间", () => {
    const html = renderList(ROWS);
    const rows = dataRows(html);

    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.map(text))).toEqual([
      ["Fix kitchen tap", "Requester 1", "Worker 1", "Refused", "8 Dec 2026, 9:00 pm"],
      [
        "Water-blast exterior walls",
        "Requester 1",
        "Worker 2",
        "Timed out",
        "10 Dec 2026, 9:00 pm",
      ],
      ["Paint the fence", "requester-x", "Worker 1", "Reassigned", "9 Dec 2026, 9:00 pm"],
    ]);
  });

  it("Job 标题是指向详情页的链接（每行一个）", () => {
    const html = renderList(ROWS);

    expect(dataRows(html).map((row) => row[0])).toEqual([
      expect.stringContaining('href="/operator/warranty-claims/c-1"'),
      expect.stringContaining('href="/operator/warranty-claims/c-2"'),
      expect.stringContaining('href="/operator/warranty-claims/c-3"'),
    ]);
  });

  // 点行进入详情：数据行可聚焦、可点击（跳转本身在 e2e 里点）。
  it("数据行可点击（tabindex + cursor-pointer），空态除外", () => {
    const html = renderList(ROWS);
    const trs = [...html.matchAll(/<tr([^>]*)>([\s\S]*?)<\/tr>/g)].filter((m) =>
      m[2].includes("<td"),
    );

    expect(trs).toHaveLength(3);
    for (const [, attrs] of trs) {
      expect(attrs).toContain('tabindex="0"');
      expect(attrs).toContain("cursor-pointer");
    }
  });

  it("空列表：只有一个全宽单元格的空态行，没有数据行", () => {
    const html = renderList([]);
    const rows = dataRows(html);

    expect(headers(html)).toHaveLength(5);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveLength(1);
    expect(text(rows[0][0])).toBe(
      "No warranty claims waiting for an Operator.",
    );
  });

  it("有行时空态不出现（先断言行数，否定断言才有定位）", () => {
    const html = renderList(ROWS);

    expect(dataRows(html)).toHaveLength(3);
    expect(html).not.toContain(">No warranty claims waiting for an Operator.<");
  });

  // 视图筛选（#2950）：两条 GET 链接，当前项带 aria-current="page"。
  it("视图筛选：Pending / All 两条链接，默认视图下 Pending 带 aria-current", () => {
    const html = renderList(ROWS);
    const nav = filterNav(html);
    const anchors = [...nav.matchAll(/<a[^>]*>/g)].map((match) => match[0]);

    expect(html).toContain('aria-label="Filter warranty claims"');
    expect(anchors).toHaveLength(2);
    const queue = anchors.find((a) =>
      a.includes('href="/operator/warranty-claims"'),
    );
    const all = anchors.find((a) =>
      a.includes('href="/operator/warranty-claims?view=all"'),
    );
    expect(queue).toBeDefined();
    expect(all).toBeDefined();
    // 当前项：默认队列视图下 Pending 高亮、All 没有。
    expect(nav).toContain(">Pending</a>");
    expect(nav).toContain(">All</a>");
    expect(queue).toContain('aria-current="page"');
    expect(all).not.toContain("aria-current");
  });

  it("视图筛选：?view=all 下 All 带 aria-current，Pending 没有", () => {
    const html = renderList(ROWS, "en", "all");
    const nav = filterNav(html);
    const anchors = [...nav.matchAll(/<a[^>]*>/g)].map((match) => match[0]);

    const queue = anchors.find((a) =>
      a.includes('href="/operator/warranty-claims"'),
    );
    const all = anchors.find((a) =>
      a.includes('href="/operator/warranty-claims?view=all"'),
    );
    expect(queue).not.toContain("aria-current");
    expect(all).toContain('aria-current="page"');
  });

  it("空列表（all 视图）：空态用 emptyAll 文案，不用队列的空态", () => {
    const html = renderList([], "en", "all");
    const rows = dataRows(html);

    expect(rows).toHaveLength(1);
    expect(text(rows[0][0])).toBe("No warranty claims yet.");
    expect(html).not.toContain(
      ">No warranty claims waiting for an Operator.<",
    );
  });

  // 页头说明跟随视图（#2983）：按 PageHeader 的说明元素断言完整文案。
  it("页头说明：默认视图是队列说明（description）", () => {
    const html = renderList(ROWS);

    expect(headerDescription(html)).toBe(
      "Warranty claims waiting for an Operator: refused by the original Worker, timed out, reassigned to another Worker, or with the Recovery of the refund escalated.",
    );
  });

  it("页头说明：?view=all 是全部视图的说明（descriptionAll）", () => {
    const html = renderList(ROWS, "en", "all");

    expect(headerDescription(html)).toBe(
      "All warranty claims, including redone and closed ones.",
    );
  });

  it("all 视图：行链接 href 以 ?from=all 结尾（默认视图的链接不带 query 的用例在上方）", () => {
    const html = renderList(ROWS, "en", "all");

    expect(dataRows(html).map((row) => row[0])).toEqual([
      expect.stringContaining('href="/operator/warranty-claims/c-1?from=all"'),
      expect.stringContaining('href="/operator/warranty-claims/c-2?from=all"'),
      expect.stringContaining('href="/operator/warranty-claims/c-3?from=all"'),
    ]);
  });
});

describe("/operator/warranty-claims 渲染（zh-CN）", () => {
  it("标题与表头：Warranty Claim 译作「返修申请」、表头「工单 / 发单方 / 原工人 / 状态 / 提出时间」", () => {
    const html = renderList(ROWS, "zh-CN");

    expect(html).toContain(">返修申请</h1>");
    expect(headers(html)).toEqual(["工单", "发单方", "原工人", "状态", "提出时间"]);
  });

  it("状态文案用 zh-CN（已拒绝 / 超时 / 已另派），人名用 zh-CN", () => {
    // 行里的串是 loader 按界面语言拼好的，这里换成 zh-CN 的串。
    const rows = [
      {
        ...ROWS[0],
        requesterName: "发单方 1",
        workerName: "工人 1",
        statusLabel: "已拒绝",
        raisedAt: "2026年12月8日 21:00",
      },
      {
        ...ROWS[1],
        requesterName: "发单方 1",
        workerName: "工人 2",
        statusLabel: "超时",
        raisedAt: "2026年12月10日 21:00",
      },
      {
        ...ROWS[2],
        // id 本身不随界面语言变（#1690）。
        requesterName: "requester-x",
        workerName: "工人 1",
        statusLabel: "已另派",
        raisedAt: "2026年12月9日 21:00",
      },
    ];
    const html = renderList(rows, "zh-CN");

    expect(dataRows(html).map((row) => row.map(text))).toEqual([
      ["Fix kitchen tap", "发单方 1", "工人 1", "已拒绝", "2026年12月8日 21:00"],
      ["Water-blast exterior walls", "发单方 1", "工人 2", "超时", "2026年12月10日 21:00"],
      ["Paint the fence", "requester-x", "工人 1", "已另派", "2026年12月9日 21:00"],
    ]);
  });

  it("空列表：空态用 zh-CN 文案", () => {
    const html = renderList([], "zh-CN");

    expect(dataRows(html)).toHaveLength(1);
    expect(text(dataRows(html)[0][0])).toBe("没有等待运营处理的返修申请。");
  });

  // 视图筛选（#2950）：zh-CN 的两条链接是「待处理 / 全部」，当前项带
  // aria-current；全部视图的空态用「还没有返修申请。」。
  it("视图筛选：待处理 / 全部 两条链接，全部视图下「全部」带 aria-current，空态用 emptyAll 文案", () => {
    const html = renderList([], "zh-CN", "all");
    const nav = filterNav(html);
    const anchors = [...nav.matchAll(/<a[^>]*>/g)].map((match) => match[0]);
    const rows = dataRows(html);

    expect(nav).toContain(">待处理</a>");
    expect(nav).toContain(">全部</a>");
    const queue = anchors.find((a) =>
      a.includes('href="/operator/warranty-claims"'),
    );
    const all = anchors.find((a) =>
      a.includes('href="/operator/warranty-claims?view=all"'),
    );
    expect(queue).not.toContain("aria-current");
    expect(all).toContain('aria-current="page"');
    expect(rows).toHaveLength(1);
    expect(text(rows[0][0])).toBe("还没有返修申请。");
    expect(html).not.toContain(">没有等待运营处理的返修申请。<");
  });

  // 页头说明跟随视图（#2983）：默认队列与 ?view=all 各一句。
  it("页头说明：默认视图用队列说明", () => {
    expect(headerDescription(renderList(ROWS, "zh-CN"))).toBe(
      "等待运营处理的返修申请：原工人拒绝、超时未响应、已另派工人返修，或 Recovery 追偿已升级。",
    );
  });

  it("页头说明：?view=all 用全部视图的说明", () => {
    expect(headerDescription(renderList(ROWS, "zh-CN", "all"))).toBe(
      "全部返修申请，含已返修、已关闭。",
    );
  });
});

describe("/operator/warranty-claims/:claimId 渲染（en）", () => {
  it("标题、返回队列的链接、Claim id", () => {
    const html = renderDetail();

    expect(html).toContain("<h1");
    expect(html).toContain(">Warranty claim</h1>");
    expect(html).toContain('href="/operator/warranty-claims"');
    expect(html).toContain(">Back to warranty claims</a>");
    expect(html).toContain(">c-3</p>");
  });

  it("Claim 卡逐行 <dt>/<dd>：Job 链到运营 Job 详情页、Requester、原 Worker、状态、提出时间、原文语言", () => {
    const html = renderDetail();

    expect(html).toContain("<h2");
    expect(html).toContain(">Claim</h2>");
    expect(definitionRows(html).slice(0, 6)).toEqual([
      ["Job", "Paint the fence"],
      ["Requester", "Requester 1"],
      ["Original Worker", "Worker 1"],
      ["Status", "Reassigned"],
      ["Raised", "8 Dec 2026, 9:00 pm"],
      ["Original language", "English"],
    ]);
    expect(html).toContain('href="/operator/jobs/job-1"');
  });

  it("说明显示原文（不翻译），在「Description」标题下", () => {
    const html = renderDetail();

    expect(html).toMatch(
      /<h3[^>]*>Description<\/h3><p[^>]*>Tap is leaking again after the repair\.<\/p>/,
    );
    expect(html).not.toContain("Machine translated");
  });

  // 用户内容只经 JSX 文本节点渲染：标签必须被转义（XSS）。
  it("说明里的 HTML 标签被转义", () => {
    const html = renderDetail({ description: "<script>alert(1)</script>" });

    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("返修单卡逐行 <dt>/<dd>：Worker、返修费、状态、指派时间", () => {
    const html = renderDetail();

    expect(html).toContain(">Reassigned repair</h2>");
    expect(definitionRows(html).slice(6)).toEqual([
      ["Worker", "Worker 2"],
      ["Repair fee", "NZ$80.00"],
      ["Status", "Assigned"],
      ["Assigned at", "9 Dec 2026, 9:00 pm"],
    ]);
  });

  it("没有返修单（repair 为 null）：返修单卡整块不渲染", () => {
    const html = renderDetail({ repair: null });

    // 先断言 Claim 卡在（恰好一张卡），否定断言才有定位。
    expect(html.match(/<h2/g)).toHaveLength(1);
    expect(html).toContain(">Claim</h2>");
    expect(html).not.toContain(">Reassigned repair</h2>");
    expect(definitionRows(html).map(([label]) => label)).not.toContain(
      "Repair fee",
    );
  });

  // #2950 起九种状态都有文案，loader 不再下发 null：队列外的状态（如
  // closed）状态行照常出。
  it("队列外的状态（closed）状态行照常出文案", () => {
    const html = renderDetail({ statusLabel: "Closed" });

    expect(definitionRows(html).slice(0, 5)).toEqual([
      ["Job", "Paint the fence"],
      ["Requester", "Requester 1"],
      ["Original Worker", "Worker 1"],
      ["Status", "Closed"],
      ["Raised", "8 Dec 2026, 9:00 pm"],
    ]);
  });

  it("原文语言未知（descriptionLangLabel 为 null）：显示「—」", () => {
    const html = renderDetail({ descriptionLangLabel: null });

    expect(definitionRows(html)[5]).toEqual(["Original language", "—"]);
  });

  // 返回链接跟随来源（#2983）：全部视图进来的 backHref 带 ?view=all，
  // 文案不变；默认队列的 href 已由上方用例断言。
  it("backHref 为全部视图：返回链接指向 /operator/warranty-claims?view=all", () => {
    const html = renderDetail({
      backHref: "/operator/warranty-claims?view=all",
    });

    expect(html).toContain('href="/operator/warranty-claims?view=all"');
    expect(html).toContain(">Back to warranty claims</a>");
  });
});

describe("/operator/warranty-claims/:claimId 渲染（zh-CN）", () => {
  it("标题、返回链接、Claim 卡与返修单卡的标签都用 zh-CN 文案", () => {
    const html = renderDetail({
      lang: "zh-CN",
      requesterName: "发单方 1",
      workerName: "工人 1",
      statusLabel: "已另派",
      raisedAt: "2026年12月8日 21:00",
      descriptionLangLabel: "简体中文",
      repair: {
        id: "repair-1",
        workerName: "工人 2",
        fee: "NZ$80.00",
        statusLabel: "已指派",
        assignedAt: "2026年12月9日 21:00",
      },
    });

    expect(html).toContain(">返修申请</h1>");
    expect(html).toContain(">返回返修申请队列</a>");
    expect(definitionRows(html)).toEqual([
      ["工单", "Paint the fence"],
      ["发单方", "发单方 1"],
      ["原工人", "工人 1"],
      ["状态", "已另派"],
      ["提出时间", "2026年12月8日 21:00"],
      ["原文语言", "简体中文"],
      ["工人", "工人 2"],
      ["返修费", "NZ$80.00"],
      ["状态", "已指派"],
      ["指派时间", "2026年12月9日 21:00"],
    ]);
    expect(html).toContain(">说明</h3>");
    expect(html).toContain(">返修单</h2>");
  });

  it("从全部视图进来：返回链接指向 /operator/warranty-claims?view=all，文案仍是「返回返修申请队列」", () => {
    const html = renderDetail({
      lang: "zh-CN",
      backHref: "/operator/warranty-claims?view=all",
    });

    expect(html).toContain('href="/operator/warranty-claims?view=all"');
    expect(html).toContain(">返回返修申请队列</a>");
  });
});

// 名字口径（#1690）：队列与详情下发的名字（displayName → 种子预置名 →
// id 本身）按元素原样渲染，表格 / 详情卡里不出现「Unknown user」（布局
// 外壳顶栏的操作员名不归本票，断言切在数据区内）。取名顺序的选择逻辑
// 在 loader 测试（operator.warranty-claims.test.ts）与 helper 测试覆盖。
describe("/operator/warranty-claims 渲染：名字口径（#1690）", () => {
  /** 每行的 [Requester, 原 Worker]，按列取（第 2、3 列），不搜整段 HTML。 */
  function partyColumns(html: string): string[][] {
    return dataRows(html).map((row) => [text(row[1]!), text(row[2]!)]);
  }

  /** 数据表格那段 HTML：否定断言切在这里，避开布局外壳的顶栏。 */
  function tableOf(html: string): string {
    const start = html.indexOf("<table");
    const end = html.indexOf("</table>", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return html.slice(start, end);
  }

  it("有 displayName 的 Worker：行的 Worker 列显示 displayName", () => {
    const rows = ROWS.map((row) => ({ ...row, workerName: "王大锤" }));
    const html = renderList(rows);

    expect(dataRows(html)).toHaveLength(3);
    expect(partyColumns(html)).toEqual([
      ["Requester 1", "王大锤"],
      ["Requester 1", "王大锤"],
      ["requester-x", "王大锤"],
    ]);
  });

  it("非种子账号没有 displayName：Requester 列显示 id 本身，表格里不出现「Unknown user」", () => {
    const html = renderList(ROWS);

    expect(dataRows(html)).toHaveLength(3);
    expect(partyColumns(html)).toEqual([
      ["Requester 1", "Worker 1"],
      ["Requester 1", "Worker 2"],
      ["requester-x", "Worker 1"],
    ]);
    expect(tableOf(html)).not.toContain("Unknown user");
  });
});

describe("/operator/warranty-claims/:claimId 渲染：名字口径（#1690）", () => {
  /** 详情卡与返修单卡的名字行：[标签, 值] 里挑人名的几行（弹窗先切掉）。 */
  function namePairs(html: string): Array<[string, string]> {
    const start = html.indexOf("<dialog");
    const withoutDialog =
      start === -1 ? html : html.replace(html.slice(start, html.indexOf("</dialog>", start) + "</dialog>".length), "");
    return definitionRows(withoutDialog).filter(([label]) =>
      ["Requester", "Original Worker", "Worker"].includes(label),
    );
  }

  it("有 displayName：原 Worker 与返修单 Worker（含取消另派确认弹窗）都显示 displayName", () => {
    const html = renderDetail({
      workerName: "王大锤",
      repair: { ...DETAIL.repair!, workerName: "王大锤" } as NonNullable<
        typeof DETAIL.repair
      >,
      // 取消另派的入口只有财务有（ADR 0006）；确认弹窗常驻静态标记
      //（SSR 不带 open），Worker 行的串跟返修单卡同源。
      isFinance: true,
      canCancel: true,
    });

    expect(namePairs(html)).toEqual([
      ["Requester", "Requester 1"],
      ["Original Worker", "王大锤"],
      ["Worker", "王大锤"],
    ]);
    expect(definitionRows(dialogMarkup(html))).toEqual([
      ["Job", "Paint the fence"],
      ["Worker", "王大锤"],
      ["Repair fee", "NZ$80.00"],
    ]);
  });

  it("非种子账号没有 displayName：Requester、原 Worker、返修单 Worker 显示 id 本身，不出现「Unknown user」", () => {
    const html = renderDetail({
      requesterName: "requester-x",
      workerName: "worker-x",
      repair: { ...DETAIL.repair!, workerName: "worker-x" } as NonNullable<
        typeof DETAIL.repair
      >,
    });

    expect(namePairs(html)).toEqual([
      ["Requester", "requester-x"],
      ["Original Worker", "worker-x"],
      ["Worker", "worker-x"],
    ]);
    // 详情页的 stub 不挂布局外壳，整页都不该有「Unknown user」。
    expect(html).not.toContain("Unknown user");
  });
});
