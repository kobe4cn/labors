// 企业付款方式缺失的提前提示（#3309）：组织没绑付款方式时，成员打开发单
// 页选该组织名义立即看到「联系管理员」提示；管理员看到的是「去设置付款
// 方式」入口，点进该组织的付款方式页。默认「以个人名义」不提示（个人
// 发布不受影响）。
//
// 写法照 e2e/organization-walkthrough.spec.ts：组织用 repo 直建
// （createOrganizationWithAdmin + addOrganizationMember + 授权上限，
// canPublishOnBehalf 要求 paymentLimitCents 键存在），账号整场唯一（发码
// 有 60 秒 / 号码限频），组织名整场唯一（e2e 串行共用一个库）。
//
// 成员一段打收款实例（E2E_PAYMENT_BASE_URL，STRIPE_ALLOW_TEST_KEYS=
// "true"）：主服务收款开关关着，发单页没有「Confirm and pay」按钮、发布
// 也走不到 409 noPaymentMethod。收款实例上断言：选该组织后提交按钮
// disabled；手机视口下以个人名义进确认步骤、把名义改成该组织再发布
// （模拟「填单中付款方式被删」/ 直接 POST），服务端 409 的报错框顶部在
// 视口内、不被顶栏遮住。组织名义的检查在建 PaymentIntent 之前，409 不
// 碰网关、不建 Job。管理员一段仍打主服务（只断言提示与入口）。付款方式
// 页 400 bindFailed 的提示在 requester.organizations.$orgId.payment-method
// .test.ts 里（Stripe.js 要从外网加载，e2e 走不到确认绑定）。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

/** 手机视口（发布 409 报错框位置）。 */
const MOBILE = { width: 390, height: 844 };

const ADMIN_PHONE = "+64210003309";
const MEMBER_PHONE = "+64210013309";
const ORG_NAME = "E2E No Payment Method Org 3309 Ltd";
const MEMBER_ALERT =
  "This Organization doesn't have a payment method on file yet. Please contact an admin.";
const ADMIN_ALERT = "This Organization has no payment method yet";

test("组织没绑付款方式：成员见「联系管理员」提示，管理员见设置入口", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const admin = await repo.createUser({
    phone: ADMIN_PHONE,
    role: "requester",
  });
  const member = await repo.createUser({
    phone: MEMBER_PHONE,
    role: "requester",
  });
  const organization = await repo.createOrganizationWithAdmin(
    {
      name: ORG_NAME,
      nzbn: "9429043309123",
      createdAt: new Date(),
    },
    admin.id,
  );
  await repo.addOrganizationMember({
    orgId: organization.id,
    userId: member.id,
    role: "member",
  });
  // 授权上限（paymentLimitCents 键存在）后该组织才出现在成员的发布名义
  // 列表里（canPublishOnBehalf）。
  await repo.setOrganizationMemberPaymentLimit(
    organization.id,
    member.id,
    500_000,
  );

  // —— 成员：从导航进发单页，选组织名义（收款实例，见文件头） ——
  const memberContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  const memberPage = await memberContext.newPage();
  try {
    await login(memberPage, MEMBER_PHONE, "/");
    await clickNav(memberPage, /^Requester main navigation$/, /^Post a job$/);
    await expect(memberPage).toHaveURL(/\/requester\/jobs\/new$/);

    const publishAs = memberPage.getByRole("combobox", { name: "Publish as" });
    await expect(publishAs).toHaveCount(1);
    const reviewButton = memberPage.getByRole("button", {
      name: "Confirm and pay",
    });
    // 默认个人名义：没有提示、提交按钮可用（个人发布不受影响）。
    await expect(publishAs).toHaveValue("");
    await expect(
      memberPage.getByText(MEMBER_ALERT, { exact: true }),
    ).toHaveCount(0);
    await expect(reviewButton).toBeEnabled();

    // 选该组织：立即出现「联系管理员」提示、提交按钮 disabled；成员没有
    // 设置入口。
    await publishAs.selectOption(organization.id);
    await expect(
      memberPage.getByText(MEMBER_ALERT, { exact: true }),
    ).toBeVisible();
    await expect(reviewButton).toBeDisabled();
    await expect(
      memberPage.getByRole("link", { name: "Set up payment method" }),
    ).toHaveCount(0);

    // 切回个人名义：提示消失、按钮恢复可用。
    await publishAs.selectOption("");
    await expect(
      memberPage.getByText(MEMBER_ALERT, { exact: true }),
    ).toHaveCount(0);
    await expect(reviewButton).toBeEnabled();

    // 手机视口下的发布 409：以个人名义填单进确认步骤，再把名义改成该
    // 组织发布（模拟填单中付款方式被删 / 直接 POST），服务端 409 兜底。
    await memberPage.setViewportSize(MOBILE);
    // 前面切换 Publish as 已断言提示出现 / 消失、按钮 enabled/disabled，
    // 说明已水合，可直接选 Category。
    const categorySelect = memberPage.locator('select[name="categoryId"]');
    await categorySelect.selectOption("house-cleaning");
    // 兜底：受控 select 若被水合重置，这里当场红。
    await expect(categorySelect).toHaveValue("house-cleaning");
    await memberPage.locator('input[name="title"]').fill("E2E no payment method 3309");
    await memberPage
      .locator('textarea[name="description"]')
      .fill("Published to check the 409 alert position.");
    await memberPage.locator('input[name="addressStreet"]').fill("1 Main St");
    await memberPage.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
    await memberPage.locator('input[name="addressCity"]').fill("Auckland");
    await memberPage.locator('input[name="addressPostcode"]').fill("1062");
    await memberPage.locator('input[name="price"]').fill("120");
    await reviewButton.click();
    const publishButton = memberPage.locator(
      'button[name="intent"][value="publish"]',
    );
    await expect(publishButton).toBeEnabled();
    await publishButton.evaluate((button, orgId) => {
      const form = (button as HTMLButtonElement).form;
      if (form === null) {
        throw new Error("发布按钮不在表单里");
      }
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = "onBehalfOf";
      input.value = orgId;
      form.appendChild(input);
    }, organization.id);
    const [publishResponse] = await Promise.all([
      memberPage.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
      ),
      publishButton.click(),
    ]);
    expect(publishResponse.status()).toBe(409);
    // 页头之下的 orgAlert（destructive）是第一条含该文案的 alert；名义
    // 选择器下的 warning 也会出现（回填的名义仍是该组织）。
    const orgAlert = memberPage
      .getByRole("alert")
      .filter({ hasText: MEMBER_ALERT })
      .first();
    await expect(orgAlert).toBeVisible();
    await expect(orgAlert).toBeInViewport();
    const headerBox = await memberPage.locator("header").first().boundingBox();
    const alertBox = await orgAlert.boundingBox();
    expect(headerBox).not.toBeNull();
    expect(alertBox).not.toBeNull();
    // 顶部在顶栏之下、在视口之内：没被顶栏遮住。
    expect(alertBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height);
    expect(alertBox!.y).toBeLessThan(MOBILE.height);
  } finally {
    await memberContext.close();
  }

  // —— 管理员：同样操作，看到「去设置付款方式」入口，点进付款方式页 ——
  const adminContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const adminPage = await adminContext.newPage();
  try {
    await login(adminPage, ADMIN_PHONE, "/");
    await clickNav(adminPage, /^Requester main navigation$/, /^Post a job$/);
    await expect(adminPage).toHaveURL(/\/requester\/jobs\/new$/);
    const publishAs = adminPage.getByRole("combobox", { name: "Publish as" });
    await expect(publishAs).toHaveCount(1);
    await publishAs.selectOption(organization.id);
    await expect(
      adminPage.getByText(ADMIN_ALERT, { exact: true }),
    ).toBeVisible();
    await expect(
      adminPage.getByText(MEMBER_ALERT, { exact: true }),
    ).toHaveCount(0);
    const setupLink = adminPage.getByRole("link", {
      name: "Set up payment method",
    });
    await expect(setupLink).toHaveCount(1);
    await Promise.all([
      adminPage.waitForURL(
        new RegExp(`/requester/organizations/${organization.id}/payment-method$`),
      ),
      setupLink.click(),
    ]);
  } finally {
    await adminContext.close();
  }
});
