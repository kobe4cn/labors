// /login 渲染测试：选角色状态有小标题（字典 auth.role.title），#74 review 意见。
// #900 补：短信发送失败提示（action 返回 sms_failed）和发码按钮的加载状态。
// #1610 补：验证码步骤的 dev 取码提示只在 DEV 下显示。
// createRoutesStub 的初始渲染只有 idle 的 navigation，加载状态靠 mock
// useNavigation 切出 submitting（其余导出原样保留，只覆盖这一个 hook）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Lang } from "../i18n";
import Login from "./login";

const navigationState = vi.hoisted(() => ({
  state: "idle" as "idle" | "submitting",
  formData: undefined as FormData | undefined,
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    // 组件只读 state / formData；提交中的 location 等字段用不到，不给。
    useNavigation: () => ({
      state: navigationState.state,
      formData: navigationState.formData,
    }),
  };
});

beforeEach(() => {
  navigationState.state = "idle";
  navigationState.formData = undefined;
});

function renderWithActionData(actionData: unknown, lang: Lang = "en") {
  const Stub = createRoutesStub([{ id: "login", path: "/login", Component: Login }]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/login"]}
      hydrationData={{
        loaderData: { login: { lang } },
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

describe("/login 渲染：短信发送失败提示（#900）", () => {
  it("action 返回 sms_failed：手机号步骤显示发送失败提示（en）", () => {
    const html = renderWithActionData({
      step: "phone",
      redirectTo: "/",
      error: "sms_failed",
    });

    expect(html).toContain(
      "Failed to send the text message. Please try again in a minute.",
    );
  });

  it("action 返回 sms_failed：手机号步骤显示中文提示（zh-CN）", () => {
    const html = renderWithActionData(
      { step: "phone", redirectTo: "/", error: "sms_failed" },
      "zh-CN",
    );

    expect(html).toContain("短信发送失败，请稍后再试。");
  });
});

describe("/login 渲染：发码按钮加载状态（#900）", () => {
  function submitIntent(intent: string) {
    navigationState.state = "submitting";
    const formData = new FormData();
    formData.set("intent", intent);
    navigationState.formData = formData;
  }

  it("request 提交期间：按钮禁用、带 spinner，文字换成 Sending（en）", () => {
    submitIntent("request");

    const html = renderWithActionData(undefined);

    expect(html).toMatch(/<button[^>]* disabled/);
    expect(html).toContain("animate-spin");
    expect(html).toContain("Sending…");
    expect(html).not.toContain("Send code");
  });

  it("request 提交期间：zh-CN 按钮文字换成「发送中」", () => {
    submitIntent("request");

    const html = renderWithActionData(undefined, "zh-CN");

    expect(html).toMatch(/<button[^>]* disabled/);
    expect(html).toContain("发送中…");
    expect(html).not.toContain("获取验证码");
  });

  it("提交的是 verify（intent 不是 request）：发码按钮不进加载状态", () => {
    submitIntent("verify");

    const html = renderWithActionData(undefined);

    expect(html).not.toMatch(/<button[^>]* disabled/);
    expect(html).toContain("Send code");
  });

  it("非提交期间：按钮可点击，显示常规文案", () => {
    const html = renderWithActionData(undefined);

    expect(html).not.toMatch(/<button[^>]* disabled/);
    expect(html).toContain("Send code");
  });
});

// dev 取码提示（#1610）：#1507 起 dev 不再把验证码打到服务器日志，提示改成
// 用 scripts/dev-login-code-cli.ts 取码，且只在 DEV 下显示（生产构建没有这
// 句）。按元素断言：data-testid 抓出提示元素的完整文案（写法同
// worker.assignments.render.test.tsx 的徽章），不在整段 HTML 里搜字。
describe("/login 渲染：dev 取码提示（#1610）", () => {
  const CODE_STEP = { step: "code", phone: "+64210000001", redirectTo: "/" };
  const CASES: { lang: Lang; hint: string }[] = [
    {
      lang: "en",
      hint: 'Dev environment: get the code with npx tsx scripts/dev-login-code-cli.ts "<phone>".',
    },
    {
      lang: "zh-CN",
      hint: '开发环境：用 npx tsx scripts/dev-login-code-cli.ts "<手机号>" 取码。',
    },
  ];

  /** 页面上 dev 取码提示元素的完整文案，一条提示一个元素。 */
  function devHints(html: string): string[] {
    // renderToStaticMarkup 会转义文本里的 & < > " '，比对完整文案前还原。
    const entities: Record<string, string> = {
      "&amp;": "&",
      "&lt;": "<",
      "&gt;": ">",
      "&quot;": '"',
      "&#x27;": "'",
    };
    return Array.from(
      html.matchAll(/<p [^>]*data-testid="login-dev-hint"[^>]*>([^<]*)<\/p>/g),
      (match) => match[1]!.replace(/&(?:amp|lt|gt|quot|#x27);/g, (entity) => entities[entity]!),
    );
  }

  function expectCodeStep(html: string) {
    // 先确认渲染的是验证码步骤：提示紧跟在验证码输入框下面，停在填手机号
    // 那一步时「没有提示」是否定断言的空过。
    expect(html.match(/<input[^>]*name="code"/g)).toHaveLength(1);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(CASES)("DEV=true（$lang）：验证码步骤有且只有一条 dev 取码提示", ({ lang, hint }) => {
    vi.stubEnv("DEV", true);

    const html = renderWithActionData(CODE_STEP, lang);

    expectCodeStep(html);
    expect(devHints(html)).toEqual([hint]);
    expect(html).not.toContain("server log");
    expect(html).not.toContain("服务器日志");
  });

  it.each(CASES)("DEV=false（$lang）：验证码步骤不显示 dev 取码提示", ({ lang }) => {
    vi.stubEnv("DEV", false);

    const html = renderWithActionData(CODE_STEP, lang);

    expectCodeStep(html);
    expect(html).not.toContain('data-testid="login-dev-hint"');
    expect(html).not.toContain("dev-login-code-cli");
    expect(html).not.toContain("server log");
    expect(html).not.toContain("服务器日志");
  });
});
