// /login 渲染测试：选角色状态有小标题（字典 auth.role.title），#74 review 意见。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import Login from "./login";

function renderWithActionData(actionData: unknown) {
  const Stub = createRoutesStub([{ id: "login", path: "/login", Component: Login }]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/login"]}
      hydrationData={{
        loaderData: { login: { lang: "en" } },
        actionData: { login: actionData },
      }}
    />,
  );
}

describe("/login 渲染", () => {
  it("选角色状态：先显示 Choose your role 小标题，再显示描述", () => {
    const html = renderWithActionData({ step: "role", phone: "+64210000009", code: "123456" });

    expect(html).toContain("Choose your role");
    expect(html.indexOf("Choose your role")).toBeLessThan(
      html.indexOf("This number is new to Labors"),
    );
  });

  it("填手机号状态没有选角色标题", () => {
    const html = renderWithActionData(undefined);

    expect(html).not.toContain("Choose your role");
  });

  it("action 返回 role_not_allowed 时显示对应提示文案", () => {
    const html = renderWithActionData({
      step: "code",
      phone: "+64210000009",
      redirectTo: "/",
      error: "role_not_allowed",
    });

    expect(html).toContain("This role cannot be self-registered.");
  });

  // action 在跨站拒绝时 return 裸 403 Response，空 body 会被解析成 ""（#226
  // 同类问题）；null 是框架对「无 actionData」之外的另一种退化值。组件只认
  // 对象，其余按没有 actionData 渲染初始登录状态（填手机号第一步）。
  it.each([
    { label: "空字符串", actionData: "" },
    { label: "null", actionData: null },
  ])("actionData 为非对象（$label）：渲染不抛错，显示初始登录状态", ({ actionData }) => {
    const html = renderWithActionData(actionData);

    expect(html).toContain('name="phone"');
    expect(html).toContain("Send code");
    expect(html).not.toContain("Choose your role");
    expect(html).not.toContain("Enter the 6-digit code sent to");
  });
});
