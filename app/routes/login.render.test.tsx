// /login 渲染测试：选角色状态有小标题（字典 auth.role.title），#74 review 意见。
// #900 补：短信发送失败提示（action 返回 sms_failed）和发码按钮的加载状态。
// #1610 补：验证码步骤的 dev 取码提示只在 DEV 下显示。
// #1735 补：选角色步骤的同意条款说明（在角色按钮之前）和登录页底部的公开页脚。
// createRoutesStub 的初始渲染只有 idle 的 navigation，加载状态靠 mock
// useNavigation 切出 submitting（其余导出原样保留，只覆盖这一个 hook）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Lang } from "../i18n";
import { t } from "../i18n";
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
      html.indexOf("This number is new to Worko"),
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

// 同意条款说明与公开页脚（#1735）：说明只出现在选角色步骤，页脚整页一个
// （contentinfo，在 main 之外）。页脚与说明各有一组 /terms、/privacy 链接，
// 整页按名字数会命中 2 个，先按元素切出再断言。
describe("/login 渲染：同意条款说明与公开页脚（#1735）", () => {
  const ROLE_STEP = { step: "role", phone: "+64210000179", code: "123456" };
  const AGREE_EN =
    "By continuing, you agree to our Terms of Service and Privacy Policy.";
  const AGREE_ZH = "继续即表示同意《服务条款》和《隐私政策》。";

  /** 含 marker 文字的 <p> 元素（完整 HTML）：同意说明一个页面只有一段。 */
  function paragraphsContaining(html: string, marker: string): string[] {
    return (html.match(/<p\b[^>]*>(?:(?!<\/p>)[\s\S])*?<\/p>/g) ?? []).filter(
      (element) => element.includes(marker),
    );
  }

  /** 元素 HTML 去掉标签后的纯文字（两种语言的同意文案都没有需转义的字符）。 */
  function textOf(element: string): string {
    return element.replace(/<[^>]+>/g, "");
  }

  /** 说明段里的条款与隐私链接各恰好一个（限元素内数，不吃页脚那组）。 */
  function expectAgreeLinks(element: string): void {
    expect(element.match(/href="\/terms"/g)).toHaveLength(1);
    expect(element.match(/href="\/privacy"/g)).toHaveLength(1);
    // 链接要看得出能点（#1735 review）：两个 <a> 都用 primary 色加下划线，
    // 不沿用 preflight 后继承正文 muted 色、无下划线的默认样式。
    const anchors = element.match(/<a\b[^>]*>/g) ?? [];
    expect(anchors).toHaveLength(2);
    for (const anchor of anchors) {
      expect(anchor).toMatch(/class="[^"]*\btext-primary\b[^"]*"/);
      expect(anchor).toMatch(/class="[^"]*\bunderline\b[^"]*"/);
    }
  }

  it("en：选角色步骤显示同意说明，条款与隐私链接各恰好一个，且在角色按钮之前", () => {
    const html = renderWithActionData(ROLE_STEP);

    const agree = paragraphsContaining(html, "By continuing, you agree to our");
    expect(agree).toHaveLength(1);
    // 完整文案（en 前缀末尾的空格不能丢）：链接文字与前后缀按顺序拼出。
    expect(textOf(agree[0]!)).toBe(AGREE_EN);
    expectAgreeLinks(agree[0]!);
    // 文档顺序：说明在第一个角色按钮（文字带全角破折号，唯一）之前。
    expect(html.indexOf("By continuing, you agree to our")).toBeLessThan(
      html.indexOf("Requester — post jobs with a fixed price"),
    );
  });

  it("zh-CN：选角色步骤显示中文同意说明，条款与隐私链接各恰好一个，且在角色按钮之前", () => {
    const html = renderWithActionData(ROLE_STEP, "zh-CN");

    const agree = paragraphsContaining(html, "继续即表示同意");
    expect(agree).toHaveLength(1);
    expect(textOf(agree[0]!)).toBe(AGREE_ZH);
    expectAgreeLinks(agree[0]!);
    expect(html.indexOf("继续即表示同意")).toBeLessThan(
      html.indexOf("发单方——发布一口价工单"),
    );
  });

  it("填手机号第一步：页面底部有公开页脚，指向 /privacy 与 /terms 的链接各一个", () => {
    const html = renderWithActionData(undefined);

    const footers = html.match(/<footer\b[\s\S]*?<\/footer>/g) ?? [];
    expect(footers).toHaveLength(1);
    expect(footers[0]!.match(/href="\/privacy"/g)).toHaveLength(1);
    expect(footers[0]!.match(/href="\/terms"/g)).toHaveLength(1);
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

// 短信未发出的开发提示（#2418）：开发环境发码短信失败仍进验证码步骤，
// action 带回 notice: "sms_failed_dev"，步骤顶部用非 destructive 的 Alert
// 提示用 dev-login-code-cli 取码，原 devHint 保留。标记只由 action 在
// 非生产环境写进返回值，页面按有无 notice 渲染，生产走不到。
describe("/login 渲染：验证码步骤的短信未发出提示（#2418）", () => {
  const CODE_STEP = {
    step: "code",
    phone: "+64210000001",
    redirectTo: "/",
    notice: "sms_failed_dev",
  };
  const CASES: { lang: Lang; notice: string }[] = [
    {
      lang: "en",
      notice:
        "The text message was not sent (dev environment). Get the code with dev-login-code-cli and enter it below.",
    },
    {
      lang: "zh-CN",
      notice: "短信没有发出去（开发环境），请用 dev-login-code-cli 取码后填入。",
    },
  ];

  /** 先确认渲染的是验证码步骤，避免否定断言在别的步骤空过（写法同上）。 */
  function expectCodeStep(html: string) {
    expect(html.match(/<input[^>]*name="code"/g)).toHaveLength(1);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(CASES)("$lang：验证码步骤顶部显示短信未发出提示，dev 取码提示保留", ({ lang, notice }) => {
    vi.stubEnv("DEV", true);

    const html = renderWithActionData(CODE_STEP, lang);

    expectCodeStep(html);
    // 提示是一个非 destructive 的 Alert（warning → role="alert"）：整页只有
    // 这一个，文案完整出现，且在验证码输入框之前（步骤顶部）。
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    expect(html).toContain(notice);
    expect(html.indexOf(notice)).toBeLessThan(html.indexOf('name="code"'));
    // 原 devHint 保留：两条提示各自一条，devHint 在验证码输入框下面。
    expect(html).toContain('data-testid="login-dev-hint"');
    expect(html.indexOf('data-testid="login-dev-hint"')).toBeGreaterThan(
      html.indexOf('name="code"'),
    );
  });

  it("action 不带 notice 的验证码步骤：不显示短信未发出提示", () => {
    vi.stubEnv("DEV", true);

    const html = renderWithActionData({
      step: "code",
      phone: "+64210000001",
      redirectTo: "/",
    });

    expectCodeStep(html);
    expect(html).not.toContain("短信没有发出去");
    expect(html).not.toContain("was not sent");
    expect(html).not.toContain('role="alert"');
  });
});

// 角色无效的已登录账号（AUTH-039，#3740）：loader 返回 invalidRole: true
// 时渲染异常说明与退出登录表单，不渲染手机号 / 验证码表单。手机号输入框
// 在普通渲染里存在（上面的用例断言过 name="phone"），否定断言不空过。
describe("/login 渲染：角色无效的已登录账号（AUTH-039）", () => {
  function renderWithLoaderData(
    loaderData: { invalidRole: boolean },
    lang: Lang = "en",
  ) {
    const Stub = createRoutesStub([{ id: "login", path: "/login", Component: Login }]);
    return renderToStaticMarkup(
      <Stub
        initialEntries={["/login"]}
        hydrationData={{
          loaderData: { login: { lang, redirectTo: "/", ...loaderData } },
        }}
      />,
    );
  }

  it.each([
    { lang: "en" as Lang },
    { lang: "zh-CN" as Lang },
  ])(
    "$lang：invalidRole 时说明标题唯一、退出登录表单在场，没有手机号表单",
    ({ lang }) => {
      const html = renderWithLoaderData({ invalidRole: true }, lang);

      // 整页唯一的一个 h1 就是异常说明，登录页自己的标题不在了。
      const title = t(lang, "common.home.invalidRole.title");
      expect(html.match(new RegExp(`<h1[^>]*>${title}</h1>`))?.length).toBe(1);
      expect(html.match(/<h1\b/g)?.length).toBe(1);
      expect(html).toContain(t(lang, "common.home.invalidRole.body"));

      // 出路是退出登录（原生 form 整页 POST /logout）。
      expect(html).toMatch(/<form action="\/logout" method="post">/);
      expect(html).toContain(t(lang, "common.ui.signOut"));

      // 手机号 / 验证码表单与去 /login 的入口都不渲染。
      expect(html).not.toContain('name="phone"');
      expect(html).not.toContain('name="code"');
      expect(html).not.toContain('href="/login"');
    },
  );

  it("invalidRole: false：照旧渲染手机号表单，没有退出登录表单", () => {
    const html = renderWithLoaderData({ invalidRole: false });

    expect(html).toContain('name="phone"');
    expect(html).not.toContain('action="/logout"');
  });
});
