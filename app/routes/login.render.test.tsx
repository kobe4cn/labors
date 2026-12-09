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
});
