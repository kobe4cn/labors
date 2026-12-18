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

// 与 operator.disputes.tsx loader 下发的行结构一致（标题已在服务端拼好）。
// 一行验收阶段、一行质保期（#2027 的两种都覆盖）。
type Row =
  | {
      phase: "acceptance";
      assignmentId: string;
      title: string;
      status: AssignmentStatus;
    }
  | { phase: "warranty"; claimId: string; title: string };

const ROWS: Row[] = [
  {
    phase: "acceptance",
    assignmentId: "asg-1",
    title: "Steam-clean lounge carpet",
    status: "disputed",
  },
  {
    phase: "warranty",
    claimId: "claim-1",
    title: "Water-blast exterior walls",
  },
];

function renderDisputes(
  rows: Row[],
  lang: Lang = "en",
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
      initialEntries={["/operator/disputes"]}
      hydrationData={{
        loaderData: {
          "routes/operator": { lang, userId: "user-1", isFinance: false },
          "routes/operator.disputes": { lang, rows },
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
    expect(html.match(/>—</g)).toHaveLength(1);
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
    // 质保行状态列「—」；空态不出现。
    expect(html.match(/>—</g)).toHaveLength(1);
    expect(html).not.toContain(">没有待处理的 Dispute。<");
  });

  it("空列表：空态用 zh-CN 文案", () => {
    const html = renderDisputes([], "zh-CN");

    expect(html).toContain(">没有待处理的 Dispute。<");
  });
});
