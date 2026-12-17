// /operator/open-phases 渲染测试（#1896 浏览器验收）：先保存自动抢单成功
//（URL 带 ?saved=autoGrab）、再提交非法值得到 400 时，成功提示不能和字段
// 错误同时出现，否则用户会以为非法值已经存上。两张表单的 action 固定成
// /operator/open-phases，提交时不把 ?saved=autoGrab 带过去。
// 写法照 app/routes/operator.categories.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorOpenPhasesPage from "./operator.open-phases";
import {
  DEFAULT_AUTO_GRAB_CONFIG,
  DEFAULT_OPEN_PHASE_CONFIG,
} from "../core/ports/open-phase";

const ROUTE_ID = "routes/operator.open-phases";
const SAVED_TEXT = "Auto-grab settings saved.";

function renderPage(options: {
  url: string;
  savedAutoGrab: boolean;
  actionData?: unknown;
}): string {
  const Stub = createRoutesStub([
    {
      id: ROUTE_ID,
      path: "/operator/open-phases",
      Component: OperatorOpenPhasesPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[options.url]}
      hydrationData={{
        loaderData: {
          [ROUTE_ID]: {
            lang: "en",
            config: DEFAULT_OPEN_PHASE_CONFIG,
            autoGrab: { ...DEFAULT_AUTO_GRAB_CONFIG, dailyCap: 5 },
            savedAutoGrab: options.savedAutoGrab,
          },
        },
        ...(options.actionData === undefined
          ? {}
          : { actionData: { [ROUTE_ID]: options.actionData } }),
      }}
    />,
  );
}

describe("开放阶段配置页：自动抢单保存成功提示（#1896）", () => {
  it("?saved=autoGrab 且无 400：显示 role=status 的成功提示", () => {
    const html = renderPage({
      url: "/operator/open-phases?saved=autoGrab",
      savedAutoGrab: true,
    });
    expect(html).toContain('role="status"');
    expect(html).toContain(SAVED_TEXT);
  });

  it("保存成功后再提交非法值（400 带 intent=autoGrab）：字段错误出现，成功提示不出现", () => {
    const html = renderPage({
      url: "/operator/open-phases?saved=autoGrab",
      savedAutoGrab: true,
      actionData: {
        intent: "autoGrab",
        errors: { minIntervalMinutes: "invalid" },
        values: {
          manualGrabMinutes: "2",
          dailyCap: "5",
          minIntervalMinutes: "-1",
          minReliability: "60",
        },
      },
    });
    // 先断言字段错误确实渲染了，再做否定断言。
    expect(html).toContain("Enter a valid value.");
    expect(html).not.toContain(SAVED_TEXT);
  });

  it("保存成功后时长表单 400：成功提示也不出现（本次提交没有保存）", () => {
    const html = renderPage({
      url: "/operator/open-phases?saved=autoGrab",
      savedAutoGrab: true,
      actionData: {
        errors: { favoriteMinutes: "invalid" },
        values: { favoriteMinutes: "-1", priorityMinutes: "10" },
      },
    });
    expect(html).toContain('name="favoriteMinutes"');
    expect(html).not.toContain(SAVED_TEXT);
  });

  it("两张表单的 action 都固定为 /operator/open-phases（不带 ?saved=autoGrab）", () => {
    const html = renderPage({
      url: "/operator/open-phases?saved=autoGrab",
      savedAutoGrab: true,
    });
    const forms = [...html.matchAll(/<form [^>]*>/g)].map((m) => m[0]);
    expect(forms).toHaveLength(2);
    for (const form of forms) {
      expect(form).toContain('action="/operator/open-phases"');
    }
  });
});
