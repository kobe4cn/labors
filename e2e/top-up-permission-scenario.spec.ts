// Top-up 补付权限场景 e2e（#2354，#2172 拆 4/4，照父票 #2172 的 Scenario，
// ADR 0010 / 0018）：Organization admin 从「My jobs」列表点进有待补付
// （Price Change）的 Organization 单，看到「去付款」「放弃补付」两个操作，
// 放弃确认框写明金额；没有付款额度的 Member 从「My jobs」点进同一张单，
// 只看到待补付金额和「需要由有付款权限的成员完成补付」的提示，两个操作
// 都没有；直接打开付款页 ?topUp= 得到 404 页面（页面与 .data 同一个门禁，
// #2352）。
//
// pending Top-up 夹具直写库造（repo.savePendingTopUp 只插一行 top_ups，
// 不碰 jobs、不写 ledger）：UI 加价在 e2e 的生产构建里被网关开关拦下走
// 不到 pending（同 #2353）。确认框只点「Cancel」，不点确认按钮——它和
// 触发按钮同名「Abandon top-up」，点了会真的放弃；按钮与文案的中英两套
// 由 #2353 的用例覆盖，本票按场景只断英文（两个账号都是本文件专用新号，
// users.lang 为空默认英文，不切语言）。
//
// 账号：+64210002354（admin）、+64210002355（Member），不与别的文件共用
// （发码 60 秒限频，每个账号整场只登录一次；…352、…353 已被 main-flow
// 占用）。种子没有可复用的 requester-2，requester-1 被 main-flow 占用，
// 所以 admin 也用专用新号。建号前查重再插：用例超时 Playwright 会重启
// worker、对同一个共享库重跑，直接插会撞 users 手机号唯一约束（写法同
// job-photos-scenario 的 beforeAll）。
//
// 清理：workers=1、全部文件共用一个临时库且不 truncate，仍 open 的单会
// 留在所有 Worker 的可抢列表里（写法同 job-photos-scenario），所以 Job
// 放进 finally 取消；两个 context 同样在 finally 关闭。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { assertCents } from "../app/core/money";

import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { login } from "./support/login";

const JOB_TITLE = "E2E top-up permission scenario job";
// publishE2eJob 固定价格 12000 分（NZ$120.00）；加价 NZ$30、Service Fee
// NZ$1.50，确认框写 NZ$31.50（数值同 #2353）。newPrice 必须等于
// job.price + amount，否则补付判为失效，「Pay the top-up」消失。
const NEW_PRICE_CENTS = 15000;
const TOP_UP_AMOUNT_CENTS = 3000;
const TOP_UP_FEE_CENTS = 150;

const ADMIN = {
  phone: "+64210002354",
  role: "requester",
  displayName: "E2E Top-up Admin 2354",
} as const;
const MEMBER = {
  phone: "+64210002355",
  role: "requester",
  displayName: "E2E Top-up Member 2354",
} as const;

// 详情页的待补付区块没有 testid / heading，用徽章定位；同文案可能出现在
// 页面别处（如取消确认框），只数可见的那一个（写法同 main-flow 的
// #2353 用例）。
const topUpBadge = (page: Page, label: string) =>
  page.getByText(label, { exact: true }).filter({ visible: true });

// 「My jobs」列表里这张单的行：标题链接在表格行里点进详情。手机卡片
// （md:hidden）里有同名链接，只在 table 里找（写法同 main-flow 的
// #2297 用例）。
const listRow = (page: Page) =>
  page.getByRole("table").getByRole("row").filter({ hasText: JOB_TITLE });

test("场景：admin 从「我的 Job」进待补付详情可付可放弃，无额度 Member 只见提示、付款页 404（#2354）", async ({
  browser,
}) => {
  // 建号查重再插（理由见文件头）。
  if ((await repo.getUserByPhone(ADMIN.phone)) === undefined) {
    await repo.createUser(ADMIN);
  }
  if ((await repo.getUserByPhone(MEMBER.phone)) === undefined) {
    await repo.createUser(MEMBER);
  }
  const admin = (await repo.getUserByPhone(ADMIN.phone))!;
  const member = (await repo.getUserByPhone(MEMBER.phone))!;
  // Organization：admin 是这张票专用的新号；Member 加入时不授额度
  //（organization_members.payment_limit_cents 为 NULL = 无额度），
  // Price Change 补付按 canPayTopUp 拦下（app/core/payment-limit.ts）。
  const organization = await repo.createOrganizationWithAdmin(
    {
      name: "E2E Top-up Scenario Org Ltd",
      nzbn: "9429035681278",
      createdAt: new Date(),
    },
    admin.id,
  );
  await repo.addOrganizationMember({
    orgId: organization.id,
    userId: member.id,
    role: "member",
  });
  const job = await publishE2eJob(organization.id, JOB_TITLE);
  const topUp = await repo.savePendingTopUp({
    jobId: job.id,
    kind: "price_change",
    newPrice: assertCents(NEW_PRICE_CENTS),
    amount: assertCents(TOP_UP_AMOUNT_CENTS),
    fee: assertCents(TOP_UP_FEE_CENTS),
  });
  // 补写 PaymentIntent id（#2363 代理验收补充）：没有 PI 的待补付付款页
  // 先按「还没发起付款」404，权限门禁根本走不到，第 3 步的 404 就和权限
  // 无关。写法同 main-flow #2352 的用例。
  await repo.setTopUpPaymentIntent(
    topUp.id,
    `pi_e2etopupscenario${Date.now()}`,
  );

  const adminContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const memberContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  try {
    // ---- admin：登录落角色首页（即「My jobs」列表），从表格行点标题
    // 链接进详情 ----
    const adminPage = await adminContext.newPage();
    await login(adminPage, ADMIN.phone, "/");
    await expect(listRow(adminPage)).toHaveCount(1);
    await listRow(adminPage).getByRole("link", { name: JOB_TITLE }).click();
    await expect(adminPage).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));

    // 场景第 1 步：徽章唯一、旁边有新价，「去付款」「放弃补付」各 1 个，
    // 没有 Member 才见的提示。
    await expect(topUpBadge(adminPage, "Top-up pending")).toHaveCount(1);
    await expect(
      topUpBadge(adminPage, "Top-up pending").locator(".."),
    ).toContainText("NZ$150.00");
    await expect(
      adminPage.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(1);
    const abandon = adminPage.getByRole("button", { name: "Abandon top-up" });
    await expect(abandon).toHaveCount(1);
    await expect(
      adminPage.getByText(
        "This top-up needs to be completed by a member with permission to pay",
      ),
    ).toHaveCount(0);

    // 场景第 2 步：确认框写明金额；只点 Cancel（见文件头），库里仍是
    // pending。
    await abandon.click();
    const dialog = adminPage.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Abandon this top-up?" }),
    ).toBeVisible();
    await expect(
      dialog
        .getByText("Top-up amount (incl. Service Fee and Payment Fee)")
        .locator(".."),
    ).toContainText("NZ$31.50");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");

    // 对照（#2363 代理验收补充）：admin 打开同一个付款页是 200，下面
    // Member 的 404 才是权限门禁给的，不是夹具缺了什么。
    const adminPay = await adminPage.goto(
      `/requester/jobs/${job.id}/pay?topUp=${topUp.id}`,
    );
    expect(adminPay?.status()).toBe(200);
    await expect(
      adminPage.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();

    // ---- 无额度 Member：同一个入口（「My jobs」）进同一张单，待补付
    // 金额与提示在，两个操作都没有 ----
    const memberPage = await memberContext.newPage();
    await login(memberPage, MEMBER.phone, "/");
    await expect(listRow(memberPage)).toHaveCount(1);
    await listRow(memberPage).getByRole("link", { name: JOB_TITLE }).click();
    await expect(memberPage).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}$`),
    );
    await expect(topUpBadge(memberPage, "Top-up pending")).toHaveCount(1);
    await expect(
      topUpBadge(memberPage, "Top-up pending").locator(".."),
    ).toContainText("NZ$150.00");
    await expect(
      memberPage.getByText(
        "This top-up needs to be completed by a member with permission to pay",
      ),
    ).toBeVisible();
    await expect(
      memberPage.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
    await expect(
      memberPage.getByRole("button", { name: "Abandon top-up" }),
    ).toHaveCount(0);

    // 场景第 3 步：绕过入口直接打开付款页——页面与 .data 都是 404 页面
    //（写法同 main-flow #2352 的 expect404：.data 关掉跟随重定向，
    // 门禁返回的就是 404 本身）。
    const payResponse = await memberPage.goto(
      `/requester/jobs/${job.id}/pay?topUp=${topUp.id}`,
    );
    expect(payResponse?.status()).toBe(404);
    await expect(
      memberPage.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    const payData = await memberPage.request.get(
      `/requester/jobs/${job.id}/pay.data?topUp=${topUp.id}`,
      { maxRedirects: 0 },
    );
    expect(payData.status()).toBe(404);
  } finally {
    await memberContext.close();
    await adminContext.close();
    // 仍 open 的单取消，不留在所有 Worker 的可抢列表里（已取消的再取消
    // 会抛，先查状态；本票的单不会被抢，只会是 open）。
    const current = await repo.getJob(job.id);
    if (current?.status === "open") {
      await cancelE2eJob(organization.id, job.id);
    }
  }
});
