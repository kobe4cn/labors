// 中文界面 Organization →「企业」、Member →「成员」的 e2e（#3032，R5-13）：
// #3032 推翻了 #1115 定稿里这两个词在中文保留英文的口径，zh-CN 字典改按
// 译名表译「企业」「成员」。本 spec 断言 #3032 的验收标准：发单方切到
// 中文，从底部导航「企业」进列表页，按元素断言页标题「我的企业」、注册页
// 「注册企业」与名称字段标签「企业名称」、成员页角色徽章「管理员」/「成员」，
// 且列表页不含「Organization」字样（企业名称是用户内容，造数组织名不含
// 该词，断言才不会空过）；iPhone 15 393×852@DPR3 与 Pixel 8 412×915
// @DPR2.625 各截一张列表页（机型表写法同 refund-registration-mobile，
// 截图与尺寸断言复用 support/job-map 的 takeShot）。
//
// 账号（号码 +64210000261 / +64210000262，整场唯一）：发码有 60 秒限频，
// 不用种子账号（requester-1 由别的 spec 登录）；管理员注册组织走真实 UI
//（照 organization-walkthrough），普通成员用 repo 直接加，不动种子
// Demo Organization Ltd 的成员集合（成员通知等会随之变化）。两台手机复用
// 管理员的 storageState：语言偏好已写进 users.lang，新 context 直接是中文。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { takeShot } from "./support/job-map";
import { login } from "./support/login";
import { switchLang } from "./support/lang";
import { clickNav } from "./support/navigation";

const ADMIN_PHONE = "+64210000261";
const MEMBER_PHONE = "+64210000262";
const ORG_NAME = "E2E 企业译名有限公司";

/** #3032 验收的两台手机（写法同 refund-registration-mobile）。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

test("中文界面：底部导航「企业」进列表页，页标题、注册页、角色都是中文（#3032）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const admin = await repo.createUser({
    phone: ADMIN_PHONE,
    role: "requester",
  });
  const member = await repo.createUser({
    phone: MEMBER_PHONE,
    role: "requester",
  });

  // —— 桌面：登录切中文，导航进列表页 ——
  const adminContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const page = await adminContext.newPage();
  let orgId = "";
  try {
    await login(page, ADMIN_PHONE, "/requester/jobs");
    await switchLang(page, "zh-CN", "/requester/jobs");
    await clickNav(page, /^发单方主导航$/, /^企业$/);
    await expect(page).toHaveURL(/\/requester\/organizations$/);

    // 页标题按元素断言：先确认存在且唯一，再断言整页没有英文 Organization。
    const h1 = page.getByRole("heading", { name: "我的企业", level: 1 });
    await expect(h1).toHaveCount(1);
    await expect(h1).toBeVisible();
    await expect(page.getByText("Organization")).toHaveCount(0);

    // —— 注册页：页头「注册企业」入口，标题与名称字段标签都是中文 ——
    await page.getByRole("link", { name: "注册企业" }).click();
    await expect(page).toHaveURL(/\/requester\/organizations\/new$/);
    const newH1 = page.getByRole("heading", { name: "注册企业", level: 1 });
    await expect(newH1).toHaveCount(1);
    await expect(newH1).toBeVisible();
    const nameLabel = page.getByLabel("企业名称");
    await expect(nameLabel).toHaveCount(1);
    await expect(page.getByText("Organization")).toHaveCount(0);
    await nameLabel.fill(ORG_NAME);
    await page.getByLabel("NZBN").fill("9429041234568");
    await page.getByRole("button", { name: "注册", exact: true }).click();
    await expect(page).toHaveURL(/\/requester\/organizations$/);

    const row = page
      .locator("[data-organization-row]")
      .filter({ hasText: ORG_NAME });
    await expect(row).toHaveCount(1);
    await expect(row.locator("[data-organization-role]")).toHaveText("管理员");

    // —— 成员页：管理员行「管理员」、成员行「成员」 ——
    // 加成员用 repo（页面上本行只有「成员」一个链接可点），组织 id 从该
    // 链接的 href 解析（walkthrough 同款写法）。
    const membersHref = await row
      .getByRole("link", { name: "成员" })
      .getAttribute("href");
    const match = membersHref?.match(
      /\/requester\/organizations\/([^/]+)\/members$/,
    );
    if (!match) {
      throw new Error(`成员链接解析不出组织 id：${membersHref}`);
    }
    orgId = match[1];
    await repo.addOrganizationMember({
      orgId,
      userId: member.id,
      role: "member",
    });
    await page.reload();
    const rowAfterReload = page
      .locator("[data-organization-row]")
      .filter({ hasText: ORG_NAME });
    await rowAfterReload.getByRole("link", { name: "成员" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/requester/organizations/${orgId}/members$`),
    );

    const memberH1 = page.getByRole("heading", { name: "企业成员", level: 1 });
    await expect(memberH1).toHaveCount(1);
    await expect(memberH1).toBeVisible();
    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(
      rows.filter({ hasText: ADMIN_PHONE }).locator("[data-member-role]"),
    ).toHaveText("管理员");
    await expect(
      rows.filter({ hasText: MEMBER_PHONE }).locator("[data-member-role]"),
    ).toHaveText("成员");
    await expect(page.getByText("Organization")).toHaveCount(0);

    // 两台手机复用管理员的 storageState（语言已写进 users.lang）。
    const storageState = await adminContext.storageState();
    for (const device of DEVICES) {
      const context = await browser.newContext({
        baseURL: process.env.E2E_BASE_URL,
        storageState,
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
      });
      const mobilePage = await context.newPage();
      try {
        // 验收标准：从底部导航「企业」进入（桌面那套导航在手机宽度不进
        // 可访问性树，当前入口恰好一个）。
        await mobilePage.goto("/requester/jobs");
        await clickNav(mobilePage, /^发单方手机导航$/, /^企业$/);
        await expect(mobilePage).toHaveURL(/\/requester\/organizations$/);
        const mobileH1 = mobilePage.getByRole("heading", {
          name: "我的企业",
          level: 1,
        });
        await expect(mobileH1).toHaveCount(1);
        await expect(mobileH1).toBeVisible();
        await expect(mobilePage.getByText("Organization")).toHaveCount(0);
        await takeShot(
          testInfo,
          `organization-zh-terms-${device.key}.png`,
          mobilePage,
          mobileH1,
          [],
          { viewport: device.viewport, dpr: device.dpr },
        );
      } finally {
        await context.close();
      }
    }
  } finally {
    await adminContext.close();
  }
});
