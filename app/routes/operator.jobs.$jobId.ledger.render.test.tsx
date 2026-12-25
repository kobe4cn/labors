// 财务工单资金流水页渲染测试（#2822）：「其他」类型带 memo 的格式走字典
// 模板（operator.jobLedger.type.otherWithMemo），en 用半角括号、zh 用全角
// 括号。写法照 app/routes/operator.credentials.render.test.tsx
// （createRoutesStub + hydrationData + renderToStaticMarkup）；组件渲染不碰
// 库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorJobLedgerPage from "./operator.jobs.$jobId.ledger";
import type { Lang } from "../i18n";

const ROUTE_ID = "routes/operator.jobs.$jobId.ledger";

function renderPage(lang: Lang): string {
  const Stub = createRoutesStub([
    {
      id: ROUTE_ID,
      path: "/operator/jobs/:jobId/ledger",
      Component: OperatorJobLedgerPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/jobs/job-1/ledger"]}
      hydrationData={{
        loaderData: {
          [ROUTE_ID]: {
            lang,
            jobId: "job-1",
            jobTitle: "Garden tidy-up",
            rows: [
              {
                id: "e-1",
                typeKey: "other",
                rawMemo: "Mystery adjustment",
                amountCents: 1234,
                fromKind: "guarantee",
                toKind: "other",
                refund: null,
                payout: null,
                atText: "2027-01-01 10:00",
              },
            ],
            totals: {
              collectedCents: 0,
              refundedCents: 0,
              paidToWorkerCents: 0,
              serviceFeeCents: 0,
            },
          },
        },
      }}
    />,
  );
}

describe("/operator/jobs/:jobId/ledger 渲染：「其他」类型带 memo", () => {
  it("en：半角括号 Other (memo)，没有全角括号", () => {
    const html = renderPage("en");

    expect(html).toContain("Other (Mystery adjustment)");
    expect(html).not.toContain("（");
  });

  it("zh-CN：全角括号 其他（memo）", () => {
    const html = renderPage("zh-CN");

    expect(html).toContain("其他（Mystery adjustment）");
  });
});
