// 网关外退款登记页渲染测试（#2094，#2139 补充）：loader / action 契约在
// operator.jobs.$jobId.refunds.test.ts；这里只测组件把下发数据渲染成什么
// ——每条分录的 memo 与金额都在表格里（财务按分录逐条退，一条分录对应
// 一笔退款）、按分录逐条退的提示、空状态。写法照
// operator.jobs.$jobId.render.test.tsx（createRoutesStub，loaderData 手造，
// 渲染不碰库）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorRefundRegistrationPage from "./operator.jobs.$jobId.refunds";
import type { Lang } from "../i18n";

type EntryFixture = {
  id: string;
  memo: string;
  amount: number;
  at: string;
};

const BASE = {
  lang: "en" as Lang,
  jobId: "job-1",
  jobTitle: "Move a fridge",
  entries: [
    {
      id: "entry-1",
      memo: "Refund Secured Amount",
      amount: 10_000,
      at: "8 Dec, 8:00 pm",
    },
    {
      id: "entry-2",
      memo: "Refund Service Fee",
      amount: 1_100,
      at: "8 Dec, 8:00 pm",
    },
  ] as EntryFixture[],
};

function render(overrides: Partial<typeof BASE> = {}): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.jobs.$jobId.refunds",
      path: "/operator/jobs/:jobId/refunds",
      Component: OperatorRefundRegistrationPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/jobs/job-1/refunds"]}
      hydrationData={{
        loaderData: {
          "routes/operator.jobs.$jobId.refunds": { ...BASE, ...overrides },
        },
      }}
    />,
  );
}

describe("/operator/jobs/:jobId/refunds 渲染（#2094）", () => {
  it("每条分录一行：memo 与金额都在（含平台服务费那条），返回工单的链接在", () => {
    const html = render();
    expect(html).toContain("Refund Secured Amount");
    expect(html).toContain("$100.00");
    expect(html).toContain("Refund Service Fee");
    expect(html).toContain("$11.00");
    expect(html).toContain('href="/operator/jobs/job-1"');
    expect(html).toContain("Back to job");
  });

  // #2139：提示要写明按分录逐条退款、金额必须等于分录。
  it("页面顶部有按分录逐条退款的提示", () => {
    const html = render();
    expect(html).toContain("one refund per entry");
    expect(html).toContain("must equal the entry amount exactly");
  });

  it("没有待登记分录：空状态", () => {
    const html = render({ entries: [] });
    expect(html).toContain("No refund entries to register");
    expect(html).not.toContain("Refund Secured Amount");
  });
});
