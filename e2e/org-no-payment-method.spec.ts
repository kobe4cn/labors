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
// 生产构建收款开关关着（walkthrough 同款）：发单页没有「Confirm and pay」
// 按钮（渲染的是「Online payments are not available yet」）、发布走不到
// 409 noPaymentMethod，付款方式页 action 也是 503——按钮禁用与发布 409
// 兜底、付款方式页 400 bindFailed 的断言在路由 / 渲染测试
// （requester.jobs.new.test.ts、requester.jobs.new.render.test.tsx、
// requester.organizations.$orgId.payment-method.test.ts）里，这里只断言
// 提示与入口。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";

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

  // —— 成员：从导航进发单页，选组织名义 ——
  const memberContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const memberPage = await memberContext.newPage();
  try {
    await login(memberPage, MEMBER_PHONE, "/");
    await clickNav(memberPage, /^Requester main navigation$/, /^Post a job$/);
    await expect(memberPage).toHaveURL(/\/requester\/jobs\/new$/);

    const publishAs = memberPage.getByRole("combobox", { name: "Publish as" });
    await expect(publishAs).toHaveCount(1);
    // 默认个人名义：没有提示（个人发布不受影响）。
    await expect(publishAs).toHaveValue("");
    await expect(
      memberPage.getByText(MEMBER_ALERT, { exact: true }),
    ).toHaveCount(0);

    // 选该组织：立即出现「联系管理员」提示；成员没有设置入口。
    await publishAs.selectOption(organization.id);
    await expect(
      memberPage.getByText(MEMBER_ALERT, { exact: true }),
    ).toBeVisible();
    await expect(
      memberPage.getByRole("link", { name: "Set up payment method" }),
    ).toHaveCount(0);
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
