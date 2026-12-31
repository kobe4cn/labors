// Organization 走通检查（#2183，#1478 拆 7/7，ADR 0007）：一个新
// Requester 从 Requester 导航「Organization」进列表页，注册一个新组织
//（本人成为管理员），在成员页按手机号把另一名已注册的 Requester 加为
// Member，并给他设单人付款上限；随后 Member 在自己的会话里打开发布页，
// 「以谁的名义发布」下拉里有这家组织，选中走到确认步骤，确认步骤显示
// 组织名义，提交时请求体带 onBehalfOf=组织 id（#1434 的确认与请求体
// 契约，请求体断言写法照 e2e/main-flow.spec.ts #1434 那条）。
//
// 成员页上限表单的客户端行为 SSR 路由测试测不到（输入框清空靠重挂），
// 放进这里：设置 / 撤销成功后输入框清空、失败保留输入值（#2316 代理
// 验收）；revokeLimit 目标是管理员时 action 回 400 limitAdmin（不用金额
// 格式文案），页面文案断言在路由测试里，这里断言直连 POST 的响应体。
//
// 生产构建收款开关关着：publish 在进命令层之前就 503（到不了 409
// noPaymentMethod），付款方式页也是 503——只断言请求体，不点进去。
// Member 进发布页按票面直接打开 /requester/jobs/new（发布页入口
// 「Post a job」不在本票断言范围），所以本文件不装
// forbidDirectNavigation；管理员一段仍只走导航与页面点击。
//
// 账号（号码 +64210002183 / +64210012183，整场唯一）：发码有 60 秒 /
// 号码的限频，不用种子账号；两个号码都先在库里建成 Requester，否则登录
// 后停在选角色页，加 Member 也会被拒（要求对方已注册为 Requester）。
// 组织名整场唯一（e2e 串行共用一个库）。
import { expect, test, type Browser, type Page } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";

const ADMIN_PHONE = "+64210002183";
const MEMBER_PHONE = "+64210012183";
const ORG_NAME = "E2E Walkthrough Org 2183 Ltd";
const LIMIT_INVALID =
  "Enter an amount in NZD between NZ$0.01 and NZ$2,000,000.00, with at most 2 decimal places";

// 发布表单的公共填写（member 流程与 iPhone 15 截图共用）：选组织名义并
// 填齐必填字段；提交由调用方自己做（各自要断言响应）。
async function fillOrgJobForm(page: Page, orgId: string) {
  await page.getByRole("combobox", { name: "Publish as" }).selectOption(orgId);
  await page.getByLabel("Job title").fill("E2E walkthrough org job");
  await page.getByLabel("Description").fill("Tidy up the office garden.");
  await page.locator('select[name="categoryId"]').selectOption("plumbing");
  await page.getByLabel("Street address").fill("1 Main St");
  await page.getByLabel("Suburb", { exact: true }).fill("Ōtāhuhu");
  await page.getByLabel("City", { exact: true }).fill("Auckland");
  await page.getByLabel("Postcode").fill("1062");
  await page.getByLabel("Job price").fill("150");
}

// iPhone 15（393×852@3，#3693 验收标准 2）：新开带 deviceScaleFactor 的
// context、沿用当前登录态，重新走到确认步骤截视口图并断言出图尺寸 =
// 视口 × DPR（写法同 e2e/worker-ban.spec.ts 的 iphoneShot）。
const IPHONE_15 = { width: 393, height: 852 };

async function reviewShotIphone15(
  browser: Browser,
  page: Page,
  orgId: string,
  orgName: string,
) {
  const context = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
    viewport: IPHONE_15,
    deviceScaleFactor: 3,
    storageState: await page.context().storageState(),
  });
  try {
    const shotPage = await context.newPage();
    await shotPage.goto("/requester/jobs/new");
    await shotPage.waitForLoadState("networkidle");
    await fillOrgJobForm(shotPage, orgId);
    // 选完断言值（#3461）：水合把值重置成空时页面走个人名义，拍出来就
    // 不是企业名义的确认步骤。
    await expect(
      shotPage.getByRole("combobox", { name: "Publish as" }),
    ).toHaveValue(orgId);
    await shotPage
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    await expect(
      shotPage.getByText("Review your job", { exact: true }),
    ).toBeVisible();
    // 截图前确认是企业名义的确认步骤：「Publish as」行存在且唯一、值是企业名。
    const publishAsLabel = shotPage.getByText("Publish as", { exact: true });
    await expect(publishAsLabel).toHaveCount(1);
    const publishAsRow = publishAsLabel.locator("xpath=..");
    await expect(publishAsRow).toHaveCount(1);
    await expect(
      publishAsRow.getByText(orgName, { exact: true }),
    ).toBeVisible();
    const png = await shotPage.screenshot({
      path: "test-results/organization-walkthrough/review-publish-as-iphone15.png",
    });
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([
      IPHONE_15.width * 3,
      IPHONE_15.height * 3,
    ]);
  } finally {
    await context.close();
  }
}

test("组织走通：注册组织、加 Member 并设付款上限，Member 以组织名义发布", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const admin = await repo.createUser({
    phone: ADMIN_PHONE,
    role: "requester",
  });
  await repo.createUser({ phone: MEMBER_PHONE, role: "requester" });

  // —— 管理员：导航进 Organization 列表，注册新组织 ——
  const adminContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const page = await adminContext.newPage();
  let orgId: string;
  try {
    await login(page, ADMIN_PHONE, "/");
    await clickNav(page, /^Requester main navigation$/, /^Organization$/);
    await expect(page).toHaveURL(/\/requester\/organizations$/);

    await page.getByRole("link", { name: "Register an Organization" }).click();
    await expect(page).toHaveURL(/\/requester\/organizations\/new$/);
    await page.getByLabel("Organization name").fill(ORG_NAME);
    await page.getByLabel("NZBN").fill("9429041234567");
    await page.getByRole("button", { name: "Register", exact: true }).click();
    await expect(page).toHaveURL(/\/requester\/organizations$/);
    const row = page
      .locator("[data-organization-row]")
      .filter({ hasText: ORG_NAME });
    await expect(row).toHaveCount(1);
    await expect(row.locator("[data-organization-role]")).toHaveText("Admin");

    // 从成员页链接解析组织 id，Member 的发布名义断言要用。
    const membersLink = row.getByRole("link", { name: "Members" });
    const membersHref = await membersLink.getAttribute("href");
    const orgIdMatch = membersHref?.match(
      /\/requester\/organizations\/([^/]+)\/members$/,
    );
    if (!orgIdMatch) {
      throw new Error(`Members 链接解析不出组织 id：${membersHref}`);
    }
    orgId = orgIdMatch[1];
    await membersLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/requester/organizations/${orgId}/members$`),
    );
    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(1);
    await expect(
      rows.filter({ hasText: ADMIN_PHONE }).locator("[data-member-role]"),
    ).toHaveText("Admin");

    // —— 按手机号把另一名 Requester 加为 Member ——
    await page.getByLabel("Phone number").fill(MEMBER_PHONE);
    await page.getByRole("button", { name: "Add member" }).click();
    await expect(page.getByText("Member added", { exact: true })).toBeVisible();
    await expect(rows).toHaveCount(2);
    const memberRow = rows.filter({ hasText: MEMBER_PHONE });
    await expect(memberRow).toHaveCount(1);
    await expect(memberRow.locator("[data-member-role]")).toHaveText("Member");

    // —— 设付款上限：成功后输入框清空（#2316 代理验收）——
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "Not authorised",
    );
    const limitInput = memberRow.getByLabel("Payment limit per job (NZD)");
    await limitInput.fill("500");
    await memberRow.getByRole("button", { name: "Set limit" }).click();
    await expect(
      page.getByText("Payment limit updated", { exact: true }),
    ).toBeVisible();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "NZ$500.00",
    );
    await expect(limitInput).toHaveValue("");

    // 非法值：提示金额格式文案，输入值保留、上限不变。
    await limitInput.fill("-1");
    const membersPath = `/requester/organizations/${orgId}/members`;
    const invalidResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith(membersPath),
    );
    await memberRow.getByRole("button", { name: "Set limit" }).click();
    expect((await invalidResponse).status()).toBe(400);
    await expect(page.getByText(LIMIT_INVALID, { exact: true })).toBeVisible();
    await expect(limitInput).toHaveValue("-1");
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "NZ$500.00",
    );

    // 撤销成功：上限变回「Not authorised」，输入框清空（修掉撤销后残留
    // 上一次提交值的问题）。
    await memberRow.getByRole("button", { name: "Revoke" }).click();
    await expect(
      page.getByText("Payment limit revoked", { exact: true }),
    ).toBeVisible();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "Not authorised",
    );
    await expect(limitInput).toHaveValue("");

    // 重新设 500 供 Member 发布用；撤销目标是管理员时 400 且标记是
    // limitAdmin（撤销不读金额，400 只可能是目标为管理员）。
    await limitInput.fill("500");
    await memberRow.getByRole("button", { name: "Set limit" }).click();
    await expect(memberRow.locator("[data-payment-limit]")).toHaveText(
      "NZ$500.00",
    );
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const adminRevoke = await page.request.post(`${origin}${membersPath}`, {
      form: { intent: "revokeLimit", userId: admin.id },
      headers: { Origin: origin },
    });
    expect(adminRevoke.status()).toBe(400);
    // 文档 POST 的响应是带着 limitAdmin 提示重渲的成员页：提示不是金额
    // 格式文案（页面文案的完整断言在路由测试里）。
    const adminRevokeHtml = await adminRevoke.text();
    expect(adminRevokeHtml).toContain(
      "Admins are not subject to a payment limit",
    );
    expect(adminRevokeHtml).not.toContain("Enter an amount in NZD");
  } finally {
    await adminContext.close();
  }

  // —— Member：以组织名义发布 ——
  const memberContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const memberPage = await memberContext.newPage();
  try {
    await login(memberPage, MEMBER_PHONE, "/");
    await memberPage.goto("/requester/jobs/new");
    // networkidle 等 JS 加载完、水合结束（#3391）：goto 只等 load，水合
    // 前选的受控下拉值会被重置成空。
    await memberPage.waitForLoadState("networkidle");

    const publishAs = memberPage.getByRole("combobox", { name: "Publish as" });
    await expect(publishAs).toHaveCount(1);
    // 选项按 value 定位、断言文本：下拉里多了或少了组织时测试不该误绿。
    const orgOption = publishAs.locator(`option[value="${orgId}"]`);
    await expect(orgOption).toHaveCount(1);
    await expect(orgOption).toHaveText(ORG_NAME);
    await expect(publishAs).toHaveValue("");
    await fillOrgJobForm(memberPage, orgId);
    // 选完断言值（#3461）：水合把值重置成空时当场红，不等合计卡金额。
    await expect(publishAs).toHaveValue(orgId);
    await expect(
      memberPage.locator('select[name="categoryId"]'),
    ).toHaveValue("plumbing");

    // 提交发布表单到确认步骤；确认步骤显示组织名义，hidden onBehalfOf
    // 是这个组织。
    const reviewed = memberPage.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await memberPage
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await reviewed).status()).toBe(200);
    await expect(
      memberPage.getByText("Review your job", { exact: true }),
    ).toBeVisible();
    // 「Publish as」行（#3693，ORG-018/031）：label 只出现一次，值只有
    // 企业名，不再是「Publish as {企业名}」整句。
    const publishAsLabel = memberPage.getByText("Publish as", { exact: true });
    await expect(publishAsLabel).toHaveCount(1);
    const publishAsRow = publishAsLabel.locator("xpath=..");
    await expect(publishAsRow).toHaveCount(1);
    await expect(
      publishAsRow.getByText(ORG_NAME, { exact: true }),
    ).toBeVisible();
    const hidden = memberPage.locator('input[type="hidden"][name="onBehalfOf"]');
    await expect(hidden).toHaveCount(1);
    await expect(hidden).toHaveValue(orgId);

    // iPhone 15 截图（#3693 验收标准 2）：确认步骤（企业名义）。
    await reviewShotIphone15(browser, memberPage, orgId, ORG_NAME);

    // 生产构建没有支付网关：确认步骤没有「发布」按钮，按 #1434 往确认
    // 表单补 intent=publish 提交（与点「发布」的请求体一致），只断言
    // 请求体与状态码。
    const published = memberPage.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    // 确认步骤的表单是 multipart（#2322 照片随发布提交），Chromium 不把带
    // 文件字段的 multipart 请求体交给 Playwright（postData 为空），改在提交
    // 前读出这次要提交的字段（写法同 main-flow 的 #1434 用例）。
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
    expect(body.onBehalfOf).toBe(orgId);
    expect(response.status()).toBe(503);
  } finally {
    await memberContext.close();
  }
});
