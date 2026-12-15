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
    requesterName: "Unknown user",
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

function renderList(rows: typeof ROWS, lang: Lang = "en"): string {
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
      initialEntries={["/operator/warranty-claims"]}
      hydrationData={{
        loaderData: {
          "routes/operator": { lang, userId: "user-1", isFinance: false },
          "routes/operator.warranty-claims": { lang, rows },
        },
      }}
    />,
  );
}

// 与 operator.warranty-claims.$claimId.tsx loader 下发的结构一致。
const DETAIL = {
  lang: "en" as Lang,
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
    workerName: "Worker 2",
    fee: "NZ$80.00",
    statusLabel: "Assigned",
    assignedAt: "9 Dec 2026, 9:00 pm",
  } as null | {
    workerName: string;
    fee: string;
    statusLabel: string;
    assignedAt: string;
  },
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
      ["Paint the fence", "Unknown user", "Worker 1", "Reassigned", "9 Dec 2026, 9:00 pm"],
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
});

describe("/operator/warranty-claims 渲染（zh-CN）", () => {
  it("标题与表头：Warranty Claim 保留英文、表头「工单 / 发单方 / 原工人 / 状态 / 提出时间」", () => {
    const html = renderList(ROWS, "zh-CN");

    expect(html).toContain(">Warranty Claim</h1>");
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
        requesterName: "未知用户",
        workerName: "工人 1",
        statusLabel: "已另派",
        raisedAt: "2026年12月9日 21:00",
      },
    ];
    const html = renderList(rows, "zh-CN");

    expect(dataRows(html).map((row) => row.map(text))).toEqual([
      ["Fix kitchen tap", "发单方 1", "工人 1", "已拒绝", "2026年12月8日 21:00"],
      ["Water-blast exterior walls", "发单方 1", "工人 2", "超时", "2026年12月10日 21:00"],
      ["Paint the fence", "未知用户", "工人 1", "已另派", "2026年12月9日 21:00"],
    ]);
  });

  it("空列表：空态用 zh-CN 文案", () => {
    const html = renderList([], "zh-CN");

    expect(dataRows(html)).toHaveLength(1);
    expect(text(dataRows(html)[0][0])).toBe(
      "没有等待运营处理的 Warranty Claim。",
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

  it("队列外的状态（statusLabel 为 null）：不出状态行", () => {
    const html = renderDetail({ statusLabel: null });

    expect(definitionRows(html).slice(0, 5)).toEqual([
      ["Job", "Paint the fence"],
      ["Requester", "Requester 1"],
      ["Original Worker", "Worker 1"],
      ["Raised", "8 Dec 2026, 9:00 pm"],
      ["Original language", "English"],
    ]);
  });

  it("原文语言未知（descriptionLangLabel 为 null）：显示「—」", () => {
    const html = renderDetail({ descriptionLangLabel: null });

    expect(definitionRows(html)[5]).toEqual(["Original language", "—"]);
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
        workerName: "工人 2",
        fee: "NZ$80.00",
        statusLabel: "已指派",
        assignedAt: "2026年12月9日 21:00",
      },
    });

    expect(html).toContain(">Warranty Claim</h1>");
    expect(html).toContain(">返回 Warranty Claim 队列</a>");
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
});
