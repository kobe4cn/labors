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
  // 取 values[...] 就抛 TypeError。组件经 formResultOf（app/form-result.ts）
  // 只认对象："" / null 一律按没有 action 数据渲染、回填当前规则。组件
  // 不经 formResultOf 收窄时「空字符串」这条会变红（"".values 是
  // undefined，再取 [key] 抛 TypeError）；null 被 ?. 短路，那条不会变红，
  // 判断本身由 formResultOf 的单测锁住。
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

  // #1159：newcomer 锁定错（门槛字段）走专用文案，与并发上限的
  // outOfRange（并发上限不是门槛，newcomer 可以设）区分开。
  it("newcomerLocked 时显示兜底档专用文案", () => {
    const html = renderTiers({
      errors: { "newcomer.requiresCredential": "newcomerLocked" },
      values: { "newcomer.requiresCredential": "on" },
    });

    expect(html).toContain("Newcomer is the fallback tier");
    expect(html).not.toContain("outside the allowed range");
  });
});
