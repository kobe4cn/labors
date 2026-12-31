// /operator/disputes 渲染测试（#1210，Dispute 7a/10；#2027 加「阶段」列）：
// 表头按 <th>、行链接的 href、空态按元素断言；en / zh-CN 两套文案。写法照
// app/routes/operator.jobs.render.test.tsx（createRoutesStub +
// hydrationData），布局与页面两层一起挂进 stub。链接按可访问名断言
//（linkHrefsByName，代替 getByRole("link")：恰好一个、href 是什么）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorLayout from "./operator";
import OperatorDisputesPage from "./operator.disputes";
import { linkHrefsByName } from "../test/markup";
import type { Lang } from "../i18n";
import type { AssignmentStatus } from "../core/ports";
import type { DisputeOrigin } from "../operator/disputes";

// 与 operator.disputes.tsx loader 下发的行结构一致（标题已在服务端拼好）。
// 一行验收阶段、一行质保期（#2027 的两种都覆盖）。
type Row =
  | {
      phase: "acceptance";
      assignmentId: string;
      title: string;
      status: AssignmentStatus;
      origin: DisputeOrigin;
    }
  | { phase: "warranty"; claimId: string; title: string };

const ROWS: Row[] = [
  {
    phase: "acceptance",
    assignmentId: "asg-1",
    title: "Steam-clean lounge carpet",
    status: "disputed",
    origin: "twoRejections",
  },
  {
    phase: "warranty",
    claimId: "claim-1",
    title: "Water-blast exterior walls",
  },
];

// 三种来源各一行（#1351），加一行质保行（来源列「—」）。
const ORIGIN_ROWS: Row[] = [
  {
    phase: "acceptance",
    assignmentId: "asg-esc",
    title: "Escalated job",
    status: "disputed",
    origin: "escalated",
  },
  {
    phase: "acceptance",
    assignmentId: "asg-two",
    title: "Twice rejected job",
    status: "disputed",
    origin: "twoRejections",
  },
  {
    phase: "acceptance",
    assignmentId: "asg-other",
    title: "Worker raised job",
    status: "disputed",
    origin: "other",
  },
  {
    phase: "warranty",
    claimId: "claim-1",
    title: "Warranty job",
  },
];

/**
 * 找出含链接文字 title 的那一行 <tr>，返回各 <td> 去掉标记后的文字；
 * 断言调用方先确认恰好一行（否则 toHaveLength 先红）。
 */
function rowCells(html: string, title: string): string[][] {
  const rows: string[][] = [];
  for (const tr of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(
      (td) => td[1].replace(/<[^>]+>/g, "").trim(),
    );
    if (cells.includes(title)) rows.push(cells);
  }
  return rows;
}

/**
 * 分页数据（#3627 loader 下发的 page / total / pageSize）：默认单页
 *（total = 本页行数），Pager 只有一页不渲染，既有用例不受影响。
 */
function renderDisputes(
  rows: Row[],
  lang: Lang = "en",
  pageData: { page: number; total: number; pageSize: number } = {
    page: 1,
    total: rows.length,
    pageSize: 50,
  },
  search: string = "",
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator",
      path: "/operator",
      Component: OperatorLayout,
      children: [
        {
          id: "routes/operator.disputes",
          path: "disputes",
          Component: OperatorDisputesPage,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[
        search === "" ? "/operator/disputes" : `/operator/disputes?${search}`,
      ]}
      hydrationData={{
        loaderData: {
          "routes/operator": { lang, userId: "user-1", isFinance: false },
          "routes/operator.disputes": { lang, rows, ...pageData },
        },
      }}
    />,
  );
}

describe("/operator/disputes 渲染（en）", () => {
  it("标题、表头按元素断言（含「Stage」）；每行链接指向对应证据页", () => {
    const html = renderDisputes(ROWS);

    expect(html).toContain("<h1");
    expect(html).toContain(">Disputes</h1>");
    // 表头按 <th> 断言（th 即 columnheader 角色），不在整页 HTML 里搜词
    //（#1101；#2027 新增「Stage」列）。
    expect(html).toContain(">Stage</th>");
    expect(html).toContain(">Job</th>");
    expect(html).toContain(">Status</th>");
    // 链接 href 按可访问名逐行断言（#1210 验收标准 1；#2027 质保行链到
    // /operator/disputes/warranty/<claimId>）。
    expect(
      linkHrefsByName(html, "Steam-clean lounge carpet"),
    ).toEqual(["/operator/disputes/asg-1"]);
    expect(linkHrefsByName(html, "Water-blast exterior walls")).toEqual([
      "/operator/disputes/warranty/claim-1",
    ]);
  });

  it("阶段列按行显示 Acceptance / Warranty；质保行状态列是「—」", () => {
    const html = renderDisputes(ROWS);

    // 阶段列是纯文本 td，每行恰好一个。
    expect(html.match(/>Acceptance</g)).toHaveLength(1);
    expect(html.match(/>Warranty</g)).toHaveLength(1);
    // 质保行不查 Claim，状态列「—」恰好一个；验收行照常是状态徽章。
    // 来源列在质保行也是「—」（#1351），合计两个。
    expect(html.match(/>—</g)).toHaveLength(2);
    expect(html.match(/>In dispute</g)).toHaveLength(1);
  });

  it("空列表：只有空态文案，没有表格数据行", () => {
    const html = renderDisputes([]);

    expect(html).toContain(">No disputes waiting for a decision.<");
    expect(html).not.toContain("Steam-clean lounge carpet");
  });

  it("有行时空态不出现（先断言表格恰好一个，断言才有定位）", () => {
    const html = renderDisputes(ROWS);

    expect(html.match(/<table/g)).toHaveLength(1);
    expect(html).not.toContain(">No disputes waiting for a decision.<");
  });
});

describe("/operator/disputes 来源列（#1351）", () => {
  it("en：表头「Origin」按 <th> 断言；每行来源单元格对应文案，质保行「—」", () => {
    const html = renderDisputes(ORIGIN_ROWS);

    expect(html).toContain(">Origin</th>");
    // 列顺序：阶段、工单、状态、来源。
    expect(rowCells(html, "Escalated job")).toEqual([
      ["Acceptance", "Escalated job", "In dispute", "Escalated after rework"],
    ]);
    expect(rowCells(html, "Twice rejected job")).toEqual([
      ["Acceptance", "Twice rejected job", "In dispute", "Rejected twice"],
    ]);
    expect(rowCells(html, "Worker raised job")).toEqual([
      ["Acceptance", "Worker raised job", "In dispute", "Other"],
    ]);
    expect(rowCells(html, "Warranty job")).toEqual([
      ["Warranty", "Warranty job", "—", "—"],
    ]);
  });

  it("zh-CN：表头「来源」；返工后交终裁 / 两次打回 / 其他", () => {
    const html = renderDisputes(ORIGIN_ROWS, "zh-CN");

    expect(html).toContain(">来源</th>");
    expect(rowCells(html, "Escalated job")).toEqual([
      ["验收", "Escalated job", "Dispute 中", "返工后交终裁"],
    ]);
    expect(rowCells(html, "Twice rejected job")).toEqual([
      ["验收", "Twice rejected job", "Dispute 中", "两次打回"],
    ]);
    expect(rowCells(html, "Worker raised job")).toEqual([
      ["验收", "Worker raised job", "Dispute 中", "其他"],
    ]);
    expect(rowCells(html, "Warranty job")).toEqual([
      ["质保期", "Warranty job", "—", "—"],
    ]);
  });
});

describe("/operator/disputes 渲染（zh-CN）", () => {
  it("标题与表头：Dispute 保留英文、表头「阶段 / 工单 / 状态」", () => {
    const html = renderDisputes(ROWS, "zh-CN");

    expect(html).toContain(">Dispute</h1>");
    expect(html).toContain(">阶段</th>");
    expect(html).toContain(">工单</th>");
    expect(html).toContain(">状态</th>");
  });

  it("阶段列用 zh-CN 文案（验收 / 质保期）；Acceptance 不写英文", () => {
    const html = renderDisputes(ROWS, "zh-CN");

    expect(html.match(/>验收</g)).toHaveLength(1);
    expect(html.match(/>质保期</g)).toHaveLength(1);
    expect(html).not.toContain(">Acceptance<");
  });

  it("状态徽章用 zh-CN 文案；有行时空态不出现", () => {
    const html = renderDisputes(ROWS, "zh-CN");

    expect(html.match(/>Dispute 中</g)).toHaveLength(1);
    // 质保行状态列与来源列「—」；空态不出现。
    expect(html.match(/>—</g)).toHaveLength(2);
    expect(html).not.toContain(">没有待处理的 Dispute。<");
  });

  it("空列表：空态用 zh-CN 文案", () => {
    const html = renderDisputes([], "zh-CN");

    expect(html).toContain(">没有待处理的 Dispute。<");
  });
});

// No-show 申诉（#2620）：判定 No-show 后 Assignment 是 withdrawn，来源列按
// <td> 断言「No-show appeal / No-show 申诉」（No-show 按 GLOSSARY 不译）。
// Stage 列（#3319）：申诉行不再是 Acceptance，显示专属阶段名 No-show
//（同样不译）；验收阶段的其他来源行不受影响。
describe("/operator/disputes 来源列：No-show 申诉（#2620，#3319 Stage 列）", () => {
  const NO_SHOW_ROWS: Row[] = [
    {
      phase: "acceptance",
      assignmentId: "asg-ns",
      title: "No-show job",
      status: "withdrawn",
      origin: "noShow",
    },
  ];

  it("en：Stage 单元格「No-show」（不是 Acceptance），来源单元格「No-show appeal」，链接到证据页", () => {
    const html = renderDisputes(NO_SHOW_ROWS);

    expect(rowCells(html, "No-show job")).toEqual([
      ["No-show", "No-show job", "Withdrawn", "No-show appeal"],
    ]);
    expect(linkHrefsByName(html, "No-show job")).toEqual([
      "/operator/disputes/asg-ns",
    ]);
  });

  it("zh-CN：Stage 单元格不译（「No-show」，不是「验收」），来源单元格「No-show 申诉」", () => {
    const html = renderDisputes(NO_SHOW_ROWS, "zh-CN");

    expect(rowCells(html, "No-show job")).toEqual([
      ["No-show", "No-show job", "已退出", "No-show 申诉"],
    ]);
  });
});

// 分页条（#3627）：多页时显示页码与总数；翻页链接从当前 query 复制、
// 只改 page（page=1 不写进 URL）；单页不渲染。
describe("/operator/disputes 分页条（#3627）", () => {
  const ROW: Row = {
    phase: "acceptance",
    assignmentId: "asg-pager",
    title: "Pager job",
    status: "disputed",
    origin: "other",
  };

  it("单页：不渲染分页条", () => {
    const html = renderDisputes([ROW]);

    expect(html).not.toContain("Page 1 of 1");
    expect(linkHrefsByName(html, "Next")).toEqual([]);
  });

  it("第 1 页（共 2 页 51 条）：显示页码与总数，下一页链接 ?page=2", () => {
    const html = renderDisputes([ROW], "en", {
      page: 1,
      total: 51,
      pageSize: 50,
    });

    expect(html).toContain("Page 1 of 2 · 51 total");
    expect(linkHrefsByName(html, "Next")).toEqual([
      "/operator/disputes?page=2",
    ]);
  });

  it("最后一页：下一页只是占位没有链接；上一页保留其余 query、page=1 不写进 URL", () => {
    const html = renderDisputes(
      [ROW],
      "zh-CN",
      { page: 2, total: 51, pageSize: 50 },
      "foo=bar",
    );

    expect(html).toContain("第 2 / 2 页 · 共 51 条");
    // 上一页链接：保留 foo=bar，page 回到第 1 页时不写进 URL。
    expect(linkHrefsByName(html, "上一页")).toEqual([
      "/operator/disputes?foo=bar",
    ]);
    // 下一页已是占位 span（没有 href）。
    expect(linkHrefsByName(html, "下一页")).toEqual([]);
    expect(html).not.toContain("page=3");
  });
});
