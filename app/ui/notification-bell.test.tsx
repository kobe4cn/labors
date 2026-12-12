// NotificationBell 渲染测试（#836，站内通知 5a）：未读数 0 / 1 / 120 三档——
// 0 不渲染角标、1 显示「1」、120 显示「99+」；href 指向传入的 to、aria-label
// 用调用方传进来的 label（组件不 import 字典，#574）。走 react-router 的
// Link，需要 router 上下文（createRoutesStub，写法照 shell-requester.test.tsx）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import { NotificationBell } from "./notification-bell";

function renderBell(unreadCount: number, label = "Notifications") {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <NotificationBell
          to="/worker/notifications"
          unreadCount={unreadCount}
          label={label}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(<Stub initialEntries={["/"]} />);
}

describe("NotificationBell", () => {
  it("链接指向 to，aria-label 用传入的 label，本身 ≥44px（h-11 w-11）且 relative（角标的定位容器）", () => {
    const html = renderBell(0, "Notifications (2 unread)");
    const link = html.slice(0, html.indexOf(">"));

    expect(html).toContain('href="/worker/notifications"');
    expect(html).toContain('aria-label="Notifications (2 unread)"');
    expect(link).toContain("h-11");
    expect(link).toContain("w-11");
    expect(link).toContain("relative");
  });

  it("未读数 0：不渲染角标（没有 <span>）", () => {
    const html = renderBell(0);

    expect(html).not.toContain("<span");
  });

  it("未读数 1：角标显示「1」，absolute 定位、只用语义 token（bg-primary / text-on-primary）", () => {
    const html = renderBell(1);
    const badge = html.match(/<span[^>]*>1<\/span>/)?.[0];

    expect(badge).toBeDefined();
    expect(badge).toContain("absolute");
    expect(badge).toContain("bg-primary");
    expect(badge).toContain("text-on-primary");
    // 角标对读屏隐藏：未读数已经在链接的 aria-label 里，不要念两遍。
    expect(badge).toContain('aria-hidden="true"');
  });

  it("未读数 120：角标显示「99+」", () => {
    expect(renderBell(120)).toMatch(/<span[^>]*>99\+<\/span>/);
  });
});
