// /operator/disputes 渲染测试（#1210，Dispute 7a/10）：表头按 <th>、
// 行链接的 href、空态按元素断言；en / zh-CN 两套文案。写法照
// app/routes/operator.jobs.render.test.tsx（createRoutesStub +
// hydrationData），布局与页面两层一起挂进 stub。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorLayout from "./operator";
import OperatorDisputesPage from "./operator.disputes";
import type { Lang } from "../i18n";
import type { AssignmentStatus } from "../core/ports";

// 与 operator.disputes.tsx loader 下发的行结构一致（标题已在服务端拼好）。
const ROWS: Array<{
  assignmentId: string;
  title: string;
  status: AssignmentStatus;
}> = [
  { assignmentId: "asg-1", title: "Steam-clean lounge carpet", status: "disputed" },
  { assignmentId: "asg-2", title: "Water-blast exterior walls", status: "rejected" },
];

function renderDisputes(
  rows: typeof ROWS,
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
  it("标题、表头按元素断言；每行链接指向证据页 /operator/disputes/<id>", () => {
    const html = renderDisputes(ROWS);

    expect(html).toContain("<h1");
    expect(html).toContain(">Disputes</h1>");
    // 表头按 <th> 断言，不在整页 HTML 里搜词（#1101）。
    expect(html).toContain(">Job</th>");
    expect(html).toContain(">Status</th>");
    // 链接 href 逐行断言（#1210 验收标准 1）。
    expect(html).toContain('href="/operator/disputes/asg-1"');
    expect(html).toContain('href="/operator/disputes/asg-2"');
    expect(html).toContain(">Steam-clean lounge carpet</a>");
    expect(html).toContain(">Water-blast exterior walls</a>");
  });

  it("状态徽章按行状态渲染（disputed / rejected）", () => {
    const html = renderDisputes(ROWS);

    // common.status.disputed / .rejected 的 en 文案各出现一次；被打回
    //（rejected）是「Sent back」（#1259），不再是「Rejected」。
    expect(html.match(/>In dispute</g)).toHaveLength(1);
    expect(html.match(/>Sent back</g)).toHaveLength(1);
    expect(html).not.toContain(">Rejected<");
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
  it("标题与表头：Dispute 保留英文、表头「工单 / 状态」", () => {
    const html = renderDisputes(ROWS, "zh-CN");

    expect(html).toContain(">Dispute</h1>");
    expect(html).toContain(">工单</th>");
    expect(html).toContain(">状态</th>");
  });

  it("状态徽章用 zh-CN 文案；有行时空态不出现", () => {
    const html = renderDisputes(ROWS, "zh-CN");

    expect(html.match(/>Dispute 中</g)).toHaveLength(1);
    // 被打回（rejected）是「被打回」（#1259），不再是「已拒绝」。
    expect(html.match(/>被打回</g)).toHaveLength(1);
    expect(html).not.toContain(">已拒绝<");
    expect(html).not.toContain(">没有待处理的 Dispute。<");
  });

  it("空列表：空态用 zh-CN 文案", () => {
    const html = renderDisputes([], "zh-CN");

    expect(html).toContain(">没有待处理的 Dispute。<");
  });
});
