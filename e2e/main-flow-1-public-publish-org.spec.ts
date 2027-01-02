// 主链路 e2e 第 1 段（共 4 段，#3974）：未登录能看的页面、发布页与
// Organization。原 main-flow.spec.ts 的第 1–52 条用例，正文未改。四个文件
// 按字母序 = 原来的用例顺序：本文件 →
// main-flow-2-first-job-grab-chat.spec.ts（第一张 Job 的发布、抢单、通知、
// 聊天）→ main-flow-3-4-core.spec.ts（核心流程）→
// main-flow-5-warranty-identity-audit.spec.ts（质保、定位、身份核验、审计）。
// 各文件都能在新库上单独跑；共用的手机号常量和 helper 在
// support/main-flow-shared.ts。整条主链路的说明见
// main-flow-3-4-core.spec.ts 文件头。
//
// 本文件只有 requester-1 一个会话：beforeAll 只建 context，登录仍在正文的
// 用例里（未登录断言排在他前面）。
import {
  expect,
  test,
  type Browser,
  type Page,
  type Request,
} from "@playwright/test";
import { createCookie } from "react-router";
import { t } from "../app/i18n";
import { assertCents } from "../app/core/money";
import { effectiveFeeRates } from "../app/core/fee-rates";
import { quoteFees } from "../app/requester/fee-quote";
import { TIME_ZONE } from "../app/i18n/datetime";
import { formatNzd } from "../app/i18n/money";
import { pool, repo } from "./support/db";
import { stubRequests } from "./support/external-api-stub";
import {
  CANDIDATE_FIELDS,
  CANDIDATE_ID,
  CANDIDATE_LABEL,
  CANDIDATE_LAT,
  CANDIDATE_LNG,
  CANDIDATE_QUERY,
  KEYBOARD_CANDIDATES,
  KEYBOARD_QUERY,
  NO_MATCH_QUERY,
  PARTIAL_CANDIDATE,
  PARTIAL_QUERY,
  SLOW_CANDIDATE,
  SLOW_DELAY_MS,
  SLOW_QUERY,
} from "./support/address-candidate";
import { switchLang } from "./support/lang";
import { login, loginSoon } from "./support/login";
import {
  REQUESTER_PHONE,
  WORKER_PHONE,
  demoOrganization,
  expectPaymentMethodPageForbidden,
  PAYMENT_METHOD_ACTION_FORMS,
  PAYMENT_METHOD_ACTION_TARGETS,
} from "./support/main-flow-shared";
import { submitNativeForm } from "./support/native-form";
import { clickNav, waitForHydration } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { seedE2eOrganization } from "./support/flow";

// #1610：从没发过码的临时号（不在 seed / 夹具里，也没有用例给它发码）。
// 登录页验证码步骤的用例拿它提交错误验证码，action 回 no_challenge：不写
// 库、不计尝试次数，用几次都不影响别的账号。
const NO_CHALLENGE_PHONE = "021 999 0001";

/** 账号页的保存请求（客户端 <Form> 提交，POST 发往 /account.data）。 */
function accountPost(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.request().url().endsWith("/account.data"),
  );
}

/** 账号页的 loader 重验证请求（保存后框架发的 GET，data() 响应也重验证）。 */
function accountRevalidate(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.request().url()).pathname === "/account.data",
  );
}

test.describe.serial("主链路（1/4）：未登录页、发布页与 Organization", () => {
  let requesterPage: Page | undefined;

  test.beforeAll(async ({ browser }) => {
    // 手建 context 要自己给 baseURL（config 的 use 只作用于默认 context）。
    requesterPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
  });

  test.afterAll(async () => {
    await requesterPage?.context().close();
  });

  // #572：公共首页换成简单欢迎页（模板 Welcome 已删），文案走字典。未登录时
  // 语言走 lang cookie；语言切换只剩 en / zh-CN 两项（#584 已去掉繁体中文）。
  // 断言完切回英文，不把语言偏好漏给后面的步骤（同 #362 的写法）。
  test("首页：未登录看到欢迎文案与登录链接，语言切换生效（#572）", async () => {
    const page = requesterPage!;
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Welcome to Worko",
    );
    await expect(
      page.getByRole("link", { name: "Log in" }),
    ).toHaveAttribute("href", "/login");
    // 模板的 React Router 宣传块已随 app/welcome/ 删除。
    await expect(page.getByText("React Router")).toHaveCount(0);
    // 语言切换只有两个选项，选项显示语言自身的名称，不随界面语言翻译（#584、#2440）。
    const langSelect = page.getByLabel("Language");
    await expect(langSelect.locator("option")).toHaveCount(2);
    await expect(langSelect.locator("option")).toHaveText([
      "English",
      "中文",
    ]);
    // 选中即切换（#2440）：水合后的页面上没有可见的「切换」按钮。noscript
    // 里的退路在启用 JS 的浏览器里是纯文本，角色查询找不到它；若水合失败
    // React 把 noscript 子树客户端渲染出来，这里就会变红。
    await expect(
      page.getByRole("button", { name: /Switch|切换/ }),
    ).toHaveCount(0);
    await expect(langSelect).toHaveValue("en");

    // 选中即切换（#2440 Browser check）：带查询串打开首页，等水合完（水合前
    // 改下拉不会提交），在下拉里选「中文」，不点任何按钮页面就换成中文；
    // 路径和查询串不变，下拉选中 zh-CN，aria-label 换成「语言」。
    await page.goto("/?from=e2e");
    await page.waitForLoadState("networkidle");
    await page.getByLabel("Language").selectOption("zh-CN");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page).toHaveURL(/\/\?from=e2e$/);
    const zhSelect = page.getByLabel("语言");
    await expect(zhSelect).toHaveValue("zh-CN");
    await expect(zhSelect).toHaveAttribute("aria-label", "语言");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "欢迎使用 Worko",
    );
    // 键盘可操作：从页首按 Tab 第一个落到语言下拉，全局 :focus-visible 的
    // 焦点环（实线 outline）可见。
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.keyboard.press("Tab");
    await expect(zhSelect).toBeFocused();
    await expect(zhSelect).toHaveCSS("outline-style", "solid");
    await expect(
      page.getByRole("link", { name: "登录" }),
    ).toHaveAttribute("href", "/login");

    await switchLang(page, "en", "/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Welcome to Worko",
    );
  });

  // #1717：公开法务页 /privacy、/terms 未登录可访问，正文来自 app/legal，
  // draft 时顶部有「待律师定稿」标记。排在 Requester 登录之前（此刻没有会话）；
  // 用页顶的语言切换（选中即切换，#2440）切中文，断言完切回英文。
  test("法务页：未登录打开 /privacy 与 /terms，200、待定稿标记，语言切换生效（#1717）", async () => {
    const page = requesterPage!;
    const privacy = await page.goto("/privacy");
    expect(privacy?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Privacy Policy",
    );
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(page.getByRole("alert")).toContainText(
      "Awaiting final legal review",
    );
    const sections = page.getByRole("heading", { level: 2 });
    for (const heading of ["Mobile number", "Location", "Photos", "Bank account"]) {
      await expect(sections.filter({ hasText: heading })).toHaveCount(1);
    }

    await page.getByLabel("Language").selectOption("zh-CN");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "隐私政策",
    );
    await expect(page).toHaveURL(/\/privacy$/);
    await expect(page.getByRole("alert")).toContainText("待律师定稿");
    for (const heading of ["手机号", "定位", "照片", "银行账号"]) {
      await expect(sections.filter({ hasText: heading })).toHaveCount(1);
    }

    await switchLang(page, "en", "/terms");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Terms of Service",
    );
    const terms = await page.goto("/terms");
    expect(terms?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Terms of Service",
    );
    await expect(page.getByRole("alert")).toContainText(
      "Awaiting final legal review",
    );
  });

  // #1734：首页介绍页、/privacy、/terms 底部的公开页脚（contentinfo，在
  // main 之外）各有隐私政策与服务条款两个链接，文字随语言变化。排在 Requester
  // 登录之前（首页要未登录才是介绍页）；断言完切回英文。
  test("公开页脚：首页与法务页底部有隐私政策、服务条款链接，随语言切换（#1734）", async () => {
    const page = requesterPage!;
    await page.goto("/");
    const footer = page.getByRole("contentinfo");
    await expect(footer).toHaveCount(1);
    await expect(
      footer.getByRole("link", { name: "Privacy Policy" }),
    ).toHaveAttribute("href", "/privacy");
    await expect(
      footer.getByRole("link", { name: "Terms of Service" }),
    ).toHaveAttribute("href", "/terms");

    await footer.getByRole("link", { name: "Privacy Policy" }).click();
    await expect(page).toHaveURL(/\/privacy$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Privacy Policy",
    );
    await expect(footer).toHaveCount(1);
    await expect(
      footer.getByRole("link", { name: "Privacy Policy" }),
    ).toHaveAttribute("href", "/privacy");
    await expect(
      footer.getByRole("link", { name: "Terms of Service" }),
    ).toHaveAttribute("href", "/terms");

    await page.getByLabel("Language").selectOption("zh-CN");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "隐私政策",
    );
    await expect(footer.getByRole("link")).toHaveText(["隐私政策", "服务条款"]);

    await footer.getByRole("link", { name: "服务条款" }).click();
    await expect(page).toHaveURL(/\/terms$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "服务条款",
    );
    await expect(footer.getByRole("link")).toHaveText(["隐私政策", "服务条款"]);

    await switchLang(page, "en", "/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Welcome to Worko",
    );
  });

  // 账号页（#1030）：未登录没有入口、直接访问跳登录页。排在 Requester
  // 登录之前——此刻 requesterPage 还没有会话 cookie。
  test("账号页：未登录没有 Account 入口，直接访问跳登录页（#1030）", async () => {
    const page = requesterPage!;
    await page.goto("/");
    // 语言切换条本身在（带 aria-label 的下拉可见，#2440），再断言没有 Account 链接。
    await expect(page.getByLabel("Language")).toBeVisible();
    await expect(page.getByRole("link", { name: "Account" })).toHaveCount(0);

    await page.goto("/account");
    await expect(page).toHaveURL(/\/login\?redirectTo=%2Faccount$/);
  });

  // 付款方式页（#1316）的门禁之一：未登录直接访问跳登录页。orgId 用形状
  // 合法但不存在的 UUID——未登录时角色门禁先于组织校验。已绑定 / 未绑定的
  // 正常态在生产构建下走不到（没配 Stripe 密钥，loader 503），见后面的用例。
  test("付款方式页：未登录直接访问跳登录页（#1316）", async () => {
    const page = requesterPage!;
    await page.goto(
      "/requester/organizations/00000000-0000-4000-8000-000000000131/payment-method",
    );
    await expect(page).toHaveURL(
      /\/login\?redirectTo=%2Frequester%2Forganizations%2F[0-9a-f-]+%2Fpayment-method$/,
    );
  });

  // #2177：「我的 Organization」列表页的门禁之一——未登录直接访问跳登录页
  //（此刻 requesterPage 还没有会话 cookie）。
  test("我的 Organization：未登录直接访问跳登录页（#2177）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/organizations");
    await expect(page).toHaveURL(
      /\/login\?redirectTo=%2Frequester%2Forganizations$/,
    );
  });

  // #1319：绑定流程 action 的门禁之一。未登录直接 POST intent=start / confirm
  // 到不了 action：requireRole 抛 302。文档 POST 是 HTTP 302；.data POST 是
  // 单次抓取，重定向不算错误，HTTP 状态是 202，302 和目标地址在响应体里
  //（"redirect" 描述符）。用独立的未登录 context，不依赖主链路里
  // requesterPage 当时的登录状态。（#1390：解绑走同一个 action，同样被门禁
  // 挡下。）
  test("付款方式页：未登录直接 POST 绑定流程跳登录页（#1319、#1390）", async ({
    browser,
  }) => {
    const path =
      "/requester/organizations/00000000-0000-4000-8000-000000000131/payment-method";
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const loginUrl = `/login?redirectTo=${encodeURIComponent(path)}`;
    const anonymous = await browser.newContext();
    try {
      for (const form of PAYMENT_METHOD_ACTION_FORMS) {
        for (const target of PAYMENT_METHOD_ACTION_TARGETS) {
          const response = await anonymous.request.post(
            `${origin}${path}${target}`,
            { form, headers: { Origin: origin }, maxRedirects: 0 },
          );
          if (target === "") {
            expect(response.status(), `intent=${form.intent}`).toBe(302);
            expect(response.headers()["location"]).toBe(loginUrl);
          } else {
            expect(response.status(), `intent=${form.intent}`).toBe(202);
            const payload: unknown = await response.json();
            // 线格式是 turbo-stream 的 JSON 数组：第 0 个是长度表，之后才是
            // 描述符。只比对描述符的四个值，不写死长度表。
            expect(
              Array.isArray(payload) ? payload.slice(1, 5) : payload,
              `intent=${form.intent}`,
            ).toEqual(["redirect", loginUrl, "status", 302]);
          }
        }
      }
    } finally {
      await anonymous.close();
    }
  });

  // 登录页的 dev 取码提示（#1610）：#1507 起 dev 不再把验证码打到服务器日志，
  // 提示改成用 scripts/dev-login-code-cli.ts 取码。e2e 跑的是生产构建
  // （e2e/run.ts），这里锁的是「生产构建看不到这句」这一半；dev 下提示存在、
  // 文案含 dev-login-code-cli 由渲染测试锁住（app/routes/login.render.test.tsx）。
  // 排在 Requester 登录之前——此刻 requesterPage 还没有会话 cookie。
  test("登录页验证码步骤：生产构建不显示 dev 取码提示（#1610）", async () => {
    const page = requesterPage!;
    // 生产构建下发码必然失败（见下一个用例的 sms_failed），从 UI 进不了验证码
    // 步骤；改成提交一个错误的验证码：NO_CHALLENGE_PHONE 没有挑战，action 回
    // no_challenge 并留在验证码步骤。
    async function openCodeStep(noChallengeError: string) {
      await page.goto("/login");
      await submitNativeForm(page, "/login", {
        intent: "verify",
        phone: NO_CHALLENGE_PHONE,
        code: "000000",
        redirectTo: "/",
      });
      // 先确认确实停在验证码步骤：下面的否定断言才不会空过。
      await expect(page.locator('input[name="code"]')).toBeVisible();
      await expect(page.getByRole("alert")).toHaveText(noChallengeError);
    }

    await openCodeStep("No code was found for this number. Request a new one.");
    await expect(page.getByTestId("login-dev-hint")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(
      /dev-login-code-cli|Dev environment/,
    );
    await fullPageScreenshot(page, "test-results/login-1610-code-step-prod-en.png");

    // 未登录时界面语言读 lang cookie，switchLang 走真实的 /lang action 写它。
    await switchLang(page, "zh-CN", "/");
    await openCodeStep("没有找到验证码，请重新获取。");
    await expect(page.getByTestId("login-dev-hint")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(
      /dev-login-code-cli|开发环境/,
    );
    await fullPageScreenshot(
      page,
      "test-results/login-1610-code-step-prod-zh-CN.png",
    );

    // 切回 en，不把语言偏好漏给后面的步骤（写法同 #572 用例）。
    await switchLang(page, "en", "/");
  });

  test("Requester 登录：未登录跳登录页，登录后看到「我的工单」空状态", async () => {
    const page = requesterPage!;
    // 未登录：requireRole 跳 /login?redirectTo=%2Frequester%2Fjobs。
    await page.goto("/requester/jobs");
    await expect(page).toHaveURL(/\/login\?redirectTo=%2Frequester%2Fjobs$/);

    // #900：发码 UI 的加载状态与短信失败提示。先拦住发码的 POST 断言加载态，
    // 放行后走真实 action——生产构建 + 假 AWS 凭据（e2e/run.ts）发码必然
    // 失败，正好覆盖 503 sms_failed 提示这条路径。号码用不在 seed / 夹具里
    // 的临时号：失败的挑战也会落库占住 60 秒限频，不能动后面 helper 要用的
    // REQUESTER_PHONE。
    await page.getByLabel("Mobile number").fill("021 999 0000");
    let releaseSend!: () => void;
    const held = new Promise<void>((resolve) => (releaseSend = resolve));
    // 客户端提交走 React Router 单次请求，POST 发往 /login.data?redirectTo=…；
    // 无 JS 时才是 /login?redirectTo=…。两种都匹配，handler 里只拦 POST。
    const loginPost = /\/login(?:\.data)?(?:\?|$)/;
    let heldPosts = 0;
    await page.route(loginPost, async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      heldPosts += 1;
      await held;
      await route.continue();
    });
    await page.getByRole("button", { name: "Send code" }).click();
    await expect(page.getByRole("button", { name: "Sending…" })).toBeDisabled();
    // 断言拦截确实按住了发码 POST：否则上面的加载态断言只是在赌网络延迟。
    // route handler 由请求暂停事件异步触发，可能晚于加载态断言，用 poll 等它。
    await expect.poll(() => heldPosts).toBe(1);
    releaseSend();
    // AWS 侧失败最坏要等约 10 秒（连接超时 3 秒 × 2 次尝试）：这条断言放宽到
    // 15 秒（整个测试默认 30 秒上限，断言超时不能吃掉后面登录的时间）。
    await expect(
      page.getByText("Failed to send the text message. Please try again in a minute."),
    ).toBeVisible({ timeout: 15_000 });
    // #2418：开发环境发码失败会进验证码步骤并提示用 dev-login-code-cli 取码；
    // 生产构建（e2e 跑的就是）行为不变——停在填手机号这一步，没有验证码输入框，
    // 也没有开发环境的提示。dev 分支由 app/routes/login.test.ts、
    // login.render.test.tsx 锁住。
    await expect(page.getByLabel("Mobile number")).toBeVisible();
    await expect(page.locator('input[name="code"]')).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(
      /dev-login-code-cli|dev environment/i,
    );
    await page.unroute(loginPost);

    await login(page, REQUESTER_PHONE, "/requester/jobs");

    await expect(page).toHaveURL(/\/requester\/jobs$/);
    await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();
    // #1163：副标题涵盖 Organization 其他 Member 发的单（列表从 #985 起就
    // 列出组织单），不再写「Everything you have posted」。
    await expect(
      page.getByText(
        "Jobs you and your Organizations have posted, newest first.",
      ),
    ).toBeVisible();
    // 空状态必须排在夹具发布之前：发布后列表不再为空。
    await expect(page.getByText("No jobs yet")).toBeVisible();
    // #1163：zh-CN 的副标题同样涵盖组织单；看完切回 en，不影响后续测试。
    await switchLang(page, "zh-CN", "/requester/jobs");
    await expect(
      page.getByText("你和所在企业发布的工单，最新的在最前面。"),
    ).toBeVisible();
    await switchLang(page, "en", "/requester/jobs");
  });

  // 账号页（#1030，Requester）：顶部条出现 Account 入口；填写、清空姓名；
  // 超长输入服务端报错且不回显原文。结束时姓名保持空，不影响后续用例。
  test("账号页：Requester 填写、清空姓名，超长输入报错不回显（#1030）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs");
    const accountLink = page.getByRole("link", { name: "Account" });
    await expect(accountLink).toBeVisible();
    await accountLink.click();
    await expect(page).toHaveURL(/\/account$/);
    await expect(
      page.getByText(
        "Your display name is optional and only visible to you and Operators.",
      ),
    ).toBeVisible();

    const nameInput = page.getByLabel("Display name");
    await expect(nameInput).toHaveValue("");
    // 客户端导航刚落定时个别受信点击会打空（实测打空时 click 正常返回、
    // 页面无任何反应也无报错）：等保存按钮稳定可点再提交。
    const saveButton = page.getByRole("button", { name: "Save" });
    await expect(saveButton).toBeEnabled();

    // 填写保存：回到 /account，输入框是新值，刷新后不变（验收标准 1）。
    // click 只保证事件发出、不保证请求完成，而提交前后输入框的 DOM 值
    // 一样（成功后是 loader 重验证给回的旧值，打空时是刚填的值），所以
    // 每次保存都要等到 POST 真正返回再断言——打空会在这里明确超时失败，
    // 而不是静默假成功。
    //
    // 保存成功后（#2832 起是 data() 响应、不再重定向）框架还会再 GET 一次
    // loader 重验证；输入框按「姓名」换 key 重挂，重验证落地前接着 fill 的
    // 值会被重挂冲掉。所以成功的保存要连这次 GET 一起等完再往下走。
    await nameInput.fill("Aroha Smith");
    const saving = Promise.all([accountPost(page), accountRevalidate(page)]);
    await saveButton.click();
    await saving;
    await expect(page).toHaveURL(/\/account$/);
    await expect(page.getByLabel("Display name")).toHaveValue("Aroha Smith");
    await page.reload();
    await expect(page.getByLabel("Display name")).toHaveValue("Aroha Smith");

    // 纯空白（3 个半角空格）按非法处理（#3696，AUTH-043）：400，字段下
    // 恰好 1 条 blank 文案，没有「已保存」；刷新后、库里姓名仍是原值。
    const blankText =
      "The name can't be only spaces. Leave it empty to clear it.";
    await page.getByLabel("Display name").fill("   ");
    const blanking = accountPost(page);
    await page.getByRole("button", { name: "Save" }).click();
    expect((await blanking).status()).toBe(400);
    await expect(page.getByText(blankText, { exact: true })).toHaveCount(1);
    await expect(page.getByText("Saved.")).toHaveCount(0);
    await expect(page.getByLabel("Display name")).toHaveValue("Aroha Smith");
    await page.reload();
    await expect(page.getByLabel("Display name")).toHaveValue("Aroha Smith");
    await expect(page.getByText(blankText)).toHaveCount(0);
    const afterBlank = await pool.query(
      "select display_name from users where id = $1",
      ["requester-1"],
    );
    expect(afterBlank.rows).toEqual([{ display_name: "Aroha Smith" }]);

    // 清空保存：输入框回到空（库里变回 NULL，验收标准 1）。清空后输入框
    // 的 DOM 值本来就是空串，断言恒真，更要等 POST 返回确认打没打空。
    await page.getByLabel("Display name").fill("");
    const clearing = Promise.all([accountPost(page), accountRevalidate(page)]);
    await page.getByRole("button", { name: "Save" }).click();
    await clearing;
    await expect(page.getByLabel("Display name")).toHaveValue("");

    // 81 个字符（90 个 Zq）：报「太长」，页面不含提交的原文，姓名仍为空
    //（验收标准 2 的不回显 + 不写库）。
    const longName = "Zq".repeat(45);
    await page.getByLabel("Display name").fill(longName);
    const rejecting = accountPost(page);
    await page.getByRole("button", { name: "Save" }).click();
    await rejecting;
    await expect(
      page.getByText("The name is limited to 80 characters."),
    ).toBeVisible();
    await expect(page.getByText(longName)).toHaveCount(0);
    expect(await page.content()).not.toContain(longName);
    await expect(page.getByLabel("Display name")).toHaveValue("");
  });

  // 语言下拉跟上 root loader 返回的 lang（#1208）：下拉是非受控 select，
  // defaultValue 只在挂载时取一次。同一个文档里 root loader 重新校验出另一种
  // 语言时（zh-CN 用户在新浏览器登录、或提交任意表单之后），文案和
  // <html lang> 都换了，下拉却停在挂载时的值（select 按 lang 重挂载修掉，
  // #2440）。复现要点有两个：root 不重挂载（打标记证明全程是同一个文档）；
  // lang 的变化不经过下拉自己的表单（直接改 users.lang）。触发重新校验用
  // 提交账号页的表单（姓名留空，不改数据）：action 之后所有 loader 都重验证；
  // 只换路径的 <Link>（下面点 Account 进账号页那一下）不会重验证 root loader。
  // 沿用前面用例留下的登录态（发码有 60 秒限频，同一账号不重复登录），所以
  // 单独跑要带上登录用例：npm run e2e -- -g "Requester 登录|1208"。
  test("语言下拉跟得上 users.lang：客户端提交后与 html lang 一致，选中即切换写回偏好（#1208、#2440）", async () => {
    const page = requesterPage!;
    // 下拉在 root 的语言切换条上，全页只有一个 #lang。
    const langSelect = page.locator("#lang");
    const html = page.locator("html");
    // networkidle 等 JS 加载完、hydration 结束：没水合时点 <Link> 是整页
    // 加载，下面打在文档上的标记会丢，就复现不了。
    await page.goto("/requester/jobs", { waitUntil: "networkidle" });
    await expect(langSelect).toHaveCount(1);
    await expect(html).toHaveAttribute("lang", "en");
    await expect(langSelect).toHaveValue("en");

    // 打标记证明 root 没重挂载（写法同 #160）：标记还在 = 还是同一个文档。
    await page.evaluate(() => {
      (window as { __spa1208?: number }).__spa1208 = 1;
    });
    const sameDocument = () =>
      page.evaluate(
        () => (window as { __spa1208?: number }).__spa1208 === 1,
      );
    await page.getByRole("link", { name: "Account" }).click();
    await expect(page).toHaveURL(/\/account$/);
    // 这一下被 React Router 接管（没有整页跳转）才说明 hydration 已完成，
    // 后面那次提交才走客户端 <Form>。
    expect(await sameDocument()).toBe(true);

    try {
      await repo.updateUserLang("requester-1", "zh-CN");
      // 姓名留空提交，不改数据，只为让 loader 重新校验；等到 POST 和随后的
      // 重验证都返回再断言（同上一个用例）。
      await expect(page.getByLabel("Display name")).toHaveValue("");
      const saveButton = page.getByRole("button", { name: "Save" });
      await expect(saveButton).toBeEnabled();
      const saving = Promise.all([accountPost(page), accountRevalidate(page)]);
      await saveButton.click();
      await saving;

      // 页面已是中文（切换条的 aria-label 也换了），下拉跟着是 zh-CN（验收标准 1）。
      await expect(html).toHaveAttribute("lang", "zh-CN");
      expect(await sameDocument()).toBe(true);
      await expect(langSelect).toHaveAttribute("aria-label", "语言");
      await expect(langSelect).toHaveValue("zh-CN");

      // 选中即切换（#2440）：选 en 立即提交，不用点「切换」——偏好写回
      // users.lang，跳回原页 /account，页面回到英文，全程还是同一个文档。
      await langSelect.selectOption("en");
      await expect(html).toHaveAttribute("lang", "en");
      await expect(page).toHaveURL(/\/account$/);
      await expect(langSelect).toHaveValue("en");
      expect(await sameDocument()).toBe(true);
      const saved = await pool.query(
        "select lang from users where id = $1",
        ["requester-1"],
      );
      expect(saved.rows).toEqual([{ lang: "en" }]);
      // 不给后面的用例留中文：lang cookie 写回的也是 en（未登录时界面语言只看
      // 它）。cookie 值不是明文，是 React Router createCookie 的编码，用同一个
      // 解析器解出来再比对；先断言只有这一个 lang cookie，再取它的值。
      const langCookies = (await page.context().cookies()).filter(
        (cookie) => cookie.name === "lang",
      );
      expect(langCookies).toHaveLength(1);
      // parse 收的是整段 Cookie 头（lang=值），不是单个值。
      const langCookie = await createCookie("lang").parse(
        `lang=${langCookies[0].value}`,
      );
      expect(langCookie).toBe("en");
    } finally {
      // 用例中途失败也把偏好改回去，后面的串行用例按英文断言。
      await repo.updateUserLang("requester-1", "en");
    }
  });

  // #829：Requester 地址查询资源路由（无可见页面，发布页的补全交互在 #441
  // 拆 3/3 接上）。用浏览器 context 带登录 cookie 直接 POST，断言状态码、
  // 响应头和响应体。#1358（#1302 的 E2）起 e2e 环境的补全是开启的：上游
  // 指向进程内外部服务桩，一律 503，两个 intent 的上游调用都失败、回落
  // unavailable（200，不报 500，和补全关闭时一样）；每个响应都带
  // Cache-Control: private, no-store。两个请求都真的打到了桩上：桩的请求
  // 记录里新增的恰好是两个上游路径（记录只有 pathname，不含查询串里的 key）。
  test("地址查询资源路由：上游 503 时 requester-1 直接 POST suggest / resolve 仍得 200 unavailable 且不缓存（#829）", async () => {
    const page = requesterPage!;
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const requestsBefore = await stubRequests();

    const suggest = await page.request.post("/requester/address-lookup", {
      form: { intent: "suggest", q: "Queen St" },
      headers: { Origin: origin },
    });
    expect(suggest.status()).toBe(200);
    expect(await suggest.json()).toEqual({ status: "unavailable" });
    expect(suggest.headers()["cache-control"]).toBe("private, no-store");

    const resolve = await page.request.post("/requester/address-lookup", {
      form: { intent: "resolve", id: "2-.F.1W.p.0Bnrq" },
      headers: { Origin: origin },
    });
    expect(resolve.status()).toBe(200);
    expect(await resolve.json()).toEqual({ status: "unavailable" });
    expect(resolve.headers()["cache-control"]).toBe("private, no-store");

    expect(await stubRequests()).toEqual([
      ...requestsBefore,
      "/api/nz/address/autocomplete",
      "/api/nz/address/metadata",
    ]);
  });

  // #3638：地址查询资源路由的跨站拒绝码与 /lang、/logout（#3637）一致：
  // 带 requester-1 会话、外站 Origin / Origin: null 回空体 400，只带外站
  // Referer、不带任何来源头仍空体 403；都不调上游（桩的请求记录不变）。
  test("地址查询资源路由跨站 POST：外站 Origin / Origin: null 400，外站 Referer 与无来源头 403，不调上游（#3638）", async () => {
    const page = requesterPage!;
    const requestsBefore = await stubRequests();
    const cases: Array<[string, Record<string, string>, 400 | 403]> = [
      ["外站 Origin", { Origin: "https://evil.example" }, 400],
      ["Origin: null", { Origin: "null" }, 400],
      ["只带外站 Referer", { Referer: "https://evil.example/page" }, 403],
      ["不带任何来源头", {}, 403],
    ];
    for (const [label, headers, expected] of cases) {
      const response = await page.request.post("/requester/address-lookup", {
        form: { intent: "suggest", q: "Queen St" },
        headers,
      });
      expect(response.status(), `${label}：状态码`).toBe(expected);
      expect(await response.text(), `${label}：空响应体`).toBe("");
    }
    expect(await stubRequests()).toEqual(requestsBefore);
  });

  test("发布页：生产构建没有支付网关，显示 Online payments are not available yet", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    await expect(
      page.getByText("Online payments are not available yet"),
    ).toBeVisible();
    // #3415：「支付服务繁忙」只在个人发布遇持续 429 的 503 回包里出现；
    // 生产构建没有网关、e2e 复现不了 429（见 #3341 的 decided 评论，
    // 由路由 / 渲染测试覆盖），这里只断言正常打开时不出现这条提示。
    await expect(
      page.getByRole("alert").filter({
        hasText: t("en", "requester.postJob.paymentBusy.title"),
      }),
    ).toHaveCount(0);
    // #396（#736 起按开放阶段算）：表单右栏汇总卡下的预计公开时间。
    // 默认 Time Window（明天 09:00 NZ）距当刻至少 9 小时，30 / 10 分钟
    // 两段不压缩，显示「打开页面时刻 + 40 分钟」的具体时刻（en-NZ 的
    // 12 小时制），不再是「As soon as it's posted」。
    await expect(page.getByText("As soon as it's posted")).toHaveCount(0);
    await expect(page.getByText("Expected to go public")).toBeVisible();
    await expect(
      page.getByText(/\d{1,2}:\d{2}\s?(am|pm)/).first(),
    ).toBeVisible();
  });

  // #228：价格边界的客户端提示（不依赖支付入口，生产构建也能测）。
  test("发布页：价格超上限与价格 0 的提交前提示（#228）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    const price = page.getByLabel("Job price");

    // 超上限：字段旁提示，汇总卡按无效输入处理、不显示超限金额。
    await price.fill("1000000.01");
    await expect(
      page.getByText("Enter a job price of NZ$1,000,000 or less."),
    ).toBeVisible();
    await expect(page.getByText("NZ$1,000,000.01")).toHaveCount(0);

    // 改成恰好等于上限：提示消失，汇总卡照常显示。没选 Category 时
    // 合计行显示待计算文案（#3405），金额只在 Job 价格行；保留 .first()
    // 防 strict mode 歧义。
    await price.fill("1000000");
    await expect(
      page.getByText("Enter a job price of NZ$1,000,000 or less."),
    ).toHaveCount(0);
    await expect(page.getByText("NZ$1,000,000.00").first()).toBeVisible();

    // 价格 0：失焦后提示（#982：未失焦是输入中间态，不闪错；服务端
    // 另有一道）。
    await price.fill("0");
    await expect(
      page.getByText("The job price must be more than NZ$0."),
    ).toHaveCount(0);
    await price.blur();
    await expect(
      page.getByText("The job price must be more than NZ$0."),
    ).toBeVisible();
  });

  // #984（#48 / #228 评审遗留）：提交价格 0 拿到服务端错误后改对价格，旧的
  // 服务端价格错误要消失（组件里「输入等于 400 回填值才显示」的隐藏逻辑
  // 此前没有测试会因它失败，这条 e2e 补锁）。生产构建没有支付网关、页面
  // 没有提交按钮，用 requestSubmit() 走不带 intent 的提交：parsePublishForm
  // 失败返回 400 的 errors / values，不撞 503。
  test("发布页：改价后服务端旧价格错误消失（#984）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    // networkidle 等 JS 加载完、水合结束（#3391）：goto 只等 load，水合
    // 前选的值会被受控 select 重置成空。
    await page.waitForLoadState("networkidle");
    // 填齐价格外的必填字段（时间窗用 loader 的默认值），价格填 0。选
    // plumbing（非送货类）避免送货字段组的 label 干扰。
    await page.getByLabel("Job title").fill("Price error e2e");
    await page.getByLabel("Description").fill("Fill everything except price.");
    await page.getByLabel("Category").selectOption("plumbing");
    // 选完断言值（#3461）：水合把值重置成空时当场红。
    await expect(page.getByLabel("Category")).toHaveValue("plumbing");
    await page.getByLabel("Street address").fill("1 Main St");
    await page.getByLabel("Suburb").fill("Ōtāhuhu");
    await page.getByLabel("City").fill("Auckland");
    await page.getByLabel("Postcode").fill("1062");
    await page.getByLabel("Job price").fill("0");

    // 框架的数据请求带 .data 后缀（/requester/jobs/new.data），两种都认。
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(400);

    // 输入与 400 回填值相同（还没改过）：服务端的价格错误显示。
    await expect(
      page.getByText("The job price must be more than NZ$0."),
    ).toBeVisible();

    // 改成合法价格 150：输入不再等于回填值，服务端旧错误隐藏；150 也
    // 合法，失焦后客户端同样没有价格错误（#982），两种来源都断言不到。
    await page.getByLabel("Job price").fill("150");
    await page.getByLabel("Job price").blur();
    await expect(
      page.getByText("The job price must be more than NZ$0."),
    ).toHaveCount(0);
  });

  // #3754（JOB-023）：时间窗校验前移到确认步骤。开始时间在过去、超过
  // 60 天、结束不晚于开始，进确认步骤（非 publish 的提交）时服务端就拒：
  // 400，错误挂在对应时间字段上，输入原样保留，不出现确认视图，也不建
  // Job；合法时间窗照常进确认视图。生产构建没有提交按钮，用不带
  // submitter 的 requestSubmit()（没有 intent，走确认步骤，不撞 503）。
  test("发布页：开始时间在过去 / 超过 60 天 / 结束不晚于开始，确认步骤就退回表单（#3754）", async () => {
    const page = requesterPage!;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const nzDate = (offsetDays: number) =>
      new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(
        new Date(Date.now() + offsetDays * DAY_MS),
      );
    const titlePrefix = "JOB-023 time window e2e";
    const jobCount = async () => {
      const { rows } = await pool.query<{ count: string }>(
        `select count(*)::text as count from jobs where title like $1`,
        [`${titlePrefix}%`],
      );
      return Number(rows[0]?.count);
    };

    /** 填齐表单、按给定时间窗提交确认步骤，返回状态码。 */
    const submitReview = async (
      label: string,
      window: { date: string; start: string; end: string },
    ): Promise<number> => {
      await page.goto("/requester/jobs/new");
      await page.waitForLoadState("networkidle");
      await page.getByLabel("Category").selectOption("plumbing");
      await expect(page.getByLabel("Category")).toHaveValue("plumbing");
      await page.getByLabel("Job title").fill(`${titlePrefix} ${label}`);
      await page.getByLabel("Description").fill("Time window check.");
      await page.locator('input[name="date"]').fill(window.date);
      await page.locator('input[name="start"]').fill(window.start);
      await page.locator('input[name="end"]').fill(window.end);
      await page.getByLabel("Street address").fill("128 Ponsonby Road");
      await page.getByLabel("Suburb").fill("Ponsonby");
      await page.getByLabel("City").fill("Auckland");
      await page.getByLabel("Postcode").fill("1062");
      await page.getByLabel("Job price").fill("150");
      const submitted = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page
        .locator('form:has(input[name="price"])')
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      return (await submitted).status();
    };

    const reviewTitle = t("en", "requester.postJob.review.title");
    const cases = [
      {
        label: "past",
        window: { date: nzDate(-2), start: "09:00", end: "11:00" },
        field: "start",
        message: t("en", "requester.postJob.error.startInPast"),
      },
      {
        label: "too far",
        window: { date: nzDate(75), start: "09:00", end: "11:00" },
        field: "start",
        message: t("en", "requester.postJob.error.startTooFar"),
      },
      {
        label: "end before start",
        window: { date: nzDate(2), start: "11:00", end: "09:00" },
        field: "end",
        message: t("en", "requester.postJob.error.endNotAfterStart"),
      },
    ] as const;
    for (const c of cases) {
      expect(await submitReview(c.label, c.window), c.label).toBe(400);
      const input = page.locator(`input[name="${c.field}"]`);
      await expect(input, c.label).toHaveAttribute("aria-invalid", "true");
      await expect(page.getByText(c.message), c.label).toBeVisible();
      // 输入原样保留、仍停在表单上（没有确认视图）。
      await expect(page.locator('input[name="date"]')).toHaveValue(
        c.window.date,
      );
      await expect(page.locator('input[name="start"]')).toHaveValue(
        c.window.start,
      );
      await expect(page.locator('input[name="end"]')).toHaveValue(
        c.window.end,
      );
      await expect(page.getByText(reviewTitle)).toHaveCount(0);
    }
    await expect.poll(jobCount).toBe(0);

    // 合法时间窗（后天 09:00–11:00）照常进确认视图，确认步骤同样不建 Job。
    expect(
      await submitReview("valid", {
        date: nzDate(2),
        start: "09:00",
        end: "11:00",
      }),
    ).toBe(200);
    await expect(page.getByText(reviewTitle)).toBeVisible();
    await expect.poll(jobCount).toBe(0);
  });

  // #305：Category 选择器与按所选费率算的合计卡（不依赖支付入口，生产构建
  // 也能测）。提交走不到 Core（生产没有支付网关，发布 POST 直接 503），
  // 表单提交路径的断言由路由测试与浏览器验收覆盖。
  test("发布页：Category 下拉与按所选费率的合计卡预览（#305）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    // networkidle 等 JS 加载完、水合结束（#3391）：goto 只等 load，水合
    // 前选的值会被受控 select 重置成空。
    await page.waitForLoadState("networkidle");

    // 下拉：空值 placeholder + 15 个预置项，第一项 Delivery / pickup
    //（option 不是 input，首项空值改看 select 自身的值）。
    const category = page.getByLabel("Category");
    const options = category.locator("option");
    await expect(options).toHaveCount(16);
    await expect(category).toHaveValue("");
    await expect(options.nth(1)).toHaveText("Delivery / pickup");

    // #3405（PAY-013，票面 Browser check）：价格 150、不选 Category：
    // Service Fee 行与合计行都显示待计算文案，不出现 NZ$0.00 或只含 Job
    // 价格的合计 NZ$150.00（Job 价格行本身仍是 NZ$150.00，只出现一次）。
    const pending = "Calculated after choosing a Category";
    await page.getByLabel("Job price").fill("150");
    await expect(page.getByText(pending)).toHaveCount(2);
    await expect(page.getByText("NZ$0.00")).toHaveCount(0);
    await expect(page.getByText("NZ$150.00")).toHaveCount(1);

    // 选 Plumbing、价格 150：合计卡按生效的全局费率 5% + $0 实时算
    //（15000 × 5% = 750）；支付手续费按全局 2.7% + $0.30、基数价格 +
    // Service Fee（15750 × 2.7% = 425 + 30 = 455），合计 16205（#2993）。
    await category.selectOption("plumbing");
    // 选完断言值（#3461）：水合把值重置成空时当场红，不等合计卡金额。
    await expect(category).toHaveValue("plumbing");
    await page.getByLabel("Job price").fill("150");
    await expect(page.getByText("NZ$7.50")).toBeVisible();
    await expect(page.getByText("NZ$4.55")).toBeVisible();
    await expect(page.getByText("NZ$162.05")).toBeVisible();
    await expect(page.getByText(pending)).toHaveCount(0);

    // 切回 placeholder：金额消失，回到待计算文案（#3405，不再回落 0）。
    await category.selectOption("");
    await expect(category).toHaveValue("");
    await expect(page.getByText("NZ$7.50")).toHaveCount(0);
    await expect(page.getByText("NZ$162.05")).toHaveCount(0);
    await expect(page.getByText(pending)).toHaveCount(2);
    await expect(page.getByText("NZ$0.00")).toHaveCount(0);
  });

  // #362（票面 Browser check）：Category 取名换成集中回退
  //（i18n → names → key）后，预置类目在发布页下拉的显示不变：en 仍走
  // 字典英文名、zh-CN 走字典中文名。断言完切回英文，不把语言偏好漏给
  // 后面的步骤（同 #338 的写法）。
  test("发布页：Category 下拉 en 显示 Plumbing、zh-CN 显示「水暖」（#362）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    const plumbingOption = page
      .getByLabel("Category")
      .locator('option[value="plumbing"]');
    await expect(plumbingOption).toHaveText("Plumbing");

    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await expect(plumbingOption).toHaveText("水暖");

    await switchLang(page, "en", "/requester/jobs/new");
    await expect(plumbingOption).toHaveText("Plumbing");
  });

  // #3021（R5-12，票面 Browser check）：价格框下方的提示写明 Service Fee
  // 和 Payment Fee 都另计，中英文旧文案（只提 Service Fee）都不再出现。
  // 断言完切回英文（同 #362 的写法）。
  test("发布页：价格提示 en / zh-CN 都写明 Service Fee 和 Payment Fee 另计（#3021）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    await expect(
      page.getByText(
        "The worker receives this amount. The Service Fee and Payment Fee are charged on top.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      page.getByText("The Service Fee is charged on top"),
    ).toHaveCount(0);

    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await expect(
      page.getByText("工人拿到这笔金额，平台服务费和支付手续费在此之上另收。", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByText("，平台服务费在此之上另收")).toHaveCount(0);

    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.getByText("The Service Fee and Payment Fee are charged on top", {
        exact: false,
      }),
    ).toBeVisible();
  });

  // #383：发布页渲染四个 Equipment 复选框。生产构建没有支付网关，UI
  // 发不了单（发布结果的断言在路由测试），这里看渲染与双语显示名；
  // 勾选 → 确认 → 返回修改的回显由浏览器验收在开发服务上覆盖。
  test("发布页：四个 Equipment 复选框按语言显示名称（#383）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");

    await expect(page.getByText("Required equipment")).toBeVisible();
    await expect(
      page.locator('input[name="requiredEquipment"]'),
    ).toHaveCount(4);
    for (const name of ["Car", "Ute", "Van", "Trailer"]) {
      await expect(page.getByLabel(name, { exact: true })).toBeVisible();
    }

    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await expect(page.getByText("所需设备")).toBeVisible();
    for (const name of ["轿车", "厢式货车", "Trailer"]) {
      await expect(page.getByLabel(name, { exact: true })).toBeVisible();
    }

    // 切回英文，不把语言偏好漏给后面的步骤（同 #362 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(page.getByLabel("Car", { exact: true })).toBeVisible();
  });

  // #500：发布页渲染五个 Credential 复选框（名称来自 credential_types
  // 表的 names，不走 i18n 字典，ADR 0008）。与 #383 同理：生产构建没有
  // 支付网关，UI 发不了单（发布结果的断言在路由测试），这里看渲染与
  // 双语显示名；勾选 → 确认的 hidden 字段由浏览器验收在开发服务上覆盖。
  // 计数按 value 过滤掉 test- 前缀的行（#493 在复用库留下的类型，
  // credential_types 不在清库范围）：发布页会把这个列表整个渲染出来，
  // 只数预置的五个。
  test("发布页：五个 Credential 复选框按语言显示名称（#500）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");

    await expect(page.getByText("Required credentials")).toBeVisible();
    await expect(
      page.locator('input[name="requiredCredentials"]:not([value^="test-"])'),
    ).toHaveCount(5);
    for (const name of [
      "Licensed Electrician",
      "Licensed Plumber",
      "Licensed Gasfitter",
      "Police Vetting",
      "Public Liability Insurance",
    ]) {
      await expect(page.getByLabel(name, { exact: true })).toBeVisible();
    }

    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await expect(page.getByText("所需 Credential")).toBeVisible();
    for (const name of ["持牌电工", "持牌燃气工", "公众责任险"]) {
      await expect(page.getByLabel(name, { exact: true })).toBeVisible();
    }

    // 切回英文，不把语言偏好漏给后面的步骤（同 #362 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(page.getByLabel("Licensed Electrician")).toBeVisible();
  });

  // #598：送货字段组只在 Category 选 Delivery 时渲染（条件渲染而非 CSS
  // 隐藏——改选别的 Category 后请求体里不能带这组字段）。生产构建没有
  // 支付网关，UI 发布走不到（下面的 test.fixme），这里看渲染与双语；400
  // 回填的断言由路由测试覆盖，确认步骤不带 intent 就走得到（见下面的
  // #1358 用例）。
  test("发布页：选 Delivery 出现送货字段与地址小标题，改选 Plumbing 消失（#598）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    // networkidle 等 JS 加载完、水合结束（#3391）：goto 只等 load，水合
    // 前选的值会被受控 select 重置成空；选完各断言一次值（#3461）兜底。
    await page.waitForLoadState("networkidle");

    const category = page.getByLabel("Category");
    await category.selectOption("delivery");
    await expect(category).toHaveValue("delivery");
    await expect(page.getByText("Pickup address", { exact: true })).toBeVisible();
    await expect(page.getByText("Drop-off address")).toBeVisible();
    for (const label of [
      "Drop-off street address",
      "Drop-off suburb",
      "Drop-off city",
      "Drop-off postcode",
      "Pickup reference",
      "Size",
      "Weight (kg)",
    ]) {
      await expect(page.getByLabel(label, { exact: true })).toBeVisible();
    }

    // 改选 Plumbing：字段组与两个小标题都消失，取货地址四字段照常。
    await category.selectOption("plumbing");
    await expect(category).toHaveValue("plumbing");
    await expect(page.getByText("Pickup address", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Drop-off address")).toHaveCount(0);
    for (const name of [
      "dropoffStreet",
      "pickupReference",
      "cargoSize",
      "cargoWeightKg",
    ]) {
      await expect(page.locator(`input[name="${name}"]`)).toHaveCount(0);
    }
    await expect(page.getByLabel("Street address")).toBeVisible();

    // #830 / #1358：e2e 的服务进程配了假的 ADDRESSFINDER_* 凭据、上游指向
    // 外部服务桩（e2e/run.ts），补全开启——街道输入框是 combobox，隐私
    // 说明点名 AddressFinder，候选列表的容器常驻 DOM（没候选时带 hidden
    // 类，所以带 includeHidden 数）。输入后候选为 0、手填照常往下走，见
    // 下面的 #1358 用例。
    await expect(
      page.getByRole("combobox", { name: "Street address", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("listbox", {
        name: "Address suggestions",
        includeHidden: true,
      }),
    ).toHaveCount(1);
    await expect(page.getByText(/AddressFinder/)).toBeVisible();

    // zh-CN：小标题与送货字段是中文（下拉 label 也换了，改按 name 选）。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await page.waitForLoadState("networkidle");
    await page.locator('select[name="categoryId"]').selectOption("delivery");
    await expect(page.locator('select[name="categoryId"]')).toHaveValue(
      "delivery",
    );
    await expect(page.getByText("取货地址")).toBeVisible();
    await expect(page.getByText("送达地址")).toBeVisible();
    await expect(page.getByLabel("提货单号")).toBeVisible();
    await expect(page.getByLabel("货物尺寸")).toBeVisible();

    // 切回英文，不把语言偏好漏给后面的步骤（同 #362 的写法）。switchLang
    // 只提交表单、不等跳转：要用英文文案断言等页面稳定，否则下一步的
    // page.goto 会被这次跳转打断（CI 上「夹具发布 Job」因此稳定失败）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.locator('select[name="categoryId"] option[value="plumbing"]'),
    ).toHaveText("Plumbing");
  });

  // #2450：取货 / 送达两个街道框的输入说明，中英齐全，经 aria-describedby
  // 关联到输入框——按可访问描述断言，不在页面里搜字。
  test("发布页：取货 / 送达街道框带输入说明，经 aria-describedby 关联，en / zh-CN（#2450）", async () => {
    const page = requesterPage!;
    const cases = [
      {
        lang: "en" as const,
        pickup: "Street address",
        dropoff: "Drop-off street address",
        help: "Type the street number and name, e.g. 120 Great South Road, then pick from the list. Business names aren't supported.",
      },
      {
        lang: "zh-CN" as const,
        pickup: "街道地址",
        dropoff: "送达街道地址",
        help: "输入门牌号和街道名，例如 120 Great South Road，然后从列表中选择。不支持商家名称。",
      },
    ];

    for (const c of cases) {
      if (c.lang === "en") {
        await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
      } else {
        await switchLang(page, "zh-CN", "/requester/jobs/new");
        await expect(page.getByText("时间与地点")).toBeVisible();
        // en 分支的 goto 已带 networkidle；zh-CN 走 switchLang（只等
        // load），这里补等水合（#3391）。
        await page.waitForLoadState("networkidle");
      }
      const pickup = page.getByRole("combobox", {
        name: c.pickup,
        exact: true,
      });
      await expect(pickup).toHaveAccessibleDescription(c.help);

      await page.locator('select[name="categoryId"]').selectOption("delivery");
      // 选完断言值（#3461）：水合把值重置成空时当场红。
      await expect(page.locator('select[name="categoryId"]')).toHaveValue(
        "delivery",
      );
      const dropoff = page.getByRole("combobox", {
        name: c.dropoff,
        exact: true,
      });
      await expect(dropoff).toHaveAccessibleDescription(c.help);
    }

    // 切回英文，等页面稳定再往下走（同 #598 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.locator('select[name="categoryId"] option[value="plumbing"]'),
    ).toHaveText("Plumbing");
  });

  // #1358（#1302 的 E2）：e2e 的服务进程配了假的 ADDRESSFINDER_* 凭据、上游
  // 指向 e2e/run.ts 起的进程内外部服务桩（一律 503），所以补全是开启的：
  // 发布页出现补全界面，输入后候选为 0，手填地址照常进入发布前的 review
  // 确认步骤。生产构建没有支付网关，真正发布（intent=publish）是 503，见
  // 下面的 test.fixme。最后读桩的请求记录：autocomplete 请求确实打到了桩
  // 上，没有出外网去请求 AddressFinder。
  test("发布页：地址补全开启但上游 503——候选为 0，手填地址照常进入 review 确认步骤（#1358）", async () => {
    const page = requesterPage!;
    const requestsBefore = await stubRequests();
    // networkidle 等 JS 加载完、hydration 结束（同上面账号页用例的写法）：
    // 输入要被已水合的受控组件接住，才会触发 suggest。
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });

    // 补全开启：街道输入框是 combobox（下拉没展开），隐私说明点名
    // AddressFinder。候选列表的容器常驻 DOM、没候选时带 hidden 类，所以
    // 带 includeHidden 数：先断言恰好 1 个，再数里面的 option。
    const street = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    const listbox = page.getByRole("listbox", {
      name: "Address suggestions",
      includeHidden: true,
    });
    await expect(street).toBeVisible();
    await expect(street).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText(/AddressFinder/)).toBeVisible();
    await expect(listbox).toHaveCount(1);
    await expect(listbox).toBeHidden();

    // 输入 3 个以上字符、防抖约 300ms 后发 suggest：fetcher 的数据请求带
    // .data 后缀，按 pathname 前缀等这一次响应。
    const suggest = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/address-lookup"),
    );
    await street.fill("1 Queen");
    const suggestResponse = await suggest;
    expect(suggestResponse.status()).toBe(200);
    expect(suggestResponse.headers()["cache-control"]).toBe(
      "private, no-store",
    );
    // 上游 503：响应是 unavailable，没有任何候选可渲染。等网络空闲
    //（响应之后至少 500ms 没有新请求）再查 DOM，不在 fetcher 处理响应
    // 之前就数 option。
    await page.waitForLoadState("networkidle");
    await expect(listbox).toHaveCount(1);
    await expect(listbox.getByRole("option")).toHaveCount(0);
    await expect(street).toHaveAttribute("aria-expanded", "false");

    // 手填地址四字段（suburb 用内置中心点表里有的 LINZ 规范名，确认步骤
    // 不出「可能看不到」提示）和其余必填字段，时间窗用 loader 的默认值。
    await street.fill("1 Main St");
    await page.getByLabel("Suburb", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("City", { exact: true }).fill("Auckland");
    await page.getByLabel("Postcode", { exact: true }).fill("1062");
    await page.getByLabel("Job title").fill("Address autocomplete e2e");
    await page
      .getByLabel("Description")
      .fill("Autocomplete is on, the upstream stub answers 503.");
    await page.getByLabel("Category").selectOption("plumbing");
    // 选完断言值（#3461）：水合把受控 select 重置成空时当场红。
    await expect(page.getByLabel("Category")).toHaveValue("plumbing");
    await page.getByLabel("Job price").fill("150");

    // 生产构建没有支付网关：页面不渲染提交按钮（#396 起确认步骤的付款
    // 按钮按 paymentsAvailable 隐藏）。不带 submitter 的 requestSubmit()
    // 没有 intent，走 action 的 review 分支：只校验、不扣款、不写库。
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await page.waitForLoadState("networkidle");

    // 进入 review 确认视图：标题出现（先断言恰好 1 个），可编辑的表单
    // 字段不再渲染，手填的街道地址原样带进了确认视图的 hidden 字段。
    const reviewTitle = page.getByText("Review your job", { exact: true });
    await expect(reviewTitle).toHaveCount(1);
    await expect(reviewTitle).toBeVisible();
    await expect(page.getByLabel("Job title")).toHaveCount(0);
    await expect(
      page.locator('form input[name="addressStreet"]'),
    ).toHaveValue("1 Main St");

    // 桩收到了 autocomplete 请求（证明没出外网）。记录跨用例累积，只看这
    // 个用例的增量；记录里只有 pathname，不带查询串。
    const requests = (await stubRequests()).slice(requestsBefore.length);
    expect(requests).toContain("/api/nz/address/autocomplete");
    expect(requests.filter((pathname) => pathname.includes("?"))).toEqual([]);
  });

  // #2301（票面 Browser check）：发布页确认步骤有照片控件（随发布那次
  // multipart 请求提交，JPEG / PNG / WebP、可多选）和 Q5 提示（不拍门牌
  // 等可定位内容），en / zh-CN 都有。生产构建没有支付网关，发布（intent=
  // publish）在读照片之前就 503，走不到照片校验：带照片发布成功与各类
  // 非法照片 400 回主表单回显由 requester.jobs.new.test.ts /
  // requester.jobs.new.render.test.tsx 覆盖，开发服务上的发布由浏览器验收
  // 覆盖。这里只看确认步骤的渲染与双语，断言完切回英文。
  test("发布页：确认步骤有照片控件与「不要拍门牌」提示，en / zh-CN（#2301）", async () => {
    const page = requesterPage!;

    async function enterReview() {
      await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
      // 字段按 name 定位：zh-CN 下标签是中文，同一个函数两种语言都能用。
      await page.locator('select[name="categoryId"]').selectOption("plumbing");
      // 选完断言值（#3461）：goto 已等 networkidle，这里补兜底断言。
      await expect(page.locator('select[name="categoryId"]')).toHaveValue(
        "plumbing",
      );
      await page.locator('input[name="title"]').fill("Job photos e2e");
      await page
        .locator('textarea[name="description"]')
        .fill("Review step shows the photo picker.");
      await page.locator('input[name="addressStreet"]').fill("1 Main St");
      await page.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
      await page.locator('input[name="addressCity"]').fill("Auckland");
      await page.locator('input[name="addressPostcode"]').fill("1062");
      await page.locator('input[name="price"]').fill("150");
      // 不带 submitter 的 requestSubmit() 没有 intent，走 review 分支：
      // 只校验、不扣款、不写库（同 #1358 用例）。
      const submitted = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page
        .locator('form:has(input[name="price"])')
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      expect((await submitted).status()).toBe(200);
      await page.waitForLoadState("networkidle");
    }

    async function expectPhotoPicker(label: string, help: string) {
      const photos = page.locator('input[name="photos"]');
      await expect(photos).toHaveCount(1);
      await expect(photos).toBeVisible();
      await expect(photos).toHaveAttribute("type", "file");
      await expect(photos).toHaveAttribute(
        "accept",
        "image/jpeg,image/png,image/webp",
      );
      await expect(photos).toHaveAttribute("multiple", "");
      // 标签与提示按元素断言：<label for> 指向控件、提示挂在 aria-describedby。
      await expect(page.getByLabel(label, { exact: true })).toHaveAttribute(
        "name",
        "photos",
      );
      await expect(photos).toHaveAccessibleDescription(help);
      // 照片随发布那次请求提交：确认步骤的表单是 multipart。
      await expect(
        page.locator('form:has(input[name="photos"])'),
      ).toHaveAttribute("enctype", "multipart/form-data");
    }

    await enterReview();
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toBeVisible();
    await expectPhotoPicker(
      "Photos (optional, up to 5)",
      "Don't photograph house numbers or anything else that could identify the exact address.",
    );

    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await enterReview();
    await expect(page.getByText("确认发布", { exact: true })).toBeVisible();
    await expectPhotoPicker(
      "照片（选填，最多 5 张）",
      "不要拍门牌等能定位到精确地址的内容。",
    );

    await switchLang(page, "en", "/requester/jobs/new");
  });

  // #1833（ADR 0017）：选中地址候选后，表单带隐藏字段 addressLookupId（候选
  // id），发布时服务端按它回查、一致才存坐标；手改街道就清空 id。e2e/run.ts
  // 在桩上给专用查询词注册了候选和详情（e2e/support/address-candidate.ts），
  // 别的查询照旧 503。候选 id 带 $（#1899）：选中后回填四个字段、id 进
  // 表单，就是放宽后的 parseLookupId 放行了它。生产构建没有支付网关，走不到真正发布（服务端回查与
  // 存坐标由 requester.jobs.new.test.ts 覆盖）：这里断言 id 进表单、手改清空、
  // 重新选中后带进 review 确认步骤，且页面上任何地方都不出现坐标数字。
  // 整页 HTML（含隐藏字段的值）里没有坐标数字（ADR 0017：坐标只由服务端
  // 回查存库，前端不出现）。#1833 / #1834 的地址补全用例共用。
  async function expectNoCoordinates(page: Page) {
    const html = await page.content();
    expect(html).not.toContain(CANDIDATE_LAT);
    expect(html).not.toContain(CANDIDATE_LNG);
    await expect(
      page.locator('input[name$="Lat"], input[name$="Lng"]'),
    ).toHaveCount(0);
  }

  test("发布页：选中地址候选后带上 addressLookupId，手改街道清空，页面不显示坐标（#1833）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const street = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    const lookupId = page.locator('form input[name="addressLookupId"]');
    const option = page.getByRole("option", { name: CANDIDATE_LABEL });
    await expect(lookupId).toHaveValue("");

    /** 输入专用查询词、等候选出现后点选，等 resolve 回填四个字段。 */
    async function pickCandidate() {
      await street.fill(CANDIDATE_QUERY);
      await expect(option).toBeVisible();
      await option.click();
      await expect(street).toHaveValue(CANDIDATE_FIELDS.street);
      await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue(
        CANDIDATE_FIELDS.suburb,
      );
      await expect(page.getByLabel("City", { exact: true })).toHaveValue(
        CANDIDATE_FIELDS.city,
      );
      await expect(page.getByLabel("Postcode", { exact: true })).toHaveValue(
        CANDIDATE_FIELDS.postcode,
      );
      await expect(lookupId).toHaveValue(CANDIDATE_ID);
    }

    await pickCandidate();
    await expectNoCoordinates(page);

    // 选中后手改街道：id 清空（服务端回查比对还有兜底）。
    await street.press("End");
    await street.pressSequentially("x");
    await expect(lookupId).toHaveValue("");
    await street.press("Escape");

    // 手改 postcode 也清空。
    await pickCandidate();
    await page.getByLabel("Postcode", { exact: true }).fill("1025");
    await expect(lookupId).toHaveValue("");

    // 重新选中，填其余必填字段，进 review（不带 intent 的 requestSubmit，
    // 同上面 #1358 用例）：确认步骤的 hidden 字段原样带上候选 id。
    await pickCandidate();
    await page.getByLabel("Job title").fill("Lookup id e2e");
    await page.getByLabel("Description").fill("Candidate selected, id carried.");
    await page.getByLabel("Category").selectOption("plumbing");
    // 选完断言值（#3461）：水合把受控 select 重置成空时当场红。
    await expect(page.getByLabel("Category")).toHaveValue("plumbing");
    await page.getByLabel("Job price").fill("150");
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await expect(page.getByText("Review your job", { exact: true })).toBeVisible();
    await expect(lookupId).toHaveValue(CANDIDATE_ID);
    await expect(page.locator('form input[name="addressStreet"]')).toHaveValue(
      CANDIDATE_FIELDS.street,
    );
    await expectNoCoordinates(page);
  });

  // #1834（ADR 0011 / 0017）：送达地址与取货同一套联想补全。两组候选下拉
  // 与候选 id 互不影响——先在取货框、再在送达框各选中一次，断言另一边
  // 不变；手改任一送达字段清空 dropoffLookupId；页面上同样不出现坐标。
  // 桩只对以 10 Lookup 开头的查询和专用 pxid 应答（同上面 #1833 用例）；
  // 生产构建没有支付网关，只走到 review 确认步骤，服务端按 id 回查与存
  // 送达坐标由 requester.jobs.new.test.ts 覆盖。
  test("发布页：送达地址选中候选后带上 dropoffLookupId，取货组不受影响，手改送达字段清空（#1834）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await page.getByLabel("Category").selectOption("delivery");
    // 选完断言值（#3461）：goto 已等 networkidle，这里补兜底断言。
    await expect(page.getByLabel("Category")).toHaveValue("delivery");

    const pickupStreet = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    const dropoffStreet = page.getByRole("combobox", {
      name: "Drop-off street address",
    });
    const pickupLookupId = page.locator('form input[name="addressLookupId"]');
    const dropoffLookupId = page.locator('form input[name="dropoffLookupId"]');
    // 两组下拉容器常驻，候选项重名（桩只有一个候选）：按 aria-label 各自
    // 定位打开的那一组，避免 option 撞车。
    const pickupOption = page
      .getByRole("listbox", { name: "Address suggestions" })
      .getByRole("option", { name: CANDIDATE_LABEL });
    const dropoffOption = page
      .getByRole("listbox", { name: "Drop-off suggestions" })
      .getByRole("option", { name: CANDIDATE_LABEL });

    /** 送达框选中桩候选，并等 resolve 把四个字段回填完（同上面 #1833
        pickCandidate 的写法：等回填落地再继续，别让断言跑在响应前面）。 */
    async function pickDropoffCandidate() {
      await dropoffStreet.fill(CANDIDATE_QUERY);
      await dropoffOption.click();
      await expect(dropoffStreet).toHaveValue(CANDIDATE_FIELDS.street);
      await expect(
        page.getByLabel("Drop-off suburb", { exact: true }),
      ).toHaveValue(CANDIDATE_FIELDS.suburb);
      await expect(
        page.getByLabel("Drop-off city", { exact: true }),
      ).toHaveValue(CANDIDATE_FIELDS.city);
      await expect(
        page.getByLabel("Drop-off postcode", { exact: true }),
      ).toHaveValue(CANDIDATE_FIELDS.postcode);
      await expect(dropoffLookupId).toHaveValue(CANDIDATE_ID);
    }

    // 取货先选中一次候选（#1833 的行为不变；street 的值在 resolve 回填前
    // 还是查询词，toHaveValue 会等回填落地），送达组还是空的。
    await pickupStreet.fill(CANDIDATE_QUERY);
    await pickupOption.click();
    await expect(pickupStreet).toHaveValue(CANDIDATE_FIELDS.street);
    await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue(
      CANDIDATE_FIELDS.suburb,
    );
    await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);
    await expect(dropoffStreet).toHaveValue("");
    await expect(dropoffLookupId).toHaveValue("");

    // 取货手改 city 不清 id（#1833 起的现有行为，抽 hook 后不得改变）。
    // 回填后 city 已是 CANDIDATE_FIELDS.city，必须填一个不同的值，受控
    // input 才会真的触发 onChange。
    const PICKUP_CITY_EDITED = "Auckland City";
    await page.getByLabel("City", { exact: true }).fill(PICKUP_CITY_EDITED);
    await expect(page.getByLabel("City", { exact: true })).toHaveValue(
      PICKUP_CITY_EDITED,
    );
    await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);

    // 送达框再选中一次：送达四字段被填好、带上候选 id；取货四字段与
    // addressLookupId 不变。
    await pickDropoffCandidate();
    await expect(pickupStreet).toHaveValue(CANDIDATE_FIELDS.street);
    await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue(
      CANDIDATE_FIELDS.suburb,
    );
    await expect(page.getByLabel("City", { exact: true })).toHaveValue(
      PICKUP_CITY_EDITED,
    );
    await expect(page.getByLabel("Postcode", { exact: true })).toHaveValue(
      CANDIDATE_FIELDS.postcode,
    );
    await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);
    await expectNoCoordinates(page);

    // 手改送达 street / suburb / city / postcode 任一字段都清空
    // dropoffLookupId（取货的 id 每次都不受影响）：每改一个字段重新选中
    // 一次，保证每次断言的都是「这次手改真的清了 id」。
    const dropoffFields = [
      { label: "Drop-off street address", value: "10 Lookup Lane, Mount Eden" },
      { label: "Drop-off suburb", value: "Eden Terrace" },
      { label: "Drop-off city", value: "Auckland Central" },
      { label: "Drop-off postcode", value: "1062" },
    ] as const;
    for (const field of dropoffFields) {
      await pickDropoffCandidate();
      await page.getByLabel(field.label, { exact: true }).fill(field.value);
      await expect(dropoffLookupId).toHaveValue("");
      await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);
    }

    // 重新选中，填其余必填字段，进 review（不带 intent 的 requestSubmit，
    // 同上面 #1833 用例）：确认步骤两个候选 id 原样带上，摘要卡显示送达
    // 地址。
    await pickDropoffCandidate();
    await page.getByLabel("Job title").fill("Dropoff lookup id e2e");
    await page
      .getByLabel("Description")
      .fill("Drop-off candidate selected, id carried.");
    await page.getByLabel("Job price").fill("150");
    await page.getByLabel("Pickup reference", { exact: true }).fill("PM-1834");
    await page.getByLabel("Size", { exact: true }).fill("2 boxes");
    await page.getByLabel("Weight (kg)", { exact: true }).fill("20");
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await expect(page.getByText("Review your job", { exact: true })).toBeVisible();
    await expect(pickupLookupId).toHaveValue(CANDIDATE_ID);
    await expect(dropoffLookupId).toHaveValue(CANDIDATE_ID);
    const dropoffRow = page.locator("div.flex.items-baseline", {
      hasText: "Drop-off address",
    });
    // 摘要行的字段用逗号拼接（含城市与邮编之间），与 #1833 取货行同款格式。
    await expect(dropoffRow).toContainText(
      "10 Lookup Lane, Mount Eden, Auckland, 1024",
    );
    await expectNoCoordinates(page);
  });

  // #1834 验收标准 2 / 3：补全接口不可用（e2e/run.ts 的桩默认 503）时，
  // 送达框没有候选，手动填写照常进入 review 确认步骤，摘要卡显示刚填的
  // 送达地址，表单里没有非空的 dropoffLookupId（服务端回查不到 id 就不存
  // 送达坐标，ADR 0011：补全只是辅助、不挡发布）。
  test("发布页：送达地址上游 503——候选为 0，手填送达地址照常进入 review（#1834）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await page.getByLabel("Category").selectOption("delivery");
    // 选完断言值（#3461）：goto 已等 networkidle，这里补兜底断言。
    await expect(page.getByLabel("Category")).toHaveValue("delivery");

    const dropoffStreet = page.getByRole("combobox", {
      name: "Drop-off street address",
    });
    const dropoffListbox = page.getByRole("listbox", {
      name: "Drop-off suggestions",
      includeHidden: true,
    });
    // 非 10 Lookup 开头的查询，桩回 503：suggest 响应回来后候选为 0、
    // 下拉收起（同上面 #1358 取货用例）。
    const suggest = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/address-lookup"),
    );
    await dropoffStreet.fill("12 Karangahape");
    expect((await suggest).status()).toBe(200);
    await page.waitForLoadState("networkidle");
    await expect(dropoffListbox).toHaveCount(1);
    await expect(dropoffListbox.getByRole("option")).toHaveCount(0);
    await expect(dropoffStreet).toHaveAttribute("aria-expanded", "false");

    // 手填全部字段（suburb 用内置中心点表里有的 LINZ 规范名，确认步骤
    // 不出「可能看不到」提示），进 review。
    await dropoffStreet.fill("12 K Road");
    await page.getByLabel("Drop-off suburb", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("Drop-off city", { exact: true }).fill("Auckland");
    await page
      .getByLabel("Drop-off postcode", { exact: true })
      .fill("1062");
    await page.getByLabel("Street address", { exact: true }).fill("1 Main St");
    await page.getByLabel("Suburb", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("City", { exact: true }).fill("Auckland");
    await page.getByLabel("Postcode", { exact: true }).fill("1062");
    await page.getByLabel("Job title").fill("Dropoff manual e2e");
    await page
      .getByLabel("Description")
      .fill("Drop-off stub answers 503; manual entry still works.");
    await page.getByLabel("Job price").fill("150");
    await page.getByLabel("Pickup reference", { exact: true }).fill("PM-1834B");
    await page.getByLabel("Size", { exact: true }).fill("1 pallet");
    await page.getByLabel("Weight (kg)", { exact: true }).fill("40");
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await expect(page.getByText("Review your job", { exact: true })).toBeVisible();
    // 摘要卡的「Drop-off address」行显示刚填的送达地址。
    const dropoffRow = page.locator("div.flex.items-baseline", {
      hasText: "Drop-off address",
    });
    await expect(dropoffRow).toContainText("12 K Road, Ōtāhuhu, Auckland, 1062");
    // 表单里没有非空的 dropoffLookupId。
    await expect(
      page.locator('form input[name="dropoffLookupId"]'),
    ).toHaveValue("");
    await expectNoCoordinates(page);
  });

  // #1158 拆 1/2 / #1157：键盘走一遍选中流程——方向键在两条候选间移动
  // 高亮（bg-muted，与 hover 同色但 class 上要区分开）、Enter 选中回填、
  // Tab 不停在候选上（候选项 li 无 tabIndex，失焦收起、焦点落到下一个
  // 字段）。桩的 40 Keyboard 前缀回两条字段完整的候选；Enter 后 resolve
  // 回填四字段，表单照常带到候选 id（只走到 review 前：生产构建没有
  // 支付网关，发布 POST 是 503）。
  test("发布页：地址候选键盘选中——方向键高亮、Enter 回填、Tab 落到下一个字段（#1157）", async () => {
    const page = requesterPage!;
    // 自己登录（60 秒限频下本账号上一次发码在很早之前；单独 grep 跑这条
    // 用例时 serial 前面的登录没跑，不能靠夹具的现成会话）。
    await login(page, REQUESTER_PHONE, "/requester/jobs/new");
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });

    const street = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    // 下拉容器常驻 DOM、收起时带 hidden 类：按 includeHidden 定位（同
    // #1358 用例），toBeHidden 才是在断言「容器在、只是收起」。
    const listbox = page.getByRole("listbox", {
      name: "Address suggestions",
      includeHidden: true,
    });
    const options = listbox.getByRole("option");
    const firstOption = options.nth(0);
    const secondOption = options.nth(1);
    // 高亮项的 class 断言：bg-muted 必须是独立的 class（不能误中
    // hover:bg-muted——候选项常带这个 hover 色）。
    const HIGHLIGHT = /(^|\s)bg-muted(\s|$)/;

    await street.fill(KEYBOARD_QUERY);
    await expect(listbox).toHaveCount(1);
    await expect(listbox).toBeVisible();
    await expect(options).toHaveCount(KEYBOARD_CANDIDATES.length);
    // 初始没有高亮项（activeIndex 从 -1 起）。
    await expect(firstOption).not.toHaveClass(HIGHLIGHT);
    await expect(secondOption).not.toHaveClass(HIGHLIGHT);

    // fill 把焦点放进街道框，但 CDP 聚焦路径下的可信 keydown 可能送不到
    // 页面（工具怪癖，见打款页抽屉用例）：用真实点击落焦点，再断言一次
    // 焦点（往返也让聚焦提交落定）。
    await street.click();
    await expect(street).toBeFocused();

    // 第一条高亮；第一下按键偶发丢失（上面的聚焦怪癖）时再按一次：丢失
    // 的话高亮还停在「无」，重按落到第一条。
    await page.keyboard.press("ArrowDown");
    await expect(firstOption).toHaveClass(HIGHLIGHT, { timeout: 1500 }).catch(
      async () => {
        await page.keyboard.press("ArrowDown");
      },
    );
    await expect(firstOption).toHaveClass(HIGHLIGHT);

    // 再按一次：高亮移到第二条，第一条不再带 bg-muted。同样丢失再补。
    await page.keyboard.press("ArrowDown");
    await expect(secondOption).toHaveClass(HIGHLIGHT, { timeout: 1500 }).catch(
      async () => {
        await page.keyboard.press("ArrowDown");
      },
    );
    await expect(secondOption).toHaveClass(HIGHLIGHT);
    await expect(firstOption).not.toHaveClass(HIGHLIGHT);

    // Enter 选中高亮项：下拉收起（aria-expanded=false），resolve 回填
    // 街道、Suburb、City、Postcode，表单带上该候选的 id。第一下按键丢失
    // 时再按一下（高亮还停在第二条，重按结果相同）；下拉已经关上的话不
    // 补按——没有 preventDefault 的 Enter 会触发表单隐式提交。
    await page.keyboard.press("Enter");
    await expect(street).toHaveAttribute("aria-expanded", "false", {
      timeout: 1500,
    }).catch(async () => {
      if ((await street.getAttribute("aria-expanded")) === "true") {
        await page.keyboard.press("Enter");
      }
    });
    await expect(street).toHaveAttribute("aria-expanded", "false");
    await expect(listbox).toBeHidden();
    await expect(street).toHaveValue(KEYBOARD_CANDIDATES[1].street);
    await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue(
      KEYBOARD_CANDIDATES[1].suburb,
    );
    await expect(page.getByLabel("City", { exact: true })).toHaveValue(
      KEYBOARD_CANDIDATES[1].city,
    );
    await expect(page.getByLabel("Postcode", { exact: true })).toHaveValue(
      KEYBOARD_CANDIDATES[1].postcode,
    );
    await expect(
      page.locator('form input[name="addressLookupId"]'),
    ).toHaveValue(KEYBOARD_CANDIDATES[1].id);

    // 重新调出候选再按 Tab：候选项没有 tabIndex，焦点不停在候选上——
    // 失焦收起下拉，焦点直接落到 Suburb 输入框。值加尾随空格避开受控
    // 组件对相同值的 onChange 去重（trim 后查询词不变）。
    await street.fill(`${KEYBOARD_QUERY} `);
    await expect(options).toHaveCount(KEYBOARD_CANDIDATES.length);
    await expect(street).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      page.getByLabel("Suburb", { exact: true }),
    ).toBeFocused();
    await expect(listbox).toBeHidden();
    // 焦点不停在候选上（候选项 li 无 tabIndex）：Tab 失焦触发收起，
    // closeSuggestions 清空候选——options 随之从 DOM 移除。
    await expect(options).toHaveCount(0);
    await expectNoCoordinates(page);
  });

  // #1158 拆 2/2 的两条用例与下面的提示文案常量共用取货地址定位：街道
  // combobox 与候选 listbox 的可访问名随界面语言变（zh-CN 下送达组叫
  // 「送达街道地址」「送达地址候选」，exact 才不会撞上）。
  function pickupAddress(page: Page, lang: "en" | "zh-CN") {
    return {
      street: page.getByRole("combobox", {
        name: lang === "en" ? "Street address" : "街道地址",
        exact: true,
      }),
      listbox: page.getByRole("listbox", {
        name: lang === "en" ? "Address suggestions" : "候选地址",
        includeHidden: true,
      }),
    };
  }
  // 地址补全提示的全文（#1156，#1236 验收时存活的两个页面层变异都是文案
  // 级的）：按全文断言而不是 contains 一个词，文案互换的变异才抓得住。
  const INCOMPLETE_EN =
    "We couldn't complete the address automatically. Please fill in the missing fields.";
  const UNMATCHED_EN =
    "We couldn't recognise the suburb automatically. Please fill it in manually.";
  const INCOMPLETE_ZH = "没能自动补全地址，请手动填写缺少的部分。";
  const UNMATCHED_ZH = "没能自动识别城区，请手动填写。";

  // #1158 拆 2/2 / #1155：suggest 慢请求在途时下拉收起、不显示旧候选。
  // 上一轮候选在响应回来前留在 state 里，新一轮 suggest 在途时
  // shouldShowSuggestions 按 inFlight 收起（#1098 拆 1）——下拉收起但旧
  // option 仍在 DOM：断 aria-expanded=false、listbox 隐藏、旧 option 还在
  //（旧 option 不断 toBeHidden：变异下响应回来后它被移出 DOM，会空过）。
  test("发布页：地址候选慢请求在途时下拉收起、不显示旧候选（#1155）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const { street, listbox } = pickupAddress(page, "en");
    const oldOption = listbox.getByRole("option", {
      name: CANDIDATE_LABEL,
      includeHidden: true,
    });
    const slowOption = listbox.getByRole("option", {
      name: SLOW_CANDIDATE.label,
    });

    /** 等 pickup 的 suggest 请求发出（fragment 是 q 里的无空白片段）。
     *  fetcher 提交走单一 fetch 的 /requester/address-lookup.data，pathname
     *  按 startsWith 比对（同上面 #1833 用 waitForResponse 的写法）。 */
    function suggestSent(fragment: string): Promise<Request> {
      return page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname.startsWith(
            "/requester/address-lookup",
          ) &&
          (request.postData() ?? "").includes(fragment),
      );
    }

    // 先用 10 Lookup 调出一轮旧候选：下拉开着、旧候选可见。
    await street.fill(CANDIDATE_QUERY);
    await expect(oldOption).toBeVisible();

    // 换成慢查询：防抖（300ms）后请求发出、桩 2 秒后才响应。防抖期间
    // 街道值不等于已提交 query、下拉本来就收起，必须先等请求发出再断言
    // 在途收起。
    const sent = suggestSent("Slowpoke");
    await street.fill(SLOW_QUERY);
    await sent;
    await expect(street).toHaveAttribute("aria-expanded", "false");
    await expect(listbox).toBeHidden();
    await expect(oldOption).toHaveCount(1);

    // 票面截图：慢请求在途、下拉收起（en）。截图（拉视口 + fullPage）
    // 要在 2 秒在途窗口内完成。
    await fullPageScreenshot(
      page,
      "test-results/new-job-2393-slow-inflight-en.png",
    );

    // 慢响应回来：列表重新展开显示新候选，旧候选不在 DOM 里了。
    await expect(slowOption).toBeVisible({ timeout: SLOW_DELAY_MS + 500 });
    await expect(street).toHaveAttribute("aria-expanded", "true");
    await expect(oldOption).toHaveCount(0);

    // zh-CN：切语言回发布页重走一遍在途收起，截中文图。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    const zh = pickupAddress(page, "zh-CN");
    const zhOldOption = zh.listbox.getByRole("option", {
      name: CANDIDATE_LABEL,
      includeHidden: true,
    });
    await zh.street.fill(CANDIDATE_QUERY);
    await expect(zhOldOption).toBeVisible();
    const zhSent = suggestSent("Slowpoke");
    await zh.street.fill(SLOW_QUERY);
    await zhSent;
    await expect(zh.street).toHaveAttribute("aria-expanded", "false");
    await expect(zh.listbox).toBeHidden();
    await expect(zhOldOption).toHaveCount(1);
    await fullPageScreenshot(
      page,
      "test-results/new-job-2393-slow-inflight-zh-CN.png",
    );
    await expect(
      zh.listbox.getByRole("option", { name: SLOW_CANDIDATE.label }),
    ).toBeVisible({ timeout: SLOW_DELAY_MS + 500 });

    // 切回 en，不把语言偏好漏给后面的用例（同 #1612 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toHaveCount(0);
  });

  // #1158 拆 2/2 / #1156：选中缺 postcode 的候选——resolve ok 但字段不
  // 完整，整组拒收（四框不动）并挂 incomplete 的通用提示，不是 unmatched
  // 文案；之后在街道框继续输入，提示被清掉。「不论哪个键都显示 unmatched」
  // 由 not.toHaveText(UNMATCHED) 抓，「onChange 不清提示」由 toHaveText("")
  // 抓（见下面变异确认）。
  test("发布页：选中缺 postcode 的候选显示通用提示，继续输入清掉（#1156）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const { street } = pickupAddress(page, "en");
    // 提示容器常驻、只切文字（#1071 部分 3）。生产构建下页面还有别的
    // role=status（paymentsUnavailable 的 info Alert 是 div），取货提示是
    // 默认类目下唯一的 p[role=status]。
    const status = page.locator('p[role="status"]');
    await expect(status).toHaveCount(1);
    await expect(status).toHaveText("");
    const partialOption = page.getByRole("option", {
      name: PARTIAL_CANDIDATE.label,
    });

    // 选中缺 postcode 的候选：resolve ok 但缺字段整组拒收——街道仍是
    // 查询词、其余三框保持选中前的空值，挂 incomplete 通用提示。
    await street.fill(PARTIAL_QUERY);
    await expect(partialOption).toBeVisible();
    await partialOption.click();
    await expect(status).toHaveText(INCOMPLETE_EN);
    await expect(status).not.toHaveText(UNMATCHED_EN);
    await expect(street).toHaveValue(PARTIAL_QUERY);
    await expect(page.getByLabel("Suburb", { exact: true })).toHaveValue("");
    await expect(page.getByLabel("City", { exact: true })).toHaveValue("");
    await expect(page.getByLabel("Postcode", { exact: true })).toHaveValue("");

    // 票面截图：缺 postcode 的通用提示（en）。
    await fullPageScreenshot(
      page,
      "test-results/new-job-2393-partial-postcode-en.png",
    );

    // 街道框末尾继续输入：提示被清掉（onStreetChange 的 setHintKey）。
    await street.press("End");
    await street.pressSequentially("x");
    await expect(status).toHaveText("");

    // zh-CN：切语言回发布页重走一遍，status 显示中文 incomplete 文案，截
    // 中文图。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    const zhStatus = page.locator('p[role="status"]');
    await expect(zhStatus).toHaveCount(1);
    const zhStreet = pickupAddress(page, "zh-CN").street;
    await zhStreet.fill(PARTIAL_QUERY);
    await page.getByRole("option", { name: PARTIAL_CANDIDATE.label }).click();
    await expect(zhStatus).toHaveText(INCOMPLETE_ZH);
    await expect(zhStatus).not.toHaveText(UNMATCHED_ZH);
    await expect(zhStreet).toHaveValue(PARTIAL_QUERY);
    await fullPageScreenshot(
      page,
      "test-results/new-job-2393-partial-postcode-zh-CN.png",
    );
    await zhStreet.press("End");
    await zhStreet.pressSequentially("x");
    await expect(zhStatus).toHaveText("");

    // 切回 en，不把语言偏好漏给后面的用例（同 #1612 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toHaveCount(0);
  });

  // #2451：suggest 返回 ok 但 0 条候选时，街道框下常驻的 role=status 显示
  // 「没有找到」提示；继续输入（出现候选）、清空后消失；失焦后仍在（提示
  // 正是让用户去填下面各栏）；送达组同样有。按全文断言，文案换错抓得住。
  const NO_MATCH_EN =
    "No matching address found. Try a different spelling, or fill in the fields below manually.";
  const NO_MATCH_ZH =
    "没有找到匹配的地址，可以换个写法，或直接手动填写下面各栏。";

  test("发布页：地址补全 0 条候选时显示「没有找到」提示，出现候选或清空后消失，取货送达都有（#2451）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const { street, listbox } = pickupAddress(page, "en");
    const status = page.locator('p[role="status"]');
    await expect(status).toHaveCount(1);
    await expect(status).toHaveText("");

    await street.fill(NO_MATCH_QUERY);
    await expect(status).toHaveText(NO_MATCH_EN);
    await expect(street).toHaveAttribute("aria-expanded", "false");
    // 失焦去填下面各栏：提示仍在。
    await page.getByLabel("Suburb", { exact: true }).focus();
    await expect(status).toHaveText(NO_MATCH_EN);
    await fullPageScreenshot(page, "test-results/new-job-2451-no-match-en.png");

    // 改输有候选的词：候选出现，提示消失。
    await street.fill(KEYBOARD_QUERY);
    await expect(
      listbox.getByRole("option", { name: KEYBOARD_CANDIDATES[0].label }),
    ).toBeVisible();
    await expect(status).toHaveText("");

    // 回到 0 条，再清空：提示先出现，清空后消失。
    await street.fill(NO_MATCH_QUERY);
    await expect(status).toHaveText(NO_MATCH_EN);
    await street.fill("");
    await expect(status).toHaveText("");

    // 送达组：delivery 类目下多一个 p[role=status]，取货在前、送达在后。
    await page.getByLabel("Category").selectOption("delivery");
    // 选完断言值（#3461）：水合把受控 select 重置成空时当场红。
    await expect(page.getByLabel("Category")).toHaveValue("delivery");
    await expect(status).toHaveCount(2);
    const dropoffStatus = status.nth(1);
    await expect(dropoffStatus).toHaveText("");
    await page
      .getByRole("combobox", { name: "Drop-off street address" })
      .fill(NO_MATCH_QUERY);
    await expect(dropoffStatus).toHaveText(NO_MATCH_EN);
    // 只挂在送达组，取货组不受影响。
    await expect(status.nth(0)).toHaveText("");

    // zh-CN：文案走中文字典。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    const zhStatus = page.locator('p[role="status"]');
    await expect(zhStatus).toHaveCount(1);
    await pickupAddress(page, "zh-CN").street.fill(NO_MATCH_QUERY);
    await expect(zhStatus).toHaveText(NO_MATCH_ZH);
    await fullPageScreenshot(
      page,
      "test-results/new-job-2451-no-match-zh-CN.png",
    );

    // 切回 en，不把语言偏好漏给后面的用例（同 #1612 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toHaveCount(0);
  });

  // #2451 反例：上游 503（unavailable）时维持现状，不显示「没有找到」
  // （#2443 的 decided 评论）。先等这次 suggest 响应回来、网络空闲，再断言
  // 唯一的 live region 仍为空，不在响应之前就空过。
  test("发布页：地址补全上游 503 时不显示「没有找到」提示（#2451）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    const { street } = pickupAddress(page, "en");
    const status = page.locator('p[role="status"]');
    await expect(status).toHaveCount(1);

    const suggest = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/address-lookup"),
    );
    await street.fill("1 Queen");
    expect((await suggest).status()).toBe(200);
    await page.waitForLoadState("networkidle");
    await expect(status).toHaveCount(1);
    await expect(status).toHaveText("");
    await expect(status).not.toHaveText(NO_MATCH_EN);
  });

  // #1612（#1540 部分 2）：确认步骤的「Expected to go public」按这张单
  // 实际会有的候选算。e2e 只跑 seed.ts：requester-1 没有 Favorite，
  // worker-1/2 都是 newcomer（senior 要 50 单）——两段都没有候选，显示
  // 「发布后立即公开」，不再按上限估计到 now + 40 分钟。生产构建没有
  // 支付网关、页面没有提交按钮：用不带 intent 的 requestSubmit() 进
  // review（同上面 #1358 用例）。
  test("发布页确认步骤：两段都没有候选时显示「发布后立即公开」（#1612）", async () => {
    const page = requesterPage!;

    /** 填一张 plumbing / Ōtāhuhu 的最小表单（label 随界面语言变）。 */
    async function fillAndSubmitToReview(lang: "en" | "zh-CN") {
      await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
      const labels =
        lang === "en"
          ? {
              title: "Job title",
              description: "Description",
              street: "Street address",
              suburb: "Suburb",
              city: "City",
              postcode: "Postcode",
              price: "Job price",
            }
          : {
              title: "工单标题",
              description: "工单描述",
              street: "街道地址",
              suburb: "城区",
              city: "城市",
              postcode: "邮编",
              price: "工单价格",
            };
      await page.getByLabel(labels.title).fill("Public at once e2e");
      await page
        .getByLabel(labels.description)
        .fill("No favorites, no senior workers yet.");
      // select 的 label 也随语言变，改按 name 定位（同上面送货字段用例）。
      await page.locator('select[name="categoryId"]').selectOption("plumbing");
      // 选完断言值（#3461）：水合把受控 select 重置成空时当场红。
      await expect(page.locator('select[name="categoryId"]')).toHaveValue(
        "plumbing",
      );
      await page.getByLabel(labels.street).fill("1 Main St");
      await page.getByLabel(labels.suburb, { exact: true }).fill("Ōtāhuhu");
      await page.getByLabel(labels.city, { exact: true }).fill("Auckland");
      await page.getByLabel(labels.postcode).fill("1062");
      await page.getByLabel(labels.price).fill("150");
      const submitted = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page
        .locator('form:has(input[name="price"])')
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      expect((await submitted).status()).toBe(200);
      await page.waitForLoadState("networkidle");
    }

    // en：进入确认步骤，行值是「As soon as it's posted」，没有时刻。
    await fillAndSubmitToReview("en");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toBeVisible();
    const publicAtLabelEn = page.getByText("Expected to go public", {
      exact: true,
    });
    await expect(publicAtLabelEn).toHaveCount(1);
    const rowEn = page.locator("div.flex.items-baseline", {
      hasText: "Expected to go public",
    });
    await expect(rowEn).toContainText("As soon as it's posted");
    // 上限估计会显示「now + 40 分钟」的具体时刻；立即公开没有时刻（行里
    // 不出现数字）。行已断言可见，否定断言不会空过。
    expect(await rowEn.innerText()).not.toMatch(/\d/);
    // 票面 Browser check 截图：桌面 1280 英文。
    await fullPageScreenshot(
      page,
      "test-results/new-job-1612-review-public-at-en.png",
    );

    // zh-CN：切语言回发布页重填，行值是「发布后立即公开」。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await fillAndSubmitToReview("zh-CN");
    await expect(
      page.getByText("确认发布", { exact: true }),
    ).toBeVisible();
    const publicAtLabelZh = page.getByText("预计公开时间", { exact: true });
    await expect(publicAtLabelZh).toHaveCount(1);
    const rowZh = page.locator("div.flex.items-baseline", {
      hasText: "预计公开时间",
    });
    await expect(rowZh).toContainText("发布后立即公开");
    expect(await rowZh.innerText()).not.toMatch(/\d/);
    // 票面 Browser check 截图：桌面 1280 中文。
    await fullPageScreenshot(
      page,
      "test-results/new-job-1612-review-public-at-zh-CN.png",
    );

    // 票面 Browser check 截图：390 宽手机一张（确认步骤仍在，改视口即
    // 走响应式布局），截完恢复。
    const original = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await fullPageScreenshot(
        page,
        "test-results/new-job-1612-review-public-at-zh-CN-390.png",
      );
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
    }

    // 切回 en，不把语言偏好漏给后面的步骤（同 #362 / #1182 的写法）。
    await switchLang(page, "en", "/requester/jobs/new");
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toHaveCount(0);
  });

  // 发布页确认步骤「Expected to go public」一行（#2167、#2217 共用）：以
  // requester-1 填一张 Ōtāhuhu 单提交到确认步骤，返回这一行。立即公开时
  // 行内只有「As soon as it's posted」、没有数字；开 Favorite 专属期时
  // 显示具体时刻。
  async function reviewPublicAtRow(page: Page, categoryId: string) {
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await page.getByLabel("Job title").fill("Favorite candidate e2e");
    await page
      .getByLabel("Description")
      .fill("Expected public time follows the candidates.");
    await page.locator('select[name="categoryId"]').selectOption(categoryId);
    // 选完断言值（#3461）：goto 已等 networkidle，这里补兜底断言。
    await expect(page.locator('select[name="categoryId"]')).toHaveValue(
      categoryId,
    );
    await page.getByLabel("Street address").fill("1 Main St");
    await page.getByLabel("Suburb", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("City", { exact: true }).fill("Auckland");
    await page.getByLabel("Postcode").fill("1062");
    await page.getByLabel("Job price").fill("150");
    const submitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await submitted).status()).toBe(200);
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toBeVisible();
    await expect(page.locator('input[name="categoryId"]')).toHaveValue(
      categoryId,
    );
    const row = page.locator("div.flex.items-baseline", {
      hasText: "Expected to go public",
    });
    await expect(row).toBeVisible();
    return row;
  }

  async function expectPublicImmediately(page: Page, categoryId: string) {
    const row = await reviewPublicAtRow(page, categoryId);
    await expect(row).toContainText("As soon as it's posted");
    expect(await row.innerText()).not.toMatch(/\d/);
  }

  async function expectFavoriteWindow(page: Page, categoryId: string) {
    const row = await reviewPublicAtRow(page, categoryId);
    await expect(row).not.toContainText("As soon as it's posted");
    // 具体时刻（如「19 Dec 2026, 12:29 pm」）。
    await expect(row).toContainText(/\d{1,2}:\d{2}\s*(am|pm)/);
  }

  // #2167（#1008 后续）：确认步骤判 Favorite 候选也要求持有 Job 所需的
  // 有效 Credential。requester-1 把 worker-1（此时还是种子的全部
  // Category、Ōtāhuhu 半径 50km，plumbing 单可见）标为 Favorite；
  // plumbing 预置 plumber。worker-1 没有 / 已过期 / 未核验的 plumber 时
  // Favorite 不算候选，两段都跳过，显示「As soon as it's posted」；补上
  // 有效 plumber 后照常开 Favorite 专属期，显示具体时刻（worker-1 是
  // newcomer，Priority 仍无候选）。对照：gardening 不要求 Credential，
  // 缺 Credential 的 Favorite 照样算候选。收尾删掉 mark 和 Credential，
  // 不影响后面 #1612 口径的用例和 #497 的空审核队列。
  test("发布页确认步骤：Favorite 缺 Job 所需的有效 Credential 时不算候选（#2167）", async () => {
    const page = requesterPage!;
    const credentialId = "cred-e2e-2167";

    const yearMs = 365 * 24 * 3_600_000;
    async function savePlumber(
      status: "verified" | "pending",
      expiresAt: Date,
    ) {
      await pool.query(`delete from worker_credentials where id = $1`, [
        credentialId,
      ]);
      await repo.createWorkerCredential({
        id: credentialId,
        workerId: "worker-1",
        typeId: "plumber",
        licenceNumber: "PL-E2E-2167",
        photoRef: "photo-e2e-2167",
        status,
        expiresAt,
        ...(status === "verified"
          ? { reviewedBy: "operator-1", reviewedAt: new Date() }
          : {}),
        submittedAt: new Date(),
      });
    }

    await login(page, REQUESTER_PHONE, "/requester/jobs/new");
    await repo.setRequesterMark("requester-1", "worker-1", "favorite");
    try {
      // 没有 Credential：plumbing 立即公开；gardening 对照开专属期。
      await expectPublicImmediately(page, "plumbing");
      await expectFavoriteWindow(page, "gardening");

      // 已过期的 verified plumber：仍立即公开。
      await savePlumber("verified", new Date(Date.now() - 24 * 3_600_000));
      await expectPublicImmediately(page, "plumbing");

      // 未核验（pending）的 plumber：仍立即公开。
      await savePlumber("pending", new Date(Date.now() + yearMs));
      await expectPublicImmediately(page, "plumbing");

      // 有效 plumber：照常开 Favorite 专属期。
      await savePlumber("verified", new Date(Date.now() + yearMs));
      await expectFavoriteWindow(page, "plumbing");
    } finally {
      await repo.removeRequesterMark("requester-1", "worker-1");
      await pool.query(`delete from worker_credentials where id = $1`, [
        credentialId,
      ]);
    }
  });

  // #2217（#2209 Scenario）：requester-1 唯一的 Favorite worker-1 被 Ban
  // 时不算候选（口径同发布，#2215），确认步骤显示「As soon as it's
  // posted」；解除 Ban 后照常开 Favorite 专属期，显示具体时刻。用不要求
  // Credential 的 gardening，免得 Credential 条件干扰；worker-1 是
  // newcomer，Priority 仍无候选。worker-1 被后面的用例使用，mark 与 Ban
  // 都在 finally 里清掉。
  test("发布页确认步骤：唯一的 Favorite 被 Ban 时立即公开，解除 Ban 后显示专属期时刻（#2217）", async () => {
    const page = requesterPage!;
    await login(page, REQUESTER_PHONE, "/requester/jobs/new");
    await repo.setRequesterMark("requester-1", "worker-1", "favorite");
    try {
      // 断言 Ban 真的写进去了：撞状态返回 false 时会静默测成没 Ban。
      expect(
        await repo.banWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "E2E ban for public phase candidates",
          expiresAt: null,
          at: new Date(),
        }),
      ).toBe(true);
      await expectPublicImmediately(page, "gardening");

      expect(
        await repo.unbanWorker({
          workerId: "worker-1",
          operatorId: "operator-1",
          reason: "E2E unban",
          at: new Date(),
        }),
      ).toBe(true);
      await expectFavoriteWindow(page, "gardening");
    } finally {
      await repo.removeRequesterMark("requester-1", "worker-1");
      // 已解除时返回 false、不写事件；中途失败时把 Ban 解掉。
      await repo.unbanWorker({
        workerId: "worker-1",
        operatorId: "operator-1",
        reason: "E2E cleanup",
        at: new Date(),
      });
    }
  });

  // #1434（#1128 拆 3/4）：发布页「发布名义」下拉。requester-1 是 seed 的
  // Demo Organization Ltd 管理员：「以个人名义」（空值）与该 Organization
  // 的选项都按 value 定位，不依赖选项顺序；「以个人名义」默认选中。选
  // Organization 后确认步骤「发布名义」行的值只有企业名（#3693），确认
  // 表单的 hidden onBehalfOf 带该 Organization 的 id，提交 publish 时请求体带上它。
  // 生产构建没有支付网关，确认步骤没有发布按钮，按同一张确认表单补
  // intent=publish 提交（与点「发布」的请求体一致）。
  test("发布页：发布名义下拉默认个人，选 Organization 后确认步骤显示名义并带 onBehalfOf（#1434）", async () => {
    const page = requesterPage!;
    const demoOrg = await demoOrganization();
    // 切语言的表单要在站内页面里提交，先进发布页再切。
    await page.goto("/requester/jobs/new");
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });

    const publishAs = page.getByRole("combobox", { name: "发布名义" });
    await expect(publishAs).toHaveCount(1);
    // 选项按 value 定位、各断言文本：顺序变了、或多了别的 Organization
    // 选项时测试不该误红；缺了或文案错了仍会红。
    const personalOption = publishAs.locator('option[value=""]');
    await expect(personalOption).toHaveCount(1);
    await expect(personalOption).toHaveText("以个人名义");
    const orgOption = publishAs.locator(`option[value="${demoOrg.id}"]`);
    await expect(orgOption).toHaveCount(1);
    await expect(orgOption).toHaveText("Demo Organization Ltd");
    await expect(publishAs).toHaveValue("");

    await page.getByLabel("工单标题").fill("Publish as org e2e");
    await page.getByLabel("工单描述").fill("Tidy up the office garden.");
    await page.locator('select[name="categoryId"]').selectOption("plumbing");
    // 选完断言值（#3461）：水合把受控 select 重置成空时当场红。
    await expect(page.locator('select[name="categoryId"]')).toHaveValue(
      "plumbing",
    );
    await page.getByLabel("街道地址").fill("1 Main St");
    await page.getByLabel("城区", { exact: true }).fill("Ōtāhuhu");
    await page.getByLabel("城市", { exact: true }).fill("Auckland");
    await page.getByLabel("邮编").fill("1062");
    await page.getByLabel("工单价格").fill("150");
    await publishAs.selectOption({ label: "Demo Organization Ltd" });
    await expect(publishAs).toHaveValue(demoOrg.id);

    const reviewed = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await reviewed).status()).toBe(200);
    await expect(page.getByText("确认发布", { exact: true })).toBeVisible();
    // 「发布名义」行（#3693）：label 只出现一次，值只有企业名。
    const publishAsLabel = page.getByText("发布名义", { exact: true });
    await expect(publishAsLabel).toHaveCount(1);
    const publishAsRow = publishAsLabel.locator("xpath=..");
    await expect(publishAsRow).toHaveCount(1);
    await expect(
      publishAsRow.getByText("Demo Organization Ltd", { exact: true }),
    ).toBeVisible();
    const hidden = page.locator('input[type="hidden"][name="onBehalfOf"]');
    await expect(hidden).toHaveCount(1);
    await expect(hidden).toHaveValue(demoOrg.id);

    const published = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    // 确认步骤的表单是 multipart（#2301 照片随发布提交），Chromium 不把带
    // 文件字段的 multipart 请求体交给 Playwright（postData 为空），改在提交
    // 前读出这次要提交的字段。
    const body = await hidden.evaluate((input) => {
      const form = (input as HTMLInputElement).form!;
      const intent = document.createElement("input");
      intent.type = "hidden";
      intent.name = "intent";
      intent.value = "publish";
      form.appendChild(intent);
      const fields = new FormData(form);
      form.requestSubmit();
      return {
        intent: fields.get("intent"),
        onBehalfOf: fields.get("onBehalfOf"),
        enctype: form.enctype,
      };
    });
    const response = await published;
    expect(body.enctype).toBe("multipart/form-data");
    expect(body.intent).toBe("publish");
    expect(body.onBehalfOf).toBe(demoOrg.id);
    // 生产构建没有支付网关：action 在进命令层前就返回 503（沙箱 dev 有
    // 网关时这一步是命令层的 409，见 .browser-check 截图）。
    expect(response.status()).toBe(503);

    // 回发布页：不记上次的选择（#1128 的代拍板），仍默认「以个人名义」。
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await expect(publishAs).toHaveValue("");

    await switchLang(page, "en", "/requester/jobs/new");
  });

  // #2007（#1977 拆 4/4，#1977 的 Scenario）：Requester 在发布页选中
  // Organization 进确认步骤，之后授权被撤销（直接删成员关系：requester-1
  // 是唯一 admin，走 removeMember 会抛 LastOrganizationAdminError），点
  //「返回修改价格」回到表单：给出名义已不可用的提示，下拉仍是那个
  // Organization 的 id（不静默退回「以个人名义」的 ""）。用新造的
  // Organization，不动 #1434 等用例依赖的 Demo Organization Ltd。
  test("发布页：确认步骤后 Organization 授权被撤销，返回修改时提示名义不可用且不切回个人（#2007）", async () => {
    const page = requesterPage!;
    const org = await seedE2eOrganization("E2E Revoked Org Ltd");
    // networkidle 同 3018、3036：进发布页先等稳定（水合改完受控
    // select）再切语言（#3570）。
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    try {
      await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });

      const publishAs = page.getByRole("combobox", { name: "发布名义" });
      await expect(publishAs).toHaveCount(1);
      await page.getByLabel("工单标题").fill("Revoked org e2e");
      await page.getByLabel("工单描述").fill("Tidy up the office garden.");
      await page.locator('select[name="categoryId"]').selectOption("plumbing");
      // 选完断言值（#3461）：水合把受控 select 重置成空时当场红。
      await expect(page.locator('select[name="categoryId"]')).toHaveValue(
        "plumbing",
      );
      await page.getByLabel("街道地址").fill("1 Main St");
      await page.getByLabel("城区", { exact: true }).fill("Ōtāhuhu");
      await page.getByLabel("城市", { exact: true }).fill("Auckland");
      await page.getByLabel("邮编").fill("1062");
      await page.getByLabel("工单价格").fill("150");
      await publishAs.selectOption({ label: "E2E Revoked Org Ltd" });
      await expect(publishAs).toHaveValue(org.id);

      const reviewed = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page
        .locator('form:has(input[name="price"])')
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      expect((await reviewed).status()).toBe(200);
      await expect(page.getByText("确认发布", { exact: true })).toBeVisible();
      // 「发布名义」行（#3693）：label 只出现一次，值只有企业名。
      const revokedLabel = page.getByText("发布名义", { exact: true });
      await expect(revokedLabel).toHaveCount(1);
      const revokedRow = revokedLabel.locator("xpath=..");
      await expect(revokedRow).toHaveCount(1);
      await expect(
        revokedRow.getByText("E2E Revoked Org Ltd", { exact: true }),
      ).toBeVisible();

      await pool.query(
        "delete from organization_members where org_id = $1 and user_id = 'requester-1'",
        [org.id],
      );

      const edited = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page.getByRole("button", { name: "返回修改价格" }).click();
      expect((await edited).status()).toBe(200);
      // 等回到表单（价格框重新出现）之后再查提示与下拉。
      await expect(page.getByLabel("工单价格")).toHaveValue("150");

      const unavailableAlert = page
        .getByRole("alert")
        .filter({ hasText: "你已不能以这个企业的名义发布" });
      await expect(unavailableAlert).toHaveCount(1);
      await expect(unavailableAlert).toContainText(
        "你的权限可能已变更，请重新选择发布名义。",
      );
      await expect(publishAs).toHaveCount(1);
      await expect(publishAs).toHaveValue(org.id);
      const staleOption = publishAs.locator(`option[value="${org.id}"]`);
      await expect(staleOption).toHaveCount(1);
      await expect(staleOption).toHaveText("已不可用的企业");
      await expect(staleOption).not.toContainText(org.id);
    } finally {
      await pool.query(
        "delete from organization_members where org_id = $1 and user_id = 'requester-1'",
        [org.id],
      );
      await switchLang(page, "en", "/requester/jobs/new");
    }
  });

  // #3755（#3686 拆 3，JOB-005）：填表期间 Organization 授权被撤（这里
  // 直接删 requester-1 在新造 Organization 里的成员关系，同 #2007），提交
  // 确认步骤就返回 403、orgError=forbidden：停在主表单、回填原值，出现
  //「没有以这个企业名义发布的权限」与 #2007 的「名义已不可用」两条提示，
  // 不进确认步骤、不退回个人名义、不建 Job。之后改选「以个人名义」再提交，
  // 确认步骤照常进入、不带 onBehalfOf。
  test("发布页：填表期间 Organization 授权被撤，提交确认步骤即 403 且不退回个人（#3755）", async () => {
    const page = requesterPage!;
    const title = "Org auth revoked before review e2e";
    const org = await seedE2eOrganization("E2E Pre-review Revoked Ltd");
    await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    try {
      await page.goto("/requester/jobs/new", { waitUntil: "networkidle" });

      const publishAs = page.getByRole("combobox", { name: "发布名义" });
      await expect(publishAs).toHaveCount(1);
      await page.getByLabel("工单标题").fill(title);
      await page.getByLabel("工单描述").fill("Tidy up the office garden.");
      await page.locator('select[name="categoryId"]').selectOption("plumbing");
      await expect(page.locator('select[name="categoryId"]')).toHaveValue(
        "plumbing",
      );
      await page.getByLabel("街道地址").fill("1 Main St");
      await page.getByLabel("城区", { exact: true }).fill("Ōtāhuhu");
      await page.getByLabel("城市", { exact: true }).fill("Auckland");
      await page.getByLabel("邮编").fill("1062");
      await page.getByLabel("工单价格").fill("150");
      await publishAs.selectOption({ label: "E2E Pre-review Revoked Ltd" });
      await expect(publishAs).toHaveValue(org.id);

      // 填完表、提交确认步骤之前撤授权。
      await pool.query(
        "delete from organization_members where org_id = $1 and user_id = 'requester-1'",
        [org.id],
      );

      const reviewed = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      // 新 Organization 没绑付款方式，提交按钮被禁用（#3309），按同一张
      // 表单 requestSubmit（与点按钮的请求体一致）。
      await page
        .locator('form:has(input[name="price"])')
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      const response = await reviewed;
      expect(response.status()).toBe(403);
      expect(await response.text()).toContain('"orgError","forbidden"');

      const forbiddenAlert = page
        .getByRole("alert")
        .filter({ hasText: "你没有以这个企业名义发布的权限" });
      await expect(forbiddenAlert).toHaveCount(1);
      await expect(page.getByText("你已不能以这个企业的名义发布")).toHaveCount(1);
      // 仍在主表单：原值回填，没有确认步骤。
      await expect(page.getByLabel("工单价格")).toHaveValue("150");
      await expect(page.getByLabel("工单标题")).toHaveValue(title);
      await expect(page.getByText("确认发布", { exact: true })).toHaveCount(0);
      // 不退回个人名义：下拉仍是那个 Organization 的 id（不可用选项）。
      await expect(publishAs).toHaveValue(org.id);
      expect(
        (await pool.query("select 1 from jobs where title = $1", [title]))
          .rowCount,
      ).toBe(0);

      // 改选「以个人名义」：确认步骤照常进入，不带 onBehalfOf。
      await publishAs.selectOption("");
      await expect(publishAs).toHaveValue("");
      const personal = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      );
      await page
        .locator('form:has(input[name="price"])')
        .evaluate((form) => (form as HTMLFormElement).requestSubmit());
      expect((await personal).status()).toBe(200);
      await expect(page.getByText("确认发布", { exact: true })).toBeVisible();
      await expect(
        page.locator('input[type="hidden"][name="onBehalfOf"]'),
      ).toHaveCount(0);
    } finally {
      await pool.query(
        "delete from organization_members where org_id = $1 and user_id = 'requester-1'",
        [org.id],
      );
      await switchLang(page, "en", "/requester/jobs/new");
    }
  });

  // #3722（#3658 拆 1，PAY-027）：以 Organization 名义发单的已授权 Member，
  // 确认步骤按「价格 + Service Fee + 支付手续费」合计判断本人的单张上限。
  // 上限取 NZ$450 那张单的合计（按当时生效费率现算，不写死金额，main-flow
  // 前面追加过费率排期也不受影响）：填 NZ$470 进确认步骤超限——出现
  // overLimit 提示、发布按钮禁用，review 回包里没有上限金额；返回改价成
  // NZ$450（合计恰好等于上限，不算超）——提示消失、按钮可点。打收款实例
  // （E2E_PAYMENT_BASE_URL）：主服务收款开关关着，确认步骤没有发布按钮。
  // 新造的 Organization 绑上付款方式（#3309：没绑时按钮另被禁用），用例
  // 结束删掉 requester-1 的 admin 关系，不影响后面按 requester-1 断言的
  // Organization 列表。
  test("发布页确认步骤：Organization Member 合计超单张上限时提示并禁用发布，等于上限时可发布（#3722）", async ({
    browser,
  }) => {
    const paymentBaseUrl = process.env.E2E_PAYMENT_BASE_URL;
    if (paymentBaseUrl === undefined) {
      throw new Error(
        "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
      );
    }
    const memberPhone = "+64210003722";
    const member =
      (await repo.getUserByPhone(memberPhone)) ??
      (await repo.createUser({
        phone: memberPhone,
        role: "requester",
        displayName: "E2E Limit Member 3722",
      }));
    const org = await seedE2eOrganization("E2E Per-job Limit Ltd");
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: member.id,
      role: "member",
    });
    const category = (await repo.getCategory("gardening"))!;
    const rates = effectiveFeeRates(
      await repo.listFeeRateSchedules(),
      new Date(),
    );
    const totalOf = (price: number) => {
      const quote = quoteFees(category, rates, assertCents(price));
      return price + quote.serviceFeeCents + quote.paymentFeeCents;
    };
    const limitCents = totalOf(45_000);
    expect(totalOf(47_000)).toBeGreaterThan(limitCents);
    await repo.setOrganizationMemberPaymentLimit(
      org.id,
      member.id,
      assertCents(limitCents),
    );
    await repo.setOrganizationStripeCustomer(org.id, "cus_e2e3722");
    expect(
      await repo.setOrganizationPaymentMethod(org.id, "pm_e2e3722", null),
    ).toBe(true);

    const context = await browser.newContext({ baseURL: paymentBaseUrl });
    const memberPage = await context.newPage();
    try {
      await loginSoon(memberPage, memberPhone, "/requester/jobs/new");
      await waitForHydration(memberPage);

      const publishAs = memberPage.getByRole("combobox", {
        name: "Publish as",
      });
      await memberPage.getByLabel("Job title").fill("Per-job limit e2e");
      await memberPage
        .getByLabel("Description")
        .fill("Trim the front hedge and take away clippings.");
      await memberPage
        .locator('select[name="categoryId"]')
        .selectOption("gardening");
      await expect(memberPage.locator('select[name="categoryId"]')).toHaveValue(
        "gardening",
      );
      await memberPage.getByLabel("Street address").fill("120 Great South Road");
      await memberPage.getByLabel("Suburb", { exact: true }).fill("Epsom");
      await memberPage.getByLabel("City", { exact: true }).fill("Auckland");
      await memberPage.getByLabel("Postcode").fill("1051");
      await memberPage.getByLabel("Job price").fill("470");
      await publishAs.selectOption({ label: "E2E Per-job Limit Ltd" });
      await expect(publishAs).toHaveValue(org.id);

      const isReviewPost = (response: { request(): Request; url(): string }) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new");
      const overReview = memberPage.waitForResponse(isReviewPost);
      await memberPage.getByRole("button", { name: "Confirm and pay" }).click();
      const overResponse = await overReview;
      expect(overResponse.status()).toBe(200);
      // 上限金额不下发（验收标准 3）：回包里只有布尔值。
      const overBody = await overResponse.text();
      expect(overBody).toContain('"overLimit",true');
      expect(overBody).not.toContain(String(limitCents));
      await expect(
        memberPage.getByText("Review your job", { exact: true }),
      ).toBeVisible();
      const overLimitAlert = memberPage.getByRole("alert").filter({
        hasText: "This amount is over the Organization's per-job limit for you",
      });
      await expect(overLimitAlert).toHaveCount(1);
      await expect(overLimitAlert).toContainText(
        "Post at a lower price, or ask an admin to raise your limit.",
      );
      await expect(
        memberPage.getByRole("button", { name: "Post at this price" }),
      ).toBeDisabled();

      // 返回改价：合计恰好等于上限，不算超。
      const edited = memberPage.waitForResponse(isReviewPost);
      await memberPage.getByRole("button", { name: "Change price" }).click();
      expect((await edited).status()).toBe(200);
      await expect(memberPage.getByLabel("Job price")).toHaveValue("470");
      await memberPage.getByLabel("Job price").fill("450");
      await expect(publishAs).toHaveValue(org.id);
      const atLimitReview = memberPage.waitForResponse(isReviewPost);
      await memberPage.getByRole("button", { name: "Confirm and pay" }).click();
      expect((await atLimitReview).status()).toBe(200);
      await expect(
        memberPage.getByText("Review your job", { exact: true }),
      ).toBeVisible();
      await expect(
        memberPage.getByText(formatNzd(assertCents(limitCents), "en"), {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        memberPage.getByText(
          "This amount is over the Organization's per-job limit for you",
        ),
      ).toHaveCount(0);
      await expect(
        memberPage.getByRole("button", { name: "Post at this price" }),
      ).toBeEnabled();
    } finally {
      await context.close();
      await pool.query(
        "delete from organization_members where org_id = $1 and user_id = 'requester-1'",
        [org.id],
      );
    }
  });

  // #797（外壳导航 1/3）+ #2318（名单入口恢复）：PC 顶栏与手机底栏都有
  // 名单入口（Favorites & blocks）；账单、手机「我的」仍没有页面、不进
  // 导航；发布项自 #799 起链接到发布页，不再是禁用项。
  test("Requester 外壳导航：两套导航都有名单入口，没有页面的入口仍不进导航（#797、#2318）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs");

    const nav = page.getByRole("navigation", {
      name: "Requester main navigation",
    });
    // #2318 起多了名单入口：My jobs、Post a job、Favorites & blocks、
    // Organization（#2177）。
    await expect(nav.getByRole("link")).toHaveCount(4);
    await expect(nav.getByRole("link", { name: "Organization" })).toHaveCount(1);
    await expect(
      nav.getByRole("link", { name: "Favorites & blocks" }),
    ).toHaveAttribute("href", "/requester/workers");
    await expect(nav.getByText("Billing")).toHaveCount(0);

    // 手机底栏在桌面视口被 md:hidden 收起来：getByRole 默认不匹配隐藏
    // 元素，改用 aria-label 直接定位。
    const mobileNav = page.locator(
      'nav[aria-label="Requester mobile navigation"]',
    );
    await expect(mobileNav.locator("a")).toHaveCount(4);
    await expect(
      mobileNav.locator('a[href="/requester/organizations"]'),
    ).toHaveCount(1);
    await expect(
      mobileNav.locator('a[href="/requester/workers"]'),
    ).toHaveCount(1);
    await expect(mobileNav.getByText("Me")).toHaveCount(0);
  });

  // #799（外壳导航 3/3）：当前项按页面切换——发布页高亮发布项（PC 顶栏
  // 与手机底栏各一个 aria-current），其余 Requester 页面高亮「我的工单」。
  test("Requester 外壳导航：发布页高亮发布项，其余页面高亮 My jobs（#799）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");

    // 发布页有两个指向 /requester/jobs/new 的链接（顶栏右侧 Post a job
    // 按钮与导航项），当前项用 aria-current 定位，不按文案找唯一一个。
    const nav = page.getByRole("navigation", {
      name: "Requester main navigation",
    });
    await expect(nav.locator('a[aria-current="page"]')).toHaveAttribute(
      "href",
      "/requester/jobs/new",
    );
    const myJobs = nav.getByRole("link", { name: "My jobs" });
    await expect(myJobs).not.toHaveAttribute("aria-current", "page");
    // 手机底栏在桌面视口隐藏，但 aria-current 仍在 DOM 里（md:hidden 只
    // 是 CSS 显隐）。
    const mobileNav = page.locator(
      'nav[aria-label="Requester mobile navigation"]',
    );
    await expect(mobileNav.locator('a[aria-current="page"]')).toHaveAttribute(
      "href",
      "/requester/jobs/new",
    );

    // 点「我的工单」回列表页：当前项切回去，发布项不再带 aria-current。
    await myJobs.click();
    await expect(page).toHaveURL(/\/requester\/jobs$/);
    await expect(myJobs).toHaveAttribute("aria-current", "page");
    await expect(
      nav.getByRole("link", { name: "Post a job" }),
    ).not.toHaveAttribute("aria-current", "page");
    await expect(mobileNav.locator('a[aria-current="page"]')).toHaveAttribute(
      "href",
      "/requester/jobs",
    );

    // zh-CN：发布页「发布工单」高亮（看完切回 en，不把语言偏好漏给后面）。
    // 导航的 aria-label 也随语言变（#1168 起是「发单方主导航」），这段用
    // header nav 定位，不按可访问名找。
    await switchLang(page, "zh-CN", "/requester/jobs/new");
    await expect(
      page.locator("header nav").getByRole("link", { name: "发布工单" }),
    ).toHaveAttribute("aria-current", "page");
    await switchLang(page, "en", "/requester/jobs/new");
  });

  // #2177（票面 Browser check）：Requester 导航「Organization」进「我的
  // Organization」列表，PC 顶栏与手机底栏都高亮该项；requester-1 是 Demo
  // Organization Ltd 的管理员，该行显示 Admin 并链到付款方式页（只断言
  // href，生产构建收款关闭、付款方式页 503，不点进去）。主链路里
  // requester-1 还可能是别的 E2E Organization 的管理员，按名称筛出唯一一行。
  test("我的 Organization：导航进入列表并高亮，管理员行有付款方式链接（#2177）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs");
    await clickNav(page, /^Requester main navigation$/, /^Organization$/);
    await expect(page).toHaveURL(/\/requester\/organizations$/);

    const nav = page.getByRole("navigation", {
      name: "Requester main navigation",
    });
    await expect(
      nav.getByRole("link", { name: "Organization" }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      nav.getByRole("link", { name: "My jobs" }),
    ).not.toHaveAttribute("aria-current", "page");
    const mobileNav = page.locator(
      'nav[aria-label="Requester mobile navigation"]',
    );
    await expect(mobileNav.locator('a[aria-current="page"]')).toHaveAttribute(
      "href",
      "/requester/organizations",
    );

    await expect(
      page.getByRole("heading", { name: "My Organizations" }),
    ).toBeVisible();
    const demoOrg = await demoOrganization();
    const row = page
      .locator("[data-organization-row]")
      .filter({ hasText: "Demo Organization Ltd" });
    await expect(row).toHaveCount(1);
    await expect(row.locator("[data-organization-role]")).toHaveText("Admin");
    await expect(
      row.getByRole("link", { name: "Payment method" }),
    ).toHaveAttribute(
      "href",
      `/requester/organizations/${demoOrg.id}/payment-method`,
    );
  });

  // #2177：不属于任何 Organization 的 Requester 看到空状态；加成某个
  // Organization 的 Member 后刷新，该行显示 Member、没有付款方式链接
  //（先断言该行存在且唯一，再断言链接不存在）。手机号 …2177 整场唯一。
  test("我的 Organization：无组织时空状态，Member 行不显示付款方式链接（#2177）", async ({
    browser,
  }) => {
    const member = await repo.createUser({
      phone: "+64210002177",
      role: "requester",
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210002177", "/requester/organizations");
      await expect(
        page.getByText("You haven't joined any Organization yet"),
      ).toBeVisible();
      await expect(page.locator("[data-organization-row]")).toHaveCount(0);

      // 新建一个 Organization 再加 Member，不动别的用例依赖的 Demo
      // Organization Ltd 的成员集合（成员通知等会随之变化）。
      const organization = await seedE2eOrganization("E2E Member List Org Ltd");
      await repo.addOrganizationMember({
        orgId: organization.id,
        userId: member.id,
        role: "member",
      });
      await page.reload();
      const row = page
        .locator("[data-organization-row]")
        .filter({ hasText: "E2E Member List Org Ltd" });
      await expect(row).toHaveCount(1);
      await expect(row.locator("[data-organization-role]")).toHaveText(
        "Member",
      );
      // #2182 起 Member 行也有「Jobs」链接（全员可见），付款方式链接仍只给
      // 管理员：该行只有 Jobs 这一个链接。
      await expect(row.getByRole("link")).toHaveCount(1);
      await expect(row.getByRole("link", { name: "Jobs" })).toHaveAttribute(
        "href",
        `/requester/organizations/${organization.id}/jobs`,
      );
      await expect(
        page.getByRole("link", { name: "Payment method" }),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // #2178（票面 Browser check）：不属于任何 Organization 的 Requester 从列表
  // 页点「注册 Organization」进注册页；名称 + 13 位 NZBN（GST 号留空）提交后
  // 回到列表，新组织一行角色是「管理员」；再进注册页 NZBN 填 abc 提交：NZBN
  // 字段下出现错误、URL 不变，组织数不变。手机号 …2178 整场唯一；中文界面
  // 按票面文案断言，用完切回英文。
  test("注册 Organization：列表页入口进注册页，注册后本人是管理员，NZBN 非法时字段报错（#2178）", async ({
    browser,
  }) => {
    const registrant = await repo.createUser({
      phone: "+64210002178",
      role: "requester",
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210002178", "/requester/organizations");
      await switchLang(page, "zh-CN", "/requester/organizations");
      await expect(page.locator("[data-organization-row]")).toHaveCount(0);

      await page.getByRole("link", { name: "注册企业" }).click();
      await expect(page).toHaveURL(/\/requester\/organizations\/new$/);
      await expect(
        page.getByRole("heading", { name: "注册企业", level: 1 }),
      ).toBeVisible();

      await page.getByLabel("企业名称").fill("Test Org Ltd");
      await page.getByLabel("NZBN").fill("9429041234569");
      await page.getByRole("button", { name: "注册", exact: true }).click();
      await expect(page).toHaveURL(/\/requester\/organizations$/);
      const row = page
        .locator("[data-organization-row]")
        .filter({ hasText: "Test Org Ltd" });
      await expect(row).toHaveCount(1);
      await expect(row.locator("[data-organization-role]")).toHaveText(
        "管理员",
      );
      const organizations = await repo.listOrganizationsForUser(registrant.id);
      expect(organizations.map((org) => org.name)).toEqual(["Test Org Ltd"]);

      await page.goto("/requester/organizations/new");
      await page.getByLabel("企业名称").fill("Bad Nzbn Ltd");
      await page.getByLabel("NZBN").fill("abc");
      await page.getByRole("button", { name: "注册", exact: true }).click();
      const nzbn = page.getByLabel("NZBN");
      await expect(nzbn).toHaveAttribute("aria-invalid", "true");
      await expect(nzbn).toHaveAccessibleDescription(/NZBN 必须是 13 位数字/);
      await expect(page.getByLabel("企业名称")).not.toHaveAttribute(
        "aria-invalid",
        "true",
      );
      await expect(page).toHaveURL(/\/requester\/organizations\/new$/);
      expect(await repo.listOrganizationsForUser(registrant.id)).toHaveLength(1);
      await switchLang(page, "en", "/requester/organizations");
    } finally {
      await context.close();
    }
  });

  // #3300：organizations_nzbn_unique 唯一约束。…3300 号的 Requester 先用
  // 仓库建一家 NZBN 9429033000017 的组织，再进注册页用同一 NZBN 注册：留在
  // 注册页、NZBN 字段报「该 NZBN 已被注册」/「This NZBN is already
  // registered」并回显输入，组织数不变；再在页面里同时 POST 两次同一个新
  // NZBN（9429033000025）：一次 302 回列表、一次 409，不冒 500，库里该用户
  // 只多一家组织、列表里只有一行。
  test("注册 Organization：NZBN 已被注册时回注册页报字段错误，并发两次同一 NZBN 只成功一次（#3300）", async ({
    browser,
  }) => {
    const registrant = await repo.createUser({
      phone: "+64210003300",
      role: "requester",
    });
    await repo.createOrganizationWithAdmin(
      { name: "NZBN Holder 3300 Ltd", nzbn: "9429033000017", createdAt: new Date() },
      registrant.id,
    );
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210003300", "/requester/organizations/new");
      await switchLang(page, "zh-CN", "/requester/organizations/new");
      await page.getByLabel("企业名称").fill("Duplicate 3300 Ltd");
      await page.getByLabel("NZBN").fill("9429033000017");
      const [taken] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            new URL(res.url()).pathname.startsWith("/requester/organizations/new"),
        ),
        page.getByRole("button", { name: "注册", exact: true }).click(),
      ]);
      expect(taken.status()).toBe(409);
      const nzbn = page.getByLabel("NZBN");
      await expect(nzbn).toHaveAttribute("aria-invalid", "true");
      await expect(nzbn).toHaveAccessibleDescription(/该 NZBN 已被注册/);
      await expect(nzbn).toHaveValue("9429033000017");
      await expect(page.getByLabel("企业名称")).toHaveValue("Duplicate 3300 Ltd");
      await expect(page).toHaveURL(/\/requester\/organizations\/new$/);
      expect(await repo.listOrganizationsForUser(registrant.id)).toHaveLength(1);

      await switchLang(page, "en", "/requester/organizations/new");
      await page.getByLabel("Organization name").fill("Duplicate 3300 Ltd");
      await page.getByLabel("NZBN").fill("9429033000017");
      await page.getByRole("button", { name: "Register", exact: true }).click();
      await expect(page.getByLabel("NZBN")).toHaveAccessibleDescription(
        /This NZBN is already registered/,
      );
      await expect(page).toHaveURL(/\/requester\/organizations\/new$/);

      const statuses = await page.evaluate(async () => {
        const send = () => {
          const body = new FormData();
          body.set("name", "Concurrent 3300 Ltd");
          body.set("nzbn", "9429033000025");
          return fetch("/requester/organizations/new", {
            method: "POST",
            body,
            redirect: "manual",
          }).then((res) => (res.type === "opaqueredirect" ? "redirect" : String(res.status)));
        };
        return Promise.all([send(), send()]);
      });
      expect([...statuses].sort()).toEqual(["409", "redirect"]);
      const after = await repo.listOrganizationsForUser(registrant.id);
      expect(after.map((org) => org.name).sort()).toEqual([
        "Concurrent 3300 Ltd",
        "NZBN Holder 3300 Ltd",
      ]);
      await page.goto("/requester/organizations");
      await expect(
        page.locator("[data-organization-row]").filter({ hasText: "Concurrent 3300 Ltd" }),
      ).toHaveCount(1);
    } finally {
      await context.close();
    }
  });

  // #2179（票面 Browser check）：Organization 成员页。新建一个 Organization
  //（requester-1 管理员）并加一个有显示名的 Member（…2179 整场唯一），再
  // 注册一个还不是成员的 Requester（…12179）。requester-1 从「我的
  // Organization」点该行「Members」进 /requester/organizations/<id>/members：
  // 两行（管理员 + Member，显示名或「No name set」+ 完整手机号 + 角色）；
  // 按手机号加那个 Requester → 「Member added」，多出一行 Member；再提交
  // 同一号码 →「already a member」（409），行数不变；worker-1 的号码 →
  // 统一错误提示，行数不变。最后普通 Member 访问页面与 .data 都是 403。
  test("Organization 成员页：管理员从列表页进入看到成员，按手机号加 Member，重复与非 Requester 被拒，Member 403（#2179）", async ({
    browser,
  }) => {
    await repo.createUser({
      phone: "+64210002179",
      role: "requester",
      displayName: "E2E Org Member",
    });
    await repo.createUser({ phone: "+64210012179", role: "requester" });
    const organization = await seedE2eOrganization("E2E Org Members Ltd");
    const member = await repo.getUserByPhone("+64210002179");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member!.id,
      role: "member",
    });
    const membersPath = `/requester/organizations/${organization.id}/members`;

    const page = requesterPage!;
    await page.goto("/requester/organizations");
    const orgRow = page
      .locator("[data-organization-row]")
      .filter({ hasText: "E2E Org Members Ltd" });
    await expect(orgRow).toHaveCount(1);
    await orgRow.getByRole("link", { name: "Members" }).click();
    await expect(page).toHaveURL(new RegExp(`${membersPath}$`));
    await expect(
      page.getByRole("heading", { level: 1, name: "Organization members" }),
    ).toBeVisible();

    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    const adminRow = rows.filter({ hasText: "+64210000001" });
    await expect(adminRow.locator("[data-member-role]")).toHaveText("Admin");
    const memberRow = rows.filter({ hasText: "+64210002179" });
    await expect(memberRow).toContainText("E2E Org Member");
    await expect(memberRow.locator("[data-member-role]")).toHaveText("Member");

    const phone = page.getByLabel("Phone number");
    const submit = page.getByRole("button", { name: "Add member" });
    await phone.fill("021 001 2179");
    await submit.click();
    await expect(page.getByText("Member added", { exact: true })).toBeVisible();
    await expect(rows).toHaveCount(3);
    const addedRow = rows.filter({ hasText: "+64210012179" });
    await expect(addedRow).toContainText("No name set");
    await expect(addedRow.locator("[data-member-role]")).toHaveText("Member");

    await phone.fill("021 001 2179");
    await submit.click();
    await expect(
      page.getByText("This phone number is already a member", { exact: true }),
    ).toBeVisible();
    await expect(rows).toHaveCount(3);

    await phone.fill(WORKER_PHONE);
    await submit.click();
    await expect(page.getByText(/^Couldn't add this member\./)).toBeVisible();
    await expect(rows).toHaveCount(3);
    expect(await repo.listOrganizationMembers(organization.id)).toHaveLength(3);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      await login(memberPage, "+64210002179", "/requester/organizations");
      await expect(
        memberPage
          .locator("[data-organization-row]")
          .filter({ hasText: "E2E Org Members Ltd" })
          .getByRole("link", { name: "Members" }),
      ).toHaveCount(0);
      await expectPaymentMethodPageForbidden(memberPage, membersPath);
    } finally {
      await context.close();
    }
  });

  // iPhone 15（393×852@3，#3807 验收标准 2）：沿用管理员登录态新开
  // context，打开成员页、等水合、点成员 A（有显示名）的「Remove」，确认框
  // 弹出后截图（不点确认，不产生移除；写法同 organization-walkthrough 的
  // reviewShotIphone15）。手机宽度下成员行是卡片（md:hidden 列表），按
  // data-member-row 定位所在卡片。
  const IPHONE_15 = { width: 393, height: 852 };
  async function removeConfirmShotIphone15(
    browser: Browser,
    page: Page,
    membersPath: string,
    memberUserId: string,
    memberName: string,
  ) {
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: IPHONE_15,
      deviceScaleFactor: 3,
      storageState: await page.context().storageState(),
    });
    try {
      const shotPage = await context.newPage();
      await shotPage.goto(membersPath);
      await waitForHydration(shotPage);
      await shotPage
        .locator(`li:has([data-member-row="${memberUserId}"])`)
        .getByRole("button", { name: "Remove" })
        .click();
      const shotDialog = shotPage.getByRole("dialog");
      await expect(shotDialog).toBeVisible();
      // 截图前确认是本成员的确认框：显示名原样在正文里（#3461 同款做法，
      // 值不对拍出来就是错的图）。
      await expect(shotDialog).toContainText(memberName);
      const png = await shotPage.screenshot({
        path: "test-results/remove-member-confirm-iphone15.png",
      });
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([
        IPHONE_15.width * 3,
        IPHONE_15.height * 3,
      ]);
    } finally {
      await context.close();
    }
  }

  // #3918（票面 Browser check）：企业「工人标记」管理页（只读）。新建一个
  // Organization（requester-1 管理员，还没有任何企业标记）并加一个 Member
  //（…3918 整场唯一）。requester-1 从「我的 Organization」点该行
  //「Worker marks」进 /requester/organizations/<id>/worker-marks：标题
  //「Worker marks」，没有标记时显示空状态、不出表格。Member 登录后该行
  // 没有「Worker marks」链接，直接打开管理页与 .data 都是 403。
  test("企业工人标记页：管理员从列表页进入看到空状态，Member 无入口且 403（#3918）", async ({
    browser,
  }) => {
    await repo.createUser({ phone: "+64210003918", role: "requester" });
    const organization = await seedE2eOrganization("E2E Org Worker Marks Ltd");
    const member = await repo.getUserByPhone("+64210003918");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member!.id,
      role: "member",
    });
    const marksPath = `/requester/organizations/${organization.id}/worker-marks`;

    const page = requesterPage!;
    await page.goto("/requester/organizations");
    const orgRow = page
      .locator("[data-organization-row]")
      .filter({ hasText: "E2E Org Worker Marks Ltd" });
    await expect(orgRow).toHaveCount(1);
    await orgRow.getByRole("link", { name: "Worker marks" }).click();
    await expect(page).toHaveURL(new RegExp(`${marksPath}$`));
    await expect(
      page.getByRole("heading", { level: 1, name: "Worker marks" }),
    ).toBeVisible();
    await expect(page.getByText("No worker marks yet")).toBeVisible();
    await expect(page.locator("table")).toHaveCount(0);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      await login(memberPage, "+64210003918", "/requester/organizations");
      const memberRow = memberPage
        .locator("[data-organization-row]")
        .filter({ hasText: "E2E Org Worker Marks Ltd" });
      await expect(memberRow).toHaveCount(1);
      await expect(
        memberRow.getByRole("link", { name: "Worker marks" }),
      ).toHaveCount(0);
      await expectPaymentMethodPageForbidden(memberPage, marksPath);
    } finally {
      await context.close();
    }
  });

  // #2180（票面 Watch out）：成员页移除成员。用本场自建的 Organization
  //（requester-1 唯一管理员 + 两个 Member，不动种子组织）：先让 Member B
  // 登录确认「我的 Organization」里有这家组织（后面的「不再有」才不是空
  // 断言）；requester-1 移除 B → 行消失 +「Member removed」，B 那边刷新后
  // 组织也没了；requester-1 移除自己（最后一个管理员）→「Can't remove the
  // last admin of this Organization」（409），行数不变；用仓库把 Member A
  // 提成管理员（命令层没有改角色的命令）后再移除自己 → 移除成功，跳回
  // 「我的 Organization」列表、这家组织不在列表里（#2311 代理验收），
  // 仓库里只剩 A。ORG-011 起每一步移除都先过确认框：先取消（不发请求、
  // 名单不变）再确认；截图（iPhone 15）也在这步里。
  test("Organization 成员页：移除 Member 后行消失，最后一个管理员移除自己被拒（#2180）", async ({
    browser,
  }) => {
    await repo.createUser({
      phone: "+64210002180",
      role: "requester",
      displayName: "E2E Remove Member",
    });
    await repo.createUser({ phone: "+64210012180", role: "requester" });
    const organization = await seedE2eOrganization("E2E Org Remove Ltd");
    const memberA = (await repo.getUserByPhone("+64210002180"))!;
    const memberB = (await repo.getUserByPhone("+64210012180"))!;
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: memberA.id,
      role: "member",
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: memberB.id,
      role: "member",
    });
    const membersPath = `/requester/organizations/${organization.id}/members`;

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberBPage = await context.newPage();
    // 管理员会话自给自足（ORG-011）：不再复用前面串行用例登录过的
    // requesterPage——发码是测试进程直调 OTP 服务（60 秒限频按号码，
    // requester-1 上一次发码在更早的用例里），这样本用例单独跑也成立。
    const adminContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await adminContext.newPage();
    try {
      await login(memberBPage, "+64210012180", "/requester/organizations");
      await expect(
        memberBPage
          .locator("[data-organization-row]")
          .filter({ hasText: "E2E Org Remove Ltd" }),
      ).toHaveCount(1);

      await login(page, REQUESTER_PHONE, membersPath);
      await page.goto(membersPath);
      // ORG-011：移除先出确认框，纯 onClick 在水合前点了会丢（#3507），
      // 先等水合再交互。
      await waitForHydration(page);
      const rows = page.locator("tbody tr");
      await expect(rows).toHaveCount(3);

      // 记录发给成员页的 POST：确认框点取消后不该有任何移除请求。
      const removePosts: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && request.url().includes(membersPath)) {
          removePosts.push(request.url());
        }
      });

      const memberBRow = rows.filter({ hasText: "+64210012180" });
      // 先取消（B 没有显示名，正文回落「No name set」）：点取消后确认框
      // 关闭、成员行数不变、没有发出 POST（ORG-011）。
      await memberBRow.getByRole("button", { name: "Remove" }).click();
      const confirmDialog = page.getByRole("dialog");
      await expect(confirmDialog).toBeVisible();
      await expect(confirmDialog).toContainText("No name set");
      await expect(confirmDialog).toContainText(
        "Remove No name set from this Organization?",
      );
      await confirmDialog
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
      await expect(confirmDialog).not.toBeVisible();
      await expect(rows).toHaveCount(3);
      await expect(rows.filter({ hasText: "+64210012180" })).toHaveCount(1);
      expect(removePosts).toEqual([]);

      // 再点 Remove、在确认框里确认：才真的移除，行消失 +「Member removed」。
      await memberBRow.getByRole("button", { name: "Remove" }).click();
      await expect(confirmDialog).toBeVisible();
      await confirmDialog
        .getByRole("button", { name: "Remove member", exact: true })
        .click();
      await expect(
        page.getByText("Member removed", { exact: true }),
      ).toBeVisible();
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: "+64210012180" })).toHaveCount(0);
      await memberBPage.reload();
      await expect(
        memberBPage
          .locator("[data-organization-row]")
          .filter({ hasText: "E2E Org Remove Ltd" }),
      ).toHaveCount(0);

      // iPhone 15 截图放在自移除之前：那时管理员还在组织里、成员 A 还有
      // 显示名可进确认框（自移除后管理员再打开本页是 403）。
      await removeConfirmShotIphone15(
        browser,
        page,
        membersPath,
        memberA.id,
        "E2E Remove Member",
      );

      const adminRow = rows.filter({ hasText: "+64210000001" });
      await adminRow.getByRole("button", { name: "Remove" }).click();
      await expect(confirmDialog).toBeVisible();
      await confirmDialog
        .getByRole("button", { name: "Remove member", exact: true })
        .click();
      await expect(
        page.getByText("Can't remove the last admin of this Organization", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: "+64210000001" })).toHaveCount(1);

      await repo.removeOrganizationMember(organization.id, memberA.id);
      await repo.addOrganizationMember({
        orgId: organization.id,
        userId: memberA.id,
        role: "admin",
      });
      await adminRow.getByRole("button", { name: "Remove" }).click();
      await expect(confirmDialog).toBeVisible();
      await confirmDialog
        .getByRole("button", { name: "Remove member", exact: true })
        .click();
      // 移除自己后回到「我的 Organization」列表，不落 403 错误页（#2311
      // 代理验收）。
      await expect(page).toHaveURL(/\/requester\/organizations$/);
      await expect(
        page.getByRole("heading", {
          name: "You don't have access to this page",
        }),
      ).toHaveCount(0);
      const remaining = await repo.listOrganizationMembers(organization.id);
      expect(remaining.map((entry) => [entry.userId, entry.role])).toEqual([
        [memberA.id, "admin"],
      ]);
      await expect(
        page
          .locator("[data-organization-row]")
          .filter({ hasText: "E2E Org Remove Ltd" }),
      ).toHaveCount(0);
    } finally {
      await context.close();
      await adminContext.close();
    }
  });

  // #2181（票面 Browser check）：成员页设置、撤销单人付款上限。本场自建
  // Organization（requester-1 唯一管理员 + 一个 Member，不动种子组织）：
  // Member 行有上限表单、显示「Not authorised」，管理员行唯一且没有表单；
  // 给 Member 输入 500 →「NZ$500.00」，仓库里是 50000 分；再输入 -1 →
  // 错误提示（400），仍是 NZ$500.00、仓库不变；点「Revoke」→ 变回「Not
  // authorised」、仓库为空。最后 Member 自己提交设置 / 撤销请求得 403，
  // 管理员对自己设上限得 400，上限都不变。
  test("Organization 成员页：管理员给 Member 设置、撤销单人付款上限，非法输入与越权被拒（#2181）", async ({
    browser,
  }) => {
    await repo.createUser({
      phone: "+64210002181",
      role: "requester",
      displayName: "E2E Limit Member",
    });
    const organization = await seedE2eOrganization("E2E Org Limit Ltd");
    const member = (await repo.getUserByPhone("+64210002181"))!;
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const membersPath = `/requester/organizations/${organization.id}/members`;
    const memberLimit = async () =>
      (await repo.listOrganizationMembers(organization.id)).find(
        (entry) => entry.userId === member.id,
      )?.paymentLimitCents;

    const page = requesterPage!;
    await page.goto(membersPath);
    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    const adminRow = rows.filter({ hasText: "+64210000001" });
    await expect(adminRow).toHaveCount(1);
    await expect(adminRow).toContainText("Not limited (admin)");
    await expect(adminRow.locator('input[name="limit"]')).toHaveCount(0);
    await expect(
      adminRow.getByRole("button", { name: "Set limit" }),
    ).toHaveCount(0);

    const memberRow = rows.filter({ hasText: "+64210002181" });
    await expect(memberRow).toHaveCount(1);
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "Not authorised",
    );
    const limitInput = memberRow.getByLabel("Payment limit per job (NZD)");
    const setLimit = memberRow.getByRole("button", { name: "Set limit" });
    await expect(limitInput).toBeVisible();
    await expect(memberRow.getByRole("button", { name: "Revoke" })).toHaveCount(
      0,
    );

    await limitInput.fill("500");
    await setLimit.click();
    await expect(
      page.getByText("Payment limit updated", { exact: true }),
    ).toBeVisible();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "NZ$500.00",
    );
    expect(await memberLimit()).toBe(50000);

    await limitInput.fill("-1");
    const invalidResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith(membersPath),
    );
    await setLimit.click();
    expect((await invalidResponse).status()).toBe(400);
    await expect(
      page.getByText(
        "Enter an amount in NZD between NZ$0.01 and NZ$2,000,000.00, with at most 2 decimal places",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "NZ$500.00",
    );
    expect(await memberLimit()).toBe(50000);

    await memberRow.getByRole("button", { name: "Revoke" }).click();
    await expect(
      page.getByText("Payment limit revoked", { exact: true }),
    ).toBeVisible();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "Not authorised",
    );
    expect(await memberLimit()).toBeUndefined();

    // 管理员对自己设上限：400，管理员仍没有上限。
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const adminSelf = await page.request.post(`${origin}${membersPath}`, {
      form: { intent: "setLimit", userId: "requester-1", limit: "500" },
      headers: { Origin: origin },
    });
    expect(adminSelf.status()).toBe(400);
    expect(
      (await repo.listOrganizationMembers(organization.id)).find(
        (entry) => entry.userId === "requester-1",
      )?.paymentLimitCents,
    ).toBeUndefined();

    // 先由管理员设一个上限，Member 自己的设置 / 撤销请求都是 403、不变。
    await limitInput.fill("500.50");
    await setLimit.click();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "NZ$500.50",
    );
    expect(await memberLimit()).toBe(50050);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      await login(memberPage, "+64210002181", "/requester/organizations");
      const forms: Record<string, string>[] = [
        { intent: "setLimit", userId: member.id, limit: "1000" },
        { intent: "revokeLimit", userId: member.id },
      ];
      for (const form of forms) {
        const response = await memberPage.request.post(
          `${origin}${membersPath}`,
          { form, headers: { Origin: origin } },
        );
        expect(response.status()).toBe(403);
      }
      expect(await memberLimit()).toBe(50050);
    } finally {
      await context.close();
    }
  });

  test.fixme("在发布页填表发布（发布需要在线支付网关，尚未开票）", async () => {});

  // #1435（#1128 拆 4/4）：以 Organization 名义发布被拒（403 / 400 / 409）
  // 与扣款失败（402）回主表单显示统一的 Alert。e2e 跑生产构建、收款关闭，
  // intent=publish 在进命令层之前就返回 503（见上面 #1434 的用例），走不到
  // 这些提示；沙箱 dev 服务（假 Stripe key、测试收款）下的 409 截图见该票
  // 的 .browser-check，其余由 requester.jobs.new.test.ts 与
  // requester.jobs.new.render.test.tsx 覆盖。主链路接上收款网关后补成真实
  // 步骤：选 Demo Organization Ltd（没绑付款方式）发布 → 仍在发布页，顶部
  // Alert「这个 Organization 还没有绑定付款方式，请联系管理员」，标题回填。
  // #2006：再补一步——先个人名义用同一个提交令牌发一次（落库），再以
  // Organization 名义带这个令牌提交，仍是 409 + 同一条 Alert（命令层带
  // reason=noPaymentMethod，路由不再查库反推）；沙箱截图见该票的
  // .browser-check，单测见 requester.jobs.new.test.ts「令牌已落库且没绑
  // 付款方式」。402 分支查库失败跳 /requester/jobs 只有单测能造。
  test.fixme("发布页：以 Organization 名义发布被拒时回主表单显示统一提示（#1435，需要在线支付网关）", async () => {});
});
