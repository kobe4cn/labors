// 运营 Job 详情页渲染测试（#706 验收补测）：loader 契约在
// operator.jobs.$jobId.test.ts；这里只测组件把下发数据渲染成什么——电话是
// tel: 链接、没有当前 Worker 时整块不渲染、Organization 名下的 Job 显示
// Organization 名称。写法照 operator.categories.$categoryId.render.test.tsx
// （createRoutesStub + hydrationData），loaderData 手造，渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorJobDetailPage from "./operator.jobs.$jobId";
import type { Lang } from "../i18n";

const BASE = {
  lang: "en" as Lang,
  jobId: "job-1",
  isFinance: false,
  title: "Garden tidy-up",
  description: "Trim the hedge",
  address: "12 Main Street, Parnell, Auckland 1010",
  dropoff: null,
  timeWindow: "8 Jan, 9:00 am – 11:00 am",
  price: "$120.00",
  status: "grabbed",
  placedByName: "Requester 1",
  placedByPhone: "+64210000001",
  organizationName: null as string | null,
  worker: {
    name: "Worker 1",
    phone: "+64210000002",
    tierKey: "operator.tiers.tier.newcomer",
    assignmentStatus: "grabbed",
  } as null | {
    name: string;
    phone: string;
    tierKey: string;
    assignmentStatus: string;
  },
};

function render(overrides: Partial<typeof BASE> = {}): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.jobs.$jobId",
      path: "/operator/jobs/:jobId",
      Component: OperatorJobDetailPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/jobs/job-1"]}
      hydrationData={{
        loaderData: {
          "routes/operator.jobs.$jobId": { ...BASE, ...overrides },
        },
      }}
    />,
  );
}

describe("/operator/jobs/:jobId 渲染（#706）", () => {
  it("下单人与当前 Worker 的电话都渲染成 tel: 链接", () => {
    const html = render();
    expect(html).toContain('href="tel:+64210000001"');
    expect(html).toContain('href="tel:+64210000002"');
    expect(html).toContain("Current worker");
  });

  it("没有当前 Worker（worker 为 null）：Worker 区块整块不渲染", () => {
    const html = render({ worker: null });
    expect(html).not.toContain("Current worker");
    expect(html).not.toContain("tel:+64210000002");
    expect(html).toContain('href="tel:+64210000001"');
  });

  it("Organization 名下的 Job：显示 Organization 名称；普通 Job 不出现该行", () => {
    const org = render({ organizationName: "Acme Ltd" });
    expect(org).toContain(">Organization<");
    expect(org).toContain("Acme Ltd");
    const plain = render();
    expect(plain).not.toContain(">Organization<");
  });

  // #2094：登记网关外退款的入口只给财务 Operator——链接指向本 Job 的
  // /refunds 页；普通运营看不到（负面断言前先确认页面本体渲染了）。
  it("finance Operator：显示指向 /refunds 的登记入口", () => {
    const html = render({ isFinance: true });
    expect(html).toContain('href="/operator/jobs/job-1/refunds"');
    expect(html).toContain("Register external refunds");
    expect(html).toContain('href="/operator/jobs"');
  });

  it("general Operator：不显示登记入口", () => {
    const html = render({ isFinance: false });
    expect(html).toContain('href="/operator/jobs"');
    expect(html).not.toContain("/refunds");
    expect(html).not.toContain("Register external refunds");
  });
});
