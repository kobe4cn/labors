// Tier 规则页渲染测试：actionData 防御（#226 同类问题，PR #696 审查发现）。
// 写法照 app/routes/operator.payouts.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorTiersPage from "./operator.tiers";
import { DEFAULT_TIER_RULES } from "../core/tier";
import type { Lang } from "../i18n";

function renderTiers(actionData?: unknown): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.tiers",
      path: "/operator/tiers",
      Component: OperatorTiersPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/tiers"]}
      hydrationData={{
        loaderData: {
          "routes/operator.tiers": {
            lang: "en" as Lang,
            rules: [...DEFAULT_TIER_RULES],
          },
        },
        actionData:
          actionData === undefined
            ? undefined
            : { "routes/operator.tiers": actionData },
      }}
    />,
  );
}

describe("/operator/tiers 渲染：actionData 防御（#226）", () => {
  // action 曾 return 裸 403 Response，空 body 被解析成 "" 交给组件，
  // 取 values[...] 就抛 TypeError。去掉组件里的 typeof 判断这里会变红。
  it.each([
    { label: "空字符串", actionData: "" },
    { label: "null", actionData: null },
  ])("actionData 为非对象（$label）：渲染不抛错，回填当前规则", ({ actionData }) => {
    const html = renderTiers(actionData);

    expect(html).toContain('name="skilled.minCompletedJobs"');
    expect(html).toMatch(/name="skilled\.minCompletedJobs"[^>]*value="10"|value="10"[^>]*name="skilled\.minCompletedJobs"/);
  });

  it("400 时回填用户输入并显示字段错误", () => {
    const html = renderTiers({
      errors: { "newcomer.maxConcurrentAssignments": "outOfRange" },
      values: { "newcomer.maxConcurrentAssignments": "0" },
    });

    expect(html).toMatch(/name="newcomer\.maxConcurrentAssignments"[^>]*value="0"|value="0"[^>]*name="newcomer\.maxConcurrentAssignments"/);
    expect(html).toContain("outside the allowed range");
  });
});
