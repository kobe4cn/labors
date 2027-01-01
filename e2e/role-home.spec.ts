// 首页按角色进入的 e2e（#1524，#1480 拆 1）：登录不带目标（redirectTo 是 /）
// 落到角色首页，已登录访问 / 也去角色首页；未登录访问 / 还是介绍页；角色值
// 是白名单外的脏值（users.role 是没有 CHECK 的 text 列）时 / 与 /login 都
// 渲染异常说明与退出登录（AUTH-039，#3740），/account（#3873）与本单当事人
// 打开的 Assignment 聊天页（#3893）也是这组说明、不进运营端外壳，不再显示
// 点了原地打转的「Log in」，退出后回到未登录的介绍页；顶栏语言下拉还在、
// 没有指向 /account 的「Account」链接（#3824）。
//
// 账号在 spec 里现建：发码有 60 秒限频，一场 e2e 每个号码只能登录一次，
// 种子的 5 个号码和 +6421000009x 里 94–99 都被别的 spec 占了，这里用
// 没人用的 91–93。聊天步里抢单的 Worker 不登录，只要求号码没人用过：
// 用 +6421000008x 里没人用的 83。
import { expect, test, type Browser, type Page } from "@playwright/test";

import { pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { login } from "./support/login";

const REQUESTER_PHONE = "+64210000092";
const WORKER_PHONE = "+64210000093";
const DIRTY_ROLE_PHONE = "+64210000091";
const DIRTY_ROLE_ID = "e2e-dirty-role";
const CHAT_WORKER_ID = "e2e-dirty-role-chat-worker";
const CHAT_WORKER_PHONE = "+64210000083";

test("Worker：登录不带目标落到 /worker/jobs，再开 / 和 /login 都回 /worker/jobs", async ({
  page,
}) => {
  await repo.createUser({ phone: WORKER_PHONE, role: "worker" });

  await login(page, WORKER_PHONE, "/");
  await expect(page).toHaveURL("/worker/jobs");

  // 正常角色的顶栏「Account」链接还在（#3824），指向 /account。
  await expect(
    page.getByRole("link", { name: "Account" }),
  ).toHaveAttribute("href", "/account");

  // 已登录访问 /：302 到角色首页（断言的是跟随重定向后的最终地址）。
  await page.goto("/");
  await expect(page).toHaveURL("/worker/jobs");

  // 已登录再打开 /login（不带 redirectTo）：不再看登录页，直接去角色首页。
  await page.goto("/login");
  await expect(page).toHaveURL("/worker/jobs");
});

test("Requester：登录不带目标落到 /requester/jobs，再开 / 仍回 /requester/jobs", async ({
  page,
}) => {
  await repo.createUser({ phone: REQUESTER_PHONE, role: "requester" });

  await login(page, REQUESTER_PHONE, "/");
  await expect(page).toHaveURL("/requester/jobs");
  await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();

  await page.goto("/");
  await expect(page).toHaveURL("/requester/jobs");
  await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();
});

test("未登录访问 /：200 介绍页，登录链接去 /login", async ({ page }) => {
  const home = await page.goto("/");
  expect(home?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Welcome to Worko",
  );
  await expect(page.getByRole("link", { name: "Log in" })).toHaveAttribute(
    "href",
    "/login",
  );
});

// iPhone 15（393×852@3，#3740 验收标准 3 的截图机型）：新开 context、沿用
// 当前登录态，截 / 的视口图并断言出图尺寸 = 视口 × DPR（写法同
// worker-ban.spec.ts 的 iphoneShot）。
async function iphone15Shot(browser: Browser, page: Page, path: string) {
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
    storageState: await page.context().storageState(),
  });
  try {
    const shotPage = await context.newPage();
    await shotPage.goto("/");
    const png = await shotPage.screenshot({ path });
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1179, 2556]);
  } finally {
    await context.close();
  }
}

test("角色值是白名单外的脏值：/、/login、/account 与本单聊天页显示异常说明与退出登录，退出后回到介绍页（AUTH-039，#3873，#3893）", async ({
  page,
  browser,
}) => {
  // 脏值只能用 SQL 直写：repo.createUser 的类型只收 UserRole。
  await pool.query(
    `INSERT INTO users (id, phone, role, created_at) VALUES ($1, $2, $3, now())`,
    [DIRTY_ROLE_ID, DIRTY_ROLE_PHONE, "supervisor"],
  );
  try {
    // 登录成功但没有目标：这个角色没有首页，落在 / 的异常说明页（第四个
    // 参数覆盖默认的落点断言）。
    await login(page, DIRTY_ROLE_PHONE, "/", "/");
    await expect(page).toHaveURL("/");

    // / 不再是介绍页：异常说明标题与退出登录按钮在场，没有去 /login 的
    // 链接（之前是「Log in」点了 302 又回 /，原地打转）。顶栏语言下拉
    // 还在，但没有指向 /account 的「Account」链接（#3824）——先断言
    // 下拉在场，否定断言才不空过（#1101）。
    await expect(
      page.getByRole("heading", { level: 1, name: "Account issue" }),
    ).toBeVisible();
    const signOut = page.getByRole("button", { name: "Sign out" });
    await expect(signOut).toBeVisible();
    await expect(page.getByRole("link", { name: "Log in" })).toHaveCount(0);
    await expect(
      page.getByRole("combobox", { name: "Language" }),
    ).toHaveCount(1);
    await expect(page.getByRole("link", { name: "Account" })).toHaveCount(0);

    // /login 不再静默跳回（还是旧跳转的话这一步会 ERR_TOO_MANY_REDIRECTS）：
    // URL 停在 /login，同样的说明与退出登录，没有手机号输入框；顶栏同样
    // 没有「Account」链接（#3824）。
    await page.goto("/login");
    await expect(page).toHaveURL("/login");
    await expect(
      page.getByRole("heading", { level: 1, name: "Account issue" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
    await expect(page.getByRole("textbox")).toHaveCount(0);
    await expect(
      page.getByRole("combobox", { name: "Language" }),
    ).toHaveCount(1);
    await expect(page.getByRole("link", { name: "Account" })).toHaveCount(0);

    // /account 同样只给这组说明（#3873）：之前这类账号走不到 worker /
    // requester 分支，落进「其余全部」的默认分支渲染运营端外壳。先断言
    // 说明标题在场，否定断言才不空过（#1101）：没有运营主导航、没有
    // 运营导航入口、没有权限标签，也没有姓名输入框。
    await page.goto("/account");
    await expect(page).toHaveURL("/account");
    await expect(
      page.getByRole("heading", { level: 1, name: "Account issue" }),
    ).toBeVisible();
    await expect(signOut).toHaveCount(1);
    await expect(
      page.getByRole("navigation", { name: "Operator main navigation" }),
    ).toHaveCount(0);
    await expect(page.locator('a[href="/operator/credentials"]')).toHaveCount(0);
    await expect(page.getByText("General", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("textbox")).toHaveCount(0);

    // 本单聊天页（#3893）：这个账号发一张单、被别的 Worker 抢走后是本单
    // Requester，打开这单的聊天页同样只给这组说明。之前这类账号在聊天页
    // 也走不到 worker / requester 分支，落进「其余全部」的默认分支渲染运营
    // 端外壳。先断言说明标题在场且唯一，否定断言才不空过（#1101）：没有
    // 运营主导航、没有运营导航入口、没有权限标签。
    await repo.createUser({
      id: CHAT_WORKER_ID,
      phone: CHAT_WORKER_PHONE,
      role: "worker",
    });
    const job = await publishE2eJob(DIRTY_ROLE_ID, "E2E dirty role chat job");
    const assignment = await grab(CHAT_WORKER_ID, job.id);
    const chatHref = `/assignments/${assignment.id}/chat`;
    await page.goto(chatHref);
    await expect(page).toHaveURL(chatHref);
    await expect(
      page.getByRole("heading", { level: 1, name: "Account issue" }),
    ).toHaveCount(1);
    await expect(signOut).toHaveCount(1);
    await expect(
      page.getByRole("navigation", { name: "Operator main navigation" }),
    ).toHaveCount(0);
    await expect(page.locator('a[href="/operator/credentials"]')).toHaveCount(0);
    await expect(page.getByText("General", { exact: true })).toHaveCount(0);

    // 验收标准 3：iPhone 15 下角色脏值账号登录后的 / 截一张图。
    await page.goto("/");
    await expect(
      page.getByRole("heading", { level: 1, name: "Account issue" }),
    ).toBeVisible();
    await iphone15Shot(browser, page, "test-results/role-home/invalid-role-iphone15.png");

    // 点退出登录：会话清除，回到未登录的介绍页（Welcome to Worko + Log in）。
    await signOut.click();
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Welcome to Worko",
    );
    await expect(page.getByRole("link", { name: "Log in" })).toHaveAttribute(
      "href",
      "/login",
    );
  } finally {
    // repo.createUser 建的 Worker 带一条已核验的身份记录（外键指向 users、
    // NO ACTION）：先删它，再删两个账号，否则删账号会被外键挡住。
    await pool.query(
      `DELETE FROM worker_identity_verifications WHERE worker_id = $1`,
      [CHAT_WORKER_ID],
    );
    await pool.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [
      [DIRTY_ROLE_ID, CHAT_WORKER_ID],
    ]);
  }
});
